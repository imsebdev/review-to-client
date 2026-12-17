// Pernilla's corrections from Nov–Dec 2026 that the checker let through, as hand-written readings.
// Each case says what the checker must report now. Run: npx tsx scripts/try-client-misses.ts
import { chainIssues, checkFile, fileNameIssues } from "../lib/checker/compare";
import { checkSaving, checkUnitStyle } from "../lib/checker/prices";
import type { FlyerProduct } from "../lib/checker/flyer";
import type { AdItem, AdReading } from "../lib/checker/ad";

const fp = (heading: string, price: string, info: string, o: Partial<FlyerProduct> = {}): FlyerProduct => ({
  manusName: heading, manusPage: null, found: true, page: 1, heading, price, memberPrice: false, klipp: false, limit: null, info, note: null, ...o });
const it = (name: string, price: string, info: string, o: Partial<AdItem> = {}): AdItem => ({
  name, photoShows: name, labelMatchesPhoto: true, price, memberPrice: false, klipp: false, limit: null, info, splashes: [], ...o });
const reading = (items: AdItem[], o: Partial<AdReading> = {}): AdReading => ({
  headline: null, validity: null, otherText: [], items, textIssues: [], unreadable: [], usage: { input_tokens: 0, output_tokens: 0 }, ...o });
const mvk = (expected: FlyerProduct[], r: AdReading, o: { flyerValidity?: string | null; manusHeadline?: string | null } = {}) =>
  checkFile({ file: "MVK", kind: "mvk", expected, reading: r, flyerValidity: o.flyerValidity ?? null, manusHeadline: o.manusHeadline ?? null, headlineNeedsPeriod: false });

let failed = 0;
function expect(label: string, messages: string[], want: RegExp | null) {
  const ok = want ? messages.some((m) => want.test(m)) : messages.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? "✅" : "❌"} ${label}\n     ${messages.length ? messages.join("\n     ") : "(no issues)"}`);
}
const msgs = (r: { issues: Array<{ severity: string; message: string; expected?: string; found?: string }> }) =>
  r.issues.map((i) => `${i.severity}: ${i.message}${i.expected ? ` | expected ${i.expected}` : ""}${i.found ? ` | found ${i.found}` : ""}`);

// ---- X:-TRA V03 (17 Dec): "Fel spara: 24:10/kg ska det vara på osten" ----
const ostInfo = "Arla. Fetthalt 17-26%. Välj mellan olika sorter. Ca 1100-2200 g. Ord. pris 109:-/kg.";
const ost = fp("Hushållsost", "84:90/kg", ostInfo, { memberPrice: true, klipp: true });
expect("V03 MVK3 cheese: Du sparar 25:60/kg must be 24:10",
  msgs(mvk([ost], reading([it("Hushållsost", "84:90/kg", ostInfo, { memberPrice: true, klipp: true, splashes: ["Du sparar 25:60/kg"] })]))),
  /Du sparar.*expected 24:10/);
expect("V03 MVK3 cheese: correct 24:10/kg passes",
  msgs(mvk([ost], reading([it("Hushållsost", "84:90/kg", ostInfo, { memberPrice: true, klipp: true, splashes: ["Du sparar 24:10/kg"] })]))), null);
expect("saving /kg against an /st ordinary price is not compared", [JSON.stringify(checkSaving("84:90/kg", "Ord. pris 39:90/st.", "Du sparar 5:-"))], /^null$/);

// ---- "Lägg till /st på kycklingkebab" ----
const kebabInfo = "Xtra. Fryst. 700 g. Jfr-pris 84:29/kg. Tidigare lägsta pris 75:95/st.";
expect("V03 MVK4 kebab 59:- (flyer 59:-/st): unit missing",
  msgs(mvk([fp("Kycklingkebab", "59:-/st", kebabInfo)], reading([it("Kycklingkebab", "59:-", kebabInfo, { klipp: true, splashes: ["700 G", "Du sparar 16:95"] })]))),
  /unit is missing/);
expect("V03 MVK4 kebab as own product (not in the flyer): unit missing",
  msgs(mvk([fp("Kycklingkebab", "", "", { found: false })], reading([it("Kycklingkebab", "59:-", kebabInfo)]))),
  /no unit/);

// ---- "Tag bort /st på glassen" (and the fruit drink next to it, which she didn't mention) ----
const glassInfo = "Triumf Glass. Välj mellan olika smaker. 500 ml. Jfr-pris 28:-/liter. Ord. pris 17:51/st.";
expect("V03 MVK8 ice cream 2 för 28:-/st (flyer 2 för 28:-): extra /st",
  msgs(mvk([fp("Glass/sorbet", "2 för 28:-", glassInfo)], reading([it("Glass/sorbet", "2 för 28:-/st", glassInfo, { klipp: true, splashes: ["Du sparar 7:02"] })]))),
  /Multi-buy price shouldn't end in "\/st"/);
expect("V03 MVK8 fruit drink 2 för 24:-/st: extra /st",
  [JSON.stringify(checkUnitStyle("2 för 24:-/st"))], /Multi-buy/);
for (const p of ["29:90/st", "84:90/kg", "2 för 49:-", "3 för 25:-", "12:90/ask", "20 för 89:-", "45:-/st", "35:-/nät"])
  expect(`house style OK: ${p}`, checkUnitStyle(p) ? [checkUnitStyle(p)!.message] : [], null);

// ---- Stora Coop V49 (26 Nov): "det står till och med 6/11, ska vara 6/12" ----
const smör = fp("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.");
expect("SC V49: 'till och med 6/11' outside 30/11–6/12",
  msgs(mvk([smör], reading([it("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.")], { otherText: ["Gäller till och med 6/11"] }), { flyerValidity: "30/11–6/12" })),
  /outside the flyer's validity/);
expect("SC V49: reversed range 30/11–6/11",
  msgs(mvk([smör], reading([it("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.")], { validity: "30/11–6/11" }), { flyerValidity: "30/11–6/12" })),
  /ends before it starts|outside/);

// ---- X:-TRA V51 MVK 9/10 (30 Nov): "Fel datum, ska vara 17/12-20/12" ----
expect("X:-TRA V51: weekend headline with last week's dates",
  msgs(mvk([smör], reading([it("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.")], { headline: "Gäller endast torsdag 10/12 - söndag 13/12" }),
    { flyerValidity: "14/12–20/12", manusHeadline: "Gäller endast torsdag 17/12 - söndag 20/12" })),
  /Dates differ from the manus headline/);
expect("X:-TRA V03: right weekend dates pass",
  msgs(mvk([smör], reading([it("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.")], { headline: "Gäller endast torsdag 21/1 - söndag 24/1 2027" }),
    { flyerValidity: "18/1–24/1", manusHeadline: "Gäller endast torsdag 21/1 - söndag 24/1 2027" })), null);
expect("Week 53 over new year: 31/12–3/1 inside 28/12–3/1",
  msgs(mvk([smör], reading([it("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.")], { headline: "Gäller endast torsdag 31/12 - söndag 3/1" }),
    { flyerValidity: "28/12–3/1" })), null);
expect("Event date outside the week is only a warning",
  msgs(mvk([smör], reading([it("Smör & Raps", "29:90/st", "Coop. 500 g. Jfr-pris 59:80/kg.")], { otherText: ["Julafton 24/12"] }), { flyerValidity: "14/12–20/12" })).filter((m) => m.startsWith("error")),
  null);

// ---- Coop+ V49 poster (27 Nov): "det står Stora Coop. Ska endast vara Coop." ----
expect("Coop+ card, ad says Stora Coop", chainIssues(reading([], { otherText: ["Stora Coop", "Aktuella priser 30/11–6/12"] }), "coopplus").map((i) => i.message), /Another chain/);
expect("X:-TRA card, product brand 'Xtra. Fryst.' is fine", chainIssues(reading([it("Kycklingkebab", "59:-/st", kebabInfo)], { otherText: ["X:-TRA", "En del av Coop"] }), "xtra").map((i) => i.message), null);
expect("Coop card, Coop+ text is fine (same family)", chainIssues(reading([], { otherText: ["Coop+"] }), "coop").map((i) => i.message), null);

// ---- file names from an old job ----
expect("V51 card with 'Veckoboost 50' poster files", fileNameIssues("X-TRA - Veckoboost 50 - Röda äpplen & Röda druvor- 70x100.png", "xtra", 51).map((i) => i.message), /week 50/);
expect("Stora Coop file on a Coop+ card", fileNameIssues("Stora-Coop_V48_1080x1080_MVK1.jpg", "coopplus", 48).map((i) => i.message), /another chain/);
expect("V03 files are fine", ["xtra-coop-v03-mvk3.jpg", "X_-TRA - Veckoboost 03 - Apelsiner - Mango -70x100.png"].flatMap((f) => fileNameIssues(f, "xtra", 3)).map((i) => i.message), null);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
