// lib/audit.ts
//
// Permanent audit trail per ClickUp card, kept in Upstash Redis (90 days).
// Vercel keeps runtime logs for about an hour on the Hobby plan, and ClickUp shows every API action
// as "You", so this is the record of WHO/WHAT did something to a card and WHEN.
//
// Never throws: a logging problem must never stop a send, a check or a webhook.

import { Redis } from "@upstash/redis";

export type AuditEntry = {
  at: number; // ms since epoch
  taskId: string;
  event: string; // e.g. "send-to-seller called", "sent to seller", "status changed", "field changed"
  source?: string; // which caller: button / automation id / webhook / unlabelled
  by?: string; // person, when known (ClickUp API webhook says who)
  detail?: Record<string, unknown>;
};

const TTL_SECONDS = 90 * 24 * 3600;
const MAX_PER_TASK = 500;
const MAX_RECENT = 300;

function redis(): Redis | null {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return null;
  return new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
}

function parse(x: unknown): AuditEntry | null {
  try {
    return (typeof x === "string" ? JSON.parse(x) : x) as AuditEntry;
  } catch {
    return null;
  }
}

/** Add one line to the card's audit trail (and to the "recent" list across all cards). */
export async function audit(entry: Omit<AuditEntry, "at"> & { at?: number }): Promise<void> {
  try {
    const kv = redis();
    if (!kv) return;
    const e: AuditEntry = { ...entry, at: entry.at ?? Date.now() };
    const line = JSON.stringify(e);
    const key = `audit:task:${e.taskId}`;
    const p = kv.pipeline();
    p.lpush(key, line);
    p.ltrim(key, 0, MAX_PER_TASK - 1);
    p.expire(key, TTL_SECONDS);
    p.lpush("audit:recent", line);
    p.ltrim("audit:recent", 0, MAX_RECENT - 1);
    await p.exec();
  } catch (err) {
    console.error("audit: could not write", err);
  }
}

/** Newest first. */
export async function readAudit(taskId: string | null, limit = 200): Promise<AuditEntry[]> {
  const kv = redis();
  if (!kv) return [];
  const key = taskId ? `audit:task:${taskId}` : "audit:recent";
  const rows = await kv.lrange(key, 0, Math.max(0, Math.min(limit, MAX_PER_TASK) - 1));
  return rows.map(parse).filter((x): x is AuditEntry => !!x);
}

/** True the first time a key is seen (used to ignore ClickUp webhook retries). */
export async function firstTime(key: string, seconds = 3600): Promise<boolean> {
  try {
    const kv = redis();
    if (!kv) return true;
    return !!(await kv.set(`audit:seen:${key}`, 1, { nx: true, ex: seconds }));
  } catch {
    return true;
  }
}

// ---- last AI-check result per card (read by the Send to Seller warning) ----

export type LastAiCheck = { status: string; at: number; errors: number; warnings: number };

export async function setLastAiCheck(taskId: string, v: LastAiCheck): Promise<void> {
  try {
    await redis()?.set(`aicheck:last:${taskId}`, JSON.stringify(v), { ex: 30 * 24 * 3600 });
  } catch (err) {
    console.error("audit: could not store last AI check", err);
  }
}

export async function getLastAiCheck(taskId: string): Promise<LastAiCheck | null> {
  try {
    const v = await redis()?.get<unknown>(`aicheck:last:${taskId}`);
    if (!v) return null;
    return (typeof v === "string" ? JSON.parse(v) : v) as LastAiCheck;
  } catch {
    return null;
  }
}

// ---- helpers shared by the routes ----

/** "2026-12-01 15:15:07" in Stockholm time. */
export function stockholm(ms: number): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(ms));
}

// ---- ClickUp webhook history items ----

const val = (v: any) => (v && typeof v === "object" ? v.status ?? v.name ?? v.value ?? JSON.stringify(v).slice(0, 200) : v ?? "");

/** Pull the facts we care about out of one ClickUp history item. Returns null for fields we don't record. */
export function describeItem(item: any): { event: string; detail: Record<string, unknown> } | null {
  const field = String(item?.field || "");
  if (field === "status") {
    return { event: "status changed", detail: { from: val(item?.before), to: val(item?.after) } };
  }
  if (field === "custom_field" || item?.custom_field) {
    const name = String(item?.custom_field?.name || item?.field_name || item?.name || "custom field");
    return { event: "field changed", detail: { field: name, from: val(item?.before), to: val(item?.after) } };
  }
  return null;
}
