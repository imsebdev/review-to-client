// app/api/send-to-seller/route.ts
//
// "Send to Seller 3.0": does what the "Send to Seller 2.0 (Phase 1)" zap does, without Zapier:
//   1) read the ClickUp task (company, requester email, framer link, attachments)
//   2) save the pitch so the review link works (same record as /api/save-pitch)
//   3) write the review link into the task's "Client Review Link" field
//   4) email the requester the review link
//
// SAFE BY DEFAULT: unless SEND_TO_SELLER_LIVE=1 is set in Vercel, every call is a TEST run:
//   - the email goes only to EMAIL_TEST_TO (never the real requester)
//   - the "Client Review Link" field is NOT written
//   - an existing pitch record is never overwritten
//
// Call it (ClickUp automation / webhook / curl):
//   POST /api/send-to-seller?taskId=<id>&secret=<STEALTH_SECRET>        (or x-stealth-secret header)
//   add &test=1 to force a test run even when SEND_TO_SELLER_LIVE=1
//
import { NextRequest, NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { attachmentUrls, fetchTask, taskFields } from "../../../lib/clickup-task";
import { reviewLink } from "../../../lib/review-link";
import { emailConfigured, escapeHtml, sendMail } from "../../../lib/email";
import { waitUntil } from "@vercel/functions";
import { audit, getLastAiCheck, stockholm } from "../../../lib/audit";
import { postClickUpComment, postSlack } from "../../../lib/checker/report";
import { newestAttachment, requestAiCheck } from "../../../lib/checker/trigger";

const kv = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

const CLICKUP = "https://api.clickup.com/api/v2";

// Always evaluate at request time (GET status must reflect live env vars, not build-time ones).
export const dynamic = "force-dynamic";

function extractTaskId(req: NextRequest, body: any): string {
  const q = new URL(req.url).searchParams;
  const candidate =
    body?.taskId ?? body?.task_id ?? body?.payload?.id ?? body?.payload?.task_id ?? body?.id ?? q.get("taskId") ?? q.get("task_id");
  return candidate ? String(candidate).trim() : "";
}

function emailHtml(name: string, link: string): string {
  return (
    `Hej${name ? " " + escapeHtml(name) : ""},<br><br>` +
    `Hoppas du mår fint. :)<br><br>` +
    `Din beställning är nu klar för granskning. Klicka på knappen nedan för att granska och godkänna eller begära ändringar.<br><br>` +
    `<a href="${escapeHtml(link)}" style="display: inline-block; background-color: #a0a0ff; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: 600;">👉 Klicka här för att granska din pitch</a><br><br>` +
    `Om du har några frågor eller behöver hjälp, är du välkommen att höra av dig.<br><br>` +
    `Med vänliga hälsningar,<br><strong>SpiderAds Graphics Team</strong><br><br><hr>` +
    `<small style="color: #999;">Detta är ett automatiskt meddelande. Vänligen svara inte på detta mejl.</small>`
  );
}

/** Who called us: the label from the URL (?src=...), the ClickUp automation id when ClickUp sends one, and the caller's headers. Never the secret. */
function callerInfo(req: NextRequest, body: any, q: URLSearchParams) {
  const str = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v).slice(0, 120));
  return {
    source: str(q.get("src") || req.headers.get("x-src")) || "unlabelled",
    automationId: str(body?.auto_id ?? body?.payload?.auto_id),
    triggerId: str(body?.trigger_id ?? body?.payload?.trigger_id),
    userAgent: str(req.headers.get("user-agent")),
    ip: str((req.headers.get("x-forwarded-for") || "").split(",")[0].trim()),
    bodyKeys: body && typeof body === "object" ? Object.keys(body).slice(0, 15) : [],
  };
}

/**
 * Reasons to double-check a card that is being sent. Warnings only: they never stop the send.
 * recheck = no check has seen the files that are on the card now, so a fresh one is started right after the send
 * (X:-TRA V03 and Stora Coop V51 went out with an MVK added after the last check, which had only said "missing").
 */
async function readinessWarnings(taskId: string, task: any): Promise<{ warnings: string[]; recheck: boolean }> {
  const out: string[] = [];
  let recheck = false;
  const expected = (process.env.SEND_TO_SELLER_EXPECT_STATUS || "send to seller").toLowerCase();
  const status = String(task?.status?.status || "").toLowerCase();
  if (status && status !== expected) out.push(`card status is "${status}", not "${expected}"`);
  const last = await getLastAiCheck(taskId);
  const newest = newestAttachment(task);
  if (!last) {
    out.push("no AI check result is recorded for this card — a check is running now");
    recheck = true;
  } else {
    if (newest && newest.at > last.at) {
      out.push(`files changed after the last AI check (newest: "${newest.title}", ${stockholm(newest.at)}; check: ${stockholm(last.at)}) — a new check is running now`);
      recheck = true;
    }
    if (last.status === "failed") out.push(`last AI check found ${last.errors} error(s) that may still be open`);
    else if (last.status === "incomplete") out.push("last AI check was incomplete (manus or flyer missing)");
  }
  return { warnings: out, recheck };
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const q = new URL(req.url).searchParams;

  const secret = body?.secret ?? req.headers.get("x-stealth-secret") ?? q.get("secret");
  // Accept the route's own secret (SEND_TO_SELLER_SECRET) or the shared STEALTH_SECRET.
  const okSecrets = [process.env.SEND_TO_SELLER_SECRET, process.env.STEALTH_SECRET].filter(Boolean);
  if (!secret || !okSecrets.includes(String(secret))) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const taskId = extractTaskId(req, body);
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(taskId)) {
    return NextResponse.json({ ok: false, error: "Missing or invalid taskId" }, { status: 400 });
  }

  const live = process.env.SEND_TO_SELLER_LIVE === "1" && q.get("test") !== "1";
  const caller = callerInfo(req, body, q);

  // Written first, so even a crash further down leaves a trace that the route was called.
  await audit({ taskId, event: "send-to-seller called", source: caller.source, detail: { live, ...caller } });

  // Ignore duplicate triggers (ClickUp can fire twice) for 60 seconds on live runs.
  if (live) {
    const first = await kv.set(`sts:sent:${taskId}`, Date.now(), { nx: true, ex: 60 });
    if (!first) {
      await audit({ taskId, event: "send-to-seller ignored (duplicate within 60 s)", source: caller.source });
      return NextResponse.json({ ok: true, skipped: "duplicate trigger" });
    }
  }

  let task: any;
  try {
    task = await fetchTask(taskId);
  } catch (e) {
    console.error("send-to-seller: task fetch failed", e);
    await audit({ taskId, event: "send-to-seller failed (could not read task)", source: caller.source });
    return NextResponse.json({ ok: false, error: "Could not read task" }, { status: 502 });
  }

  const f = taskFields(task);
  const preview = attachmentUrls(task).join(",");
  const created = task.date_created ? new Date(Number(task.date_created)).toISOString() : "";
  const baseUrl = process.env.PUBLIC_BASE_URL || "https://review-to-client.vercel.app";
  // Which page new links open: REVIEW_PAGE (old | card | v2), see lib/review-link.ts
  const { link, page } = reviewLink(baseUrl, taskId, task);

  const result: Record<string, unknown> = { ok: true, live, taskId, link, page };

  // 1) Save the pitch (same record shape as /api/save-pitch)
  try {
    const key = `pitch:${taskId}`;
    const exists = await kv.get(key);
    if (live || !exists) {
      await kv.set(key, {
        taskId,
        client: f.company,
        created,
        framerLink: f.framerLink,
        preview,
        savedAt: Date.now(),
      });
      result.pitch = "saved";
    } else {
      result.pitch = "kept existing (test)";
    }
  } catch (e) {
    console.error("send-to-seller: save pitch failed", e);
    result.pitch = "failed";
  }

  // 2) Write the review link into the task's "Client Review Link" field (live only)
  if (live && f.reviewLinkFieldId) {
    try {
      const res = await fetch(`${CLICKUP}/task/${taskId}/field/${f.reviewLinkFieldId}`, {
        method: "POST",
        headers: { Authorization: process.env.CLICKUP_API_KEY!, "Content-Type": "application/json" },
        body: JSON.stringify({ value: link }),
      });
      result.reviewLinkField = res.ok ? "ok" : `failed ${res.status}`;
    } catch (e) {
      console.error("send-to-seller: link field failed", e);
      result.reviewLinkField = "failed";
    }
  } else {
    result.reviewLinkField = live ? "skipped (field not found)" : "skipped (test)";
  }

  // 3) Email the requester
  const to = live ? f.requesterEmail : process.env.EMAIL_TEST_TO || "";
  const label = f.company || task.name || "Din beställning";
  const subject = `${live ? "" : "[TEST] "}${label} – #${taskId}`;
  if (!emailConfigured()) {
    result.email = "skipped (email not configured)";
  } else if (!to) {
    result.email = live ? "skipped (task has no Requester Email)" : "skipped (EMAIL_TEST_TO not set)";
  } else {
    result.email = await sendMail({ to, subject, html: emailHtml(f.name, link) });
  }
  result.to = live ? "requester" : "test address";

  // The HTTP status is 200 even when no email went out, so make a missed send visible:
  // always in the Vercel logs, and on live runs also as a Slack message.
  const emailOutcome = String(result.email);
  const logLine = `send-to-seller: task ${taskId} live=${live} email=${emailOutcome}`;
  if (emailOutcome === "ok") {
    console.log(logLine);
  } else {
    console.warn(logLine);
    if (live) {
      // SLACK_WEBHOOK_ALERTS if set, otherwise the orders channel webhook the feedback route already uses.
      const hook = process.env.SLACK_WEBHOOK_ALERTS || process.env.SLACK_WEBHOOK_ORDERS;
      const why = emailOutcome.includes("Requester Email")
        ? "The *Requester Email* field on the task is empty."
        : `Reason: ${emailOutcome}`;
      const fix = emailOutcome.includes("Requester Email")
        ? "Fill in Requester Email, then set the status to SEND TO SELLER again."
        : "Check the Vercel logs for send-to-seller, then set the status to SEND TO SELLER again.";
      const text =
        `🚨 *Send to Seller: email NOT sent*\n` +
        `*Task:* <https://app.clickup.com/t/${taskId}|${label.replace(/[<>|]/g, "")} – #${taskId}>\n` +
        `*Why:* ${why}\n` +
        `*Fix:* ${fix}\n` +
        `The requester has not received the review link.`;
      if (!hook) {
        result.alert = "skipped (no Slack webhook configured)";
      } else {
        try {
          const res = await fetch(hook, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
          });
          result.alert = res.ok ? "slack posted" : `slack failed ${res.status}`;
        } catch (e) {
          console.error("send-to-seller: slack alert failed", e);
          result.alert = "slack failed";
        }
      }
    }
  }

  // Audit trail + visible notice (live sends get the card comment; tests only the audit line).
  // No Slack post for normal sends: it was noise in #spiderads-orders. The audit log is the record.
  const { warnings, recheck } = await readinessWarnings(taskId, task).catch(() => ({ warnings: [] as string[], recheck: false }));
  result.warnings = warnings;
  const at = Date.now();
  waitUntil(
    (async () => {
      await audit({
        taskId,
        event: live ? "sent to seller" : "send-to-seller test run",
        source: caller.source,
        detail: {
          live,
          page,
          email: result.email,
          reviewLinkField: result.reviewLinkField,
          cardStatus: task?.status?.status,
          warnings,
          automationId: caller.automationId,
          triggerId: caller.triggerId,
        },
      });
      if (!live) return;
      const trigger =
        caller.source + (caller.automationId ? ` (automation ${caller.automationId})` : "") + (caller.source === "unlabelled" ? " – caller not labelled" : "");
      const lines = [
        "📤 Sent to seller",
        `🕒 ${stockholm(at)} (Stockholm)`,
        `🔔 Trigger: ${trigger}`,
        `✉️ Email: ${String(result.email)} → ${f.requesterEmail || "no requester email"}`,
        `🔗 Review page: ${page}`,
        ...(warnings.length ? ["", "⚠️ Check this card:", ...warnings.map((w) => `• ${w}`)] : []),
      ];
      const comment = await postClickUpComment(taskId, lines.join("\n")).catch((e) => `failed ${String(e).slice(0, 80)}`);
      // the files the client now sees haven't all been checked: check them again straight away
      const check = recheck ? await requestAiCheck(taskId, "send to seller").catch(() => "failed") : "not needed";
      // a card that goes out with open issues is posted to #content-checker, where the AI check results land —
      // a comment on the card alone was missed (X:-TRA V03, Stora Coop V51)
      let slack = "none";
      if (warnings.length) {
        const name = String(task?.name || label).replace(/[<>|]/g, "");
        slack = await postSlack(
          [
            `⚠️ *Sent to the client with open issues* — <https://app.clickup.com/t/${taskId}|${name}>`,
            ...warnings.map((w) => `• ${w}`),
            "Check the card before the client does; fix with a stealth update.",
          ].join("\n"),
        ).catch(() => "failed");
      }
      console.log(`send-to-seller notice: task ${taskId} comment=${comment} warnings=${warnings.length} recheck=${check} slack=${slack}`);
    })().catch((e) => console.error("send-to-seller: notice failed", e)),
  );

  return NextResponse.json(result);
}

export async function GET() {
  return NextResponse.json({ ok: true, live: process.env.SEND_TO_SELLER_LIVE === "1", emailConfigured: emailConfigured() });
}
