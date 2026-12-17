// scripts/try-audit.ts
// Offline test of the audit trail, the Send to Seller notice/warnings and the /api/audit webhook.
// Redis, ClickUp, Slack are faked: nothing real is touched.   Run:  npx tsx scripts/try-audit.ts
import { createHmac } from "crypto";

process.env.UPSTASH_REDIS_REST_URL = "https://fake-redis.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "x";
process.env.CLICKUP_API_KEY = "pk_fake";
process.env.STEALTH_SECRET = "s3cret";
process.env.SEND_TO_SELLER_LIVE = "1";
process.env.SLACK_WEBHOOK_ORDERS = "https://hooks.slack.test/orders";
process.env.SLACK_WEBHOOK_COOP_QA = "https://hooks.slack.test/qa";
process.env.PUBLIC_BASE_URL = "https://example.test";

// ---------- fakes ----------
const store = new Map<string, any>();
const lists = new Map<string, string[]>();
const calls: Array<{ url: string; body?: any }> = [];
let taskStatus = "send to seller";
let attachments: any[] = [];

function redisCmd(cmd: any[]): any {
  const [op, key, ...a] = cmd.map((c: any) => (typeof c === "string" ? c : c));
  switch (String(op).toLowerCase()) {
    case "lpush": { const l = lists.get(key) ?? []; l.unshift(String(a[0])); lists.set(key, l); return l.length; }
    case "ltrim": { const l = lists.get(key) ?? []; lists.set(key, l.slice(Number(a[0]), Number(a[1]) + 1)); return "OK"; }
    case "expire": return 1;
    case "lrange": { const l = lists.get(key) ?? []; return l.slice(Number(a[0]), Number(a[1]) + 1); }
    case "get": return store.has(key) ? store.get(key) : null;
    case "set": {
      const nx = a.map((x: any) => String(x).toUpperCase()).includes("NX");
      if (nx && store.has(key)) return null;
      store.set(key, a[0]); return "OK";
    }
    default: throw new Error("fake redis: unsupported " + op);
  }
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(typeof input === "string" ? input : input.url);
  const body = init?.body ? (() => { try { return JSON.parse(init.body); } catch { return init.body; } })() : undefined;
  calls.push({ url, body });
  const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://fake-redis.test")) {
    if (url.endsWith("/pipeline")) return json((body as any[]).map((c) => ({ result: redisCmd(c) })));
    return json({ result: redisCmd(body) });
  }
  if (url.includes("api.clickup.com/api/v2/task/") && url.includes("/comment")) return json({ id: "c1" });
  if (url.includes("api.clickup.com/api/v2/task/") && url.includes("/field/")) return json({});
  if (url.includes("api.clickup.com/api/v2/task/"))
    return json({
      id: "TASK1", name: "Stora Coop - V.50", date_created: "1795793106636", status: { status: taskStatus }, attachments,
      custom_fields: [
        { id: "f1", name: "Client Review Link", value: "" },
        { id: "f2", name: "Requester Email:", value: "client@example.test" },
        { id: "f3", name: "Company name", value: "Stora Coop" },
      ],
    });
  if (url.startsWith("https://hooks.slack.test")) return new Response("ok");
  if (url.startsWith("https://example.test/api/ai-check")) return json({ ok: true, accepted: true }, 202);
  throw new Error("unexpected fetch " + url);
}) as any;

let failed = 0;
const check = (name: string, ok: boolean, extra?: any) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`, ok ? "" : extra ?? "");
  if (!ok) failed++;
};
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { NextRequest } = await import("next/server");
  const sts = await import("../app/api/send-to-seller/route");
  const aud = await import("../app/api/audit/route");
  const { setLastAiCheck, readAudit, describeItem } = await import("../lib/audit");

  const mk = (qs: string, body: any = {}, headers: Record<string, string> = {}) =>
    new NextRequest(`https://example.test/api/send-to-seller?${qs}`, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers },
    });

  // 1) live send, right status, but no AI check recorded and an unlabelled caller
  let res: Response = await sts.POST(mk("taskId=TASK1&secret=s3cret", { auto_id: "auto-77", trigger_id: "trg-1" }, { "user-agent": "ClickUp-Automations" }));
  let out: any = await res.json();
  await tick();
  check("send answers ok and is live", out.ok === true && out.live === true, out);
  check("response carries warnings (no AI check recorded)", Array.isArray(out.warnings) && out.warnings.some((w: string) => w.includes("no AI check")), out.warnings);
  let rows = await readAudit("TASK1");
  check("audit has 'send-to-seller called' + 'sent to seller'", rows.some((r) => r.event === "send-to-seller called") && rows.some((r) => r.event === "sent to seller"), rows.map((r) => r.event));
  const called = rows.find((r) => r.event === "send-to-seller called")!;
  check("caller info recorded (automation id, user agent, unlabelled)", called.source === "unlabelled" && (called.detail as any).automationId === "auto-77" && (called.detail as any).userAgent === "ClickUp-Automations", called);
  check("secret never stored in audit", !JSON.stringify(rows).includes("s3cret"));
  const comment = calls.find((c) => c.url.includes("/comment"));
  check("card comment posted with trigger + warning", !!comment && String(comment!.body.comment_text).includes("Trigger: unlabelled") && String(comment!.body.comment_text).includes("⚠️"), comment?.body);
  check("comment does not notify everyone", comment?.body.notify_all === undefined || comment?.body.notify_all === false);
  check("no 'Sent to seller' Slack line", !calls.some((c) => c.url.startsWith("https://hooks.slack.test") && String(c.body?.text).includes("Sent to seller")));
  check("review link field written (as before)", calls.some((c) => c.url.includes("/field/f1")));

  // 2) duplicate within 60 s is ignored and logged
  res = await sts.POST(mk("taskId=TASK1&secret=s3cret&src=button"));
  out = await res.json();
  rows = await readAudit("TASK1");
  check("duplicate ignored as before", out.skipped === "duplicate trigger", out);
  check("duplicate is recorded in the audit", rows.some((r) => r.event.startsWith("send-to-seller ignored")));

  // 3) failed AI check + wrong status -> two warnings, send still goes out
  store.delete("sts:sent:TASK2");
  await setLastAiCheck("TASK2", { status: "failed", at: Date.now(), errors: 4, warnings: 1 });
  taskStatus = "in progress";
  calls.length = 0;
  res = await sts.POST(mk("taskId=TASK2&secret=s3cret&src=button"));
  out = await res.json();
  await tick();
  check("still sends with open errors (warn only)", out.ok === true && out.live === true && out.email !== undefined, out);
  check("both warnings present", out.warnings.length === 2 && out.warnings.some((w: string) => w.includes("in progress")) && out.warnings.some((w: string) => w.includes("4 error")), out.warnings);
  check("labelled source shows as 'button'", String(calls.find((c) => c.url.includes("/comment"))?.body.comment_text).includes("Trigger: button"));

  // 3b) a file added after the last check (X:-TRA V03: MVK 3 uploaded after the check said "missing")
  //     -> warning, a fresh AI check is requested, and the warnings go to #content-checker
  store.delete("sts:sent:TASK4");
  taskStatus = "send to seller";
  const checkedAt = Date.now() - 4 * 3600_000;
  await setLastAiCheck("TASK4", { status: "failed", at: checkedAt, errors: 1, warnings: 1 });
  attachments = [{ id: "a1", title: "xtra-coop-v03-mvk3.jpg", date: String(checkedAt + 3600_000), url: "https://x.test/a1" }];
  calls.length = 0;
  res = await sts.POST(mk("taskId=TASK4&secret=s3cret&src=button"));
  out = await res.json();
  await tick();
  check("stale check is a warning", out.warnings.some((w: string) => w.includes("files changed after the last AI check") && w.includes("xtra-coop-v03-mvk3.jpg")), out.warnings);
  check("a fresh AI check is requested", calls.some((c) => c.url.startsWith("https://example.test/api/ai-check?taskId=TASK4")));
  check("warnings posted to #content-checker", calls.some((c) => c.url === "https://hooks.slack.test/qa" && String(c.body?.text).includes("open issues")));
  check("still sends (warn only)", out.ok === true && out.live === true, out);

  // 3c) checked after the newest file, no errors -> no warning, no new check, no Slack
  store.delete("sts:sent:TASK5");
  await setLastAiCheck("TASK5", { status: "passed", at: Date.now(), errors: 0, warnings: 0 });
  calls.length = 0;
  res = await sts.POST(mk("taskId=TASK5&secret=s3cret&src=button"));
  out = await res.json();
  await tick();
  check("up-to-date passed check: no warnings, no recheck, no Slack", out.warnings.length === 0 && !calls.some((c) => c.url.includes("/api/ai-check")) && !calls.some((c) => c.url === "https://hooks.slack.test/qa"), out.warnings);

  // 3d) no check recorded at all -> one is started
  store.delete("sts:sent:TASK6");
  attachments = [];
  calls.length = 0;
  res = await sts.POST(mk("taskId=TASK6&secret=s3cret&src=button"));
  out = await res.json();
  await tick();
  check("no check recorded: check requested", calls.some((c) => c.url.startsWith("https://example.test/api/ai-check?taskId=TASK6")), out.warnings);

  // 4) wrong secret still rejected
  res = await sts.POST(mk("taskId=TASK1&secret=nope"));
  check("wrong secret rejected as before", res.status === 401);

  // 5) test run: audit line only, no card comment, no Slack
  store.delete("sts:sent:TASK3");
  calls.length = 0;
  res = await sts.POST(mk("taskId=TASK3&secret=s3cret&test=1&src=curl"));
  await tick();
  check("test run writes no comment or Slack", !calls.some((c) => c.url.includes("/comment")) && !calls.some((c) => c.url.startsWith("https://hooks.slack.test")));
  check("test run is in the audit", (await readAudit("TASK3")).some((r) => r.event === "send-to-seller test run"));

  // 6) ClickUp webhook -> who changed what
  store.set("audit:clickup-webhook-secret", "whsec");
  const payload = JSON.stringify({
    event: "taskStatusUpdated", webhook_id: "w1", task_id: "TASK1",
    history_items: [
      { id: "h1", field: "status", date: "1796134640000", user: { id: 1, username: "DEJI", email: "d@x.test" }, before: { status: "in progress" }, after: { status: "internal review" } },
      { id: "h2", field: "custom_field", custom_field: { name: "Client Review Link" }, date: "1796134700000", user: { id: 2, username: "Seb" }, before: null, after: "https://example.test/pitch/v2/index.html?taskId=TASK1" },
      { id: "h3", field: "name", user: { username: "x" }, before: "a", after: "b" },
    ],
  });
  const sign = (b: string, secret = "whsec") => createHmac("sha256", secret).update(b).digest("hex");
  const hook = (b: string, sig: string) =>
    new NextRequest("https://example.test/api/audit", { method: "POST", body: b, headers: { "x-signature": sig, "content-type": "application/json" } });
  res = await aud.POST(hook(payload, sign(payload, "wrong")));
  check("webhook with bad signature rejected", res.status === 401);
  res = await aud.POST(hook(payload, sign(payload)));
  out = await res.json();
  check("webhook records 2 items (status + field), ignores rename", out.ok && out.recorded === 2, out);
  res = await aud.POST(hook(payload, sign(payload)));
  out = await res.json();
  check("webhook retry is not recorded twice", out.recorded === 0, out);
  rows = await readAudit("TASK1");
  const st = rows.find((r) => r.event === "status changed");
  check("status change names the person", st?.by === "DEJI" && (st.detail as any).to === "internal review", st);
  const fld = rows.find((r) => r.event === "field changed");
  check("field change names field + person", fld?.by === "Seb" && (fld.detail as any).field === "Client Review Link", fld);
  check("describeItem ignores other fields", describeItem({ field: "description" }) === null);

  // 7) reading page
  res = await aud.GET(new NextRequest("https://example.test/api/audit?taskId=TASK1&secret=s3cret"));
  const html = await res.text();
  check("read page shows events and needs the secret", res.status === 200 && html.includes("sent to seller") && html.includes("DEJI"));
  res = await aud.GET(new NextRequest("https://example.test/api/audit?taskId=TASK1"));
  check("read page without secret is refused", res.status === 401);

  console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
  process.exit(failed ? 1 : 0);
})();
