// app/api/audit/route.ts
//
// The audit trail for ClickUp cards (see lib/audit.ts).
//
// GET  /api/audit?taskId=<id>&secret=<AUDIT_SECRET|STEALTH_SECRET>          → readable page, newest first
//      add &json=1 for JSON; leave out taskId for the latest events across all cards
// POST /api/audit                                                            → ClickUp API webhook (signed).
//      Records WHO moved a card between statuses and WHO changed a custom field (e.g. Client Review Link).
//      ClickUp's API webhook names the person; the app's own actions show up as "Seb" (API key user).
// GET  /api/audit?setup=webhook   → PREVIEW ONLY: create/find the ClickUp webhook and store its secret.
//      Only do this AFTER this route is live in production, or ClickUp will mark the webhook as failing.
//
// Read-only for the cards: this route never writes to ClickUp.

import { createHmac, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { audit, describeItem, firstTime, readAudit, stockholm } from "../../../lib/audit";

export const dynamic = "force-dynamic";

const TEAM_ID = process.env.CLICKUP_TEAM_ID || "90151368698";
const LIST_ID = process.env.AI_CHECK_LIST_ID || "901513388834";
const PROD_ENDPOINT = "https://review-to-client.vercel.app/api/audit";
const SECRET_KEY = "audit:clickup-webhook-secret";

function redis(): Redis | null {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return null;
  return new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
}

async function clickup(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`https://api.clickup.com/api/v2${path}`, {
    ...init,
    headers: { Authorization: process.env.CLICKUP_API_KEY || "", "Content-Type": "application/json" },
    cache: "no-store",
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ClickUp ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

function who(item: any): string {
  const u = item?.user;
  return String(u?.username || u?.email || "").trim() || "unknown";
}

async function handleClickUpEvent(req: NextRequest, raw: string, body: any) {
  const secret = await redis()?.get<string>(SECRET_KEY).catch(() => null);
  const sig = req.headers.get("x-signature") || "";
  const want = secret ? createHmac("sha256", secret).update(raw).digest("hex") : "";
  if (!secret || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want)))
    return NextResponse.json({ ok: false, error: "Bad signature" }, { status: 401 });

  const taskId = String(body.task_id || "");
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(taskId)) return NextResponse.json({ ok: false, error: "Missing task_id" }, { status: 400 });

  let recorded = 0;
  for (const item of body.history_items || []) {
    const d = describeItem(item);
    if (!d) continue;
    // ClickUp retries webhooks; one history item is recorded once.
    if (item?.id && !(await firstTime(`hist:${item.id}`))) continue;
    await audit({ taskId, event: d.event, source: "ClickUp webhook", by: who(item), detail: d.detail, at: Number(item?.date) || undefined });
    recorded++;
  }
  return NextResponse.json({ ok: true, recorded });
}

export async function POST(req: NextRequest) {
  const raw = await req.text();
  let body: any = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {}
  if (body?.event && body?.webhook_id) return handleClickUpEvent(req, raw, body);
  return NextResponse.json({ ok: false, error: "Not a ClickUp webhook event" }, { status: 400 });
}

async function setupWebhook() {
  const kv = redis();
  if (!kv) throw new Error("Upstash isn't configured here");
  const list = await clickup(`/team/${TEAM_ID}/webhook`);
  let hook = (list.webhooks || []).find((w: any) => w.endpoint === PROD_ENDPOINT);
  let created = false;
  if (!hook) {
    const r = await clickup(`/team/${TEAM_ID}/webhook`, {
      method: "POST",
      body: JSON.stringify({ endpoint: PROD_ENDPOINT, events: ["taskStatusUpdated", "taskUpdated"], list_id: Number(LIST_ID) }),
    });
    hook = r.webhook ?? r;
    created = true;
  }
  if (!hook?.secret) throw new Error("ClickUp returned no webhook secret");
  await kv.set(SECRET_KEY, hook.secret);
  return { created, id: hook.id, endpoint: hook.endpoint, events: hook.events, list_id: hook.list_id, health: hook.health };
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams;

  if (q.get("setup") === "webhook") {
    if (process.env.VERCEL_ENV !== "preview")
      return NextResponse.json({ ok: false, error: "Webhook setup is only allowed on preview deployments" }, { status: 403 });
    try {
      return NextResponse.json({ ok: true, webhook: await setupWebhook() });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: String(e?.message ?? e) }, { status: 500 });
    }
  }

  const secret = q.get("secret") || req.headers.get("x-stealth-secret");
  const ok = [process.env.AUDIT_SECRET, process.env.STEALTH_SECRET].filter(Boolean);
  if (!secret || !ok.includes(String(secret))) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const taskId = q.get("taskId");
  if (taskId && !/^[A-Za-z0-9_-]{4,40}$/.test(taskId)) return NextResponse.json({ ok: false, error: "Invalid taskId" }, { status: 400 });
  const rows = await readAudit(taskId, Number(q.get("limit")) || 200);

  if (q.get("json") === "1") return NextResponse.json({ ok: true, taskId, count: rows.length, entries: rows });

  const body = rows
    .map(
      (r) =>
        `<tr><td>${esc(stockholm(r.at))}</td><td>${esc(r.taskId)}</td><td><b>${esc(r.event)}</b></td><td>${esc(r.by || "")}</td><td>${esc(r.source || "")}</td><td><code>${esc(
          r.detail ? JSON.stringify(r.detail) : "",
        )}</code></td></tr>`,
    )
    .join("");
  const html =
    `<!doctype html><meta charset="utf-8"><title>Audit ${esc(taskId || "recent")}</title>` +
    `<style>body{font:14px system-ui;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px;vertical-align:top;text-align:left}code{font-size:12px;word-break:break-all}</style>` +
    `<h2>Audit log ${esc(taskId ? "– card " + taskId : "– latest events, all cards")} (Stockholm time, newest first)</h2>` +
    `<table><tr><th>Time</th><th>Card</th><th>Event</th><th>Who</th><th>Source</th><th>Details</th></tr>${body || '<tr><td colspan="6">No events recorded.</td></tr>'}</table>`;
  return new NextResponse(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
}
