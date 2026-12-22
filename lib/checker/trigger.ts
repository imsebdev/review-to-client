// lib/checker/trigger.ts
//
// Used by Send to Seller to warn when files changed after the last AI check. Starts no check itself.

/** The newest file on the card (ClickUp attachment `date`, ms). Client feedback images count too. */
export function newestAttachment(task: any): { at: number; title: string } | null {
  let best: { at: number; title: string } | null = null;
  for (const a of task?.attachments || []) {
    const at = Number(a?.date || 0);
    if (at && (!best || at > best.at)) best = { at, title: String(a.title || "") };
  }
  return best;
}
