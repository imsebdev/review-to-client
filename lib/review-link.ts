// lib/review-link.ts
// Which review page a NEW link points to (build step 5). Links already sent never change:
// they keep the path they were sent with, and /pitch/index.html stays as it is.
//
// Vercel env REVIEW_PAGE:
//   unset / "old" → /pitch/index.html for every new link (exactly as before; the default)
//   "card"        → /pitch/v2/index.html only for cards with the "New review page" checkbox ticked
//   "v2"          → /pitch/v2/index.html for every new link
// Emergency switch: set it back to "old" (or remove it). No code change needed.

const OLD_PATH = "/pitch/index.html";
const V2_PATH = "/pitch/v2/index.html";

export type ReviewPage = "old" | "v2";

function mode(): "old" | "card" | "v2" {
  const m = String(process.env.REVIEW_PAGE || "").trim().toLowerCase();
  return m === "v2" || m === "card" ? m : "old";
}

/** True when the card's "New review page" checkbox is ticked. */
export function cardWantsV2(task: any): boolean {
  const f = (task?.custom_fields || []).find((x: any) => String(x?.name || "").toLowerCase().includes("new review page"));
  const v = f?.value;
  return v === true || v === "true" || v === 1 || v === "1";
}

/** Which page a new link for this card should open. Pass null when the card wasn't read. */
export function reviewPageFor(task: any | null): ReviewPage {
  const m = mode();
  if (m === "v2") return "v2";
  if (m === "card" && task && cardWantsV2(task)) return "v2";
  return "old";
}

export function reviewLink(baseUrl: string, taskId: string, task: any | null): { link: string; page: ReviewPage } {
  const page = reviewPageFor(task);
  return { link: `${baseUrl}${page === "v2" ? V2_PATH : OLD_PATH}?taskId=${taskId}`, page };
}
