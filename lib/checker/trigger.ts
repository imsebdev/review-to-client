// lib/checker/trigger.ts
//
// Ask the app's own /api/ai-check route to check a card again, in the background.
// Used when files change after the last check: a Send to Seller with new files, or a stealth update.
// /api/ai-check answers 202 at once and ignores repeats within 2 minutes, so this is cheap to call.
// Never throws: a failed request is logged and the caller carries on.

import { audit } from "../audit";

export async function requestAiCheck(taskId: string, reason: string): Promise<string> {
  const secret = process.env.AI_CHECK_SECRET || process.env.STEALTH_SECRET;
  if (!secret) return "skipped (no AI_CHECK_SECRET / STEALTH_SECRET)";
  const base = process.env.PUBLIC_BASE_URL || "https://review-to-client.vercel.app";
  try {
    const res = await fetch(`${base}/api/ai-check?taskId=${encodeURIComponent(taskId)}`, {
      method: "POST",
      headers: { "x-ai-check-secret": secret, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId }),
      cache: "no-store",
    });
    const out = res.ok ? "requested" : `failed ${res.status}`;
    await audit({ taskId, event: "AI check requested", detail: { reason, result: out } });
    return out;
  } catch (e: any) {
    console.error(`requestAiCheck ${taskId} failed`, e);
    return `failed ${String(e?.message ?? e).slice(0, 80)}`;
  }
}

/** The newest file on the card (ClickUp attachment `date`, ms). Client feedback images count too. */
export function newestAttachment(task: any): { at: number; title: string } | null {
  let best: { at: number; title: string } | null = null;
  for (const a of task?.attachments || []) {
    const at = Number(a?.date || 0);
    if (at && (!best || at > best.at)) best = { at, title: String(a.title || "") };
  }
  return best;
}
