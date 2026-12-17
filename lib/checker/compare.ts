// lib/checker/compare.ts
//
// Compares what an ad says (AdReading) with what it should say (flyer products for the
// MVK/poster, manus headline, flyer validity) and runs the arithmetic checks.
// Pure functions: no network, easy to test with hand-written readings.

import type { AdItem, AdReading } from "./ad";
import type { FlyerProduct } from "./flyer";
import { checkJfr, checkSaving, checkUnitStyle, checkWeightSplash, parseOffers, priceUnit } from "./prices";

export type Severity = "error" | "warning";

export type Issue = {
  severity: Severity;
  product?: string;
  message: string;
  expected?: string;
  found?: string;
};

export type FileResult = {
  file: string; // display name, e.g. "MVK 6" or the poster file name
  kind: "mvk" | "poster" | "cutout" | "other" | "creative" | "html5" | "video";
  detail?: string; // e.g. "1080x1080" for general checks
  expectedCount: number;
  foundCount: number;
  matchedCount: number;
  issues: Issue[];
};

// ---------- text helpers ----------

export function norm(s: string | null | undefined): string {
  return String(s ?? "")
    .replace(/[   ]/g, " ")
    .replace(/[–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function key(s: string): string {
  return norm(s)
    .toLowerCase()
    .replace(/[^a-z0-9åäöéü]+/g, " ")
    .trim();
}

function trigrams(s: string): Set<string> {
  const t = `  ${key(s)}  `;
  const out = new Set<string>();
  for (let i = 0; i < t.length - 2; i++) out.add(t.slice(i, i + 3));
  return out;
}

export function similarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach((x) => B.has(x) && inter++);
  return (2 * inter) / (A.size + B.size);
}

export function samePrice(a: string, b: string): boolean {
  const pa = parseOffers(a);
  const pb = parseOffers(b);
  if (!pa.length || !pb.length || pa.length !== pb.length) return false;
  return pa.every((o, i) => o.qty === pb[i].qty && o.total === pb[i].total);
}

/**
 * The unit after the price must match the flyer: "/kg" vs "/st", but also a missing "/st"
 * (X:-TRA V03 kebab "59:-" → "59:-/st") or an extra one on a multi-buy (ice cream "2 för 28:-/st" → "2 för 28:-").
 */
function unitIssues(adPrice: string, flyerPrice: string, product: string): Issue[] {
  const ue = priceUnit(flyerPrice);
  const ui = priceUnit(adPrice);
  if (ue && ui && ue !== ui)
    return [{ severity: "error", product, message: `Price unit differs (/${ui} on the ad, /${ue} in the flyer)`, expected: flyerPrice, found: adPrice }];
  if (ue && !ui) return [{ severity: "error", product, message: `Price unit is missing — the flyer has "/${ue}"`, expected: flyerPrice, found: adPrice }];
  // the flyer has no unit here: house style decides (a multi-buy never has "/st"; a single price always has a unit)
  const style = checkUnitStyle(adPrice);
  if (style && !style.ok) return [{ severity: "error", product, message: style.message, expected: flyerPrice, found: adPrice }];
  return [];
}

/** Words/numbers present in one text but not the other — enough to explain an info-line difference. */
function wordDiff(expected: string, found: string): { missing: string[]; extra: string[] } {
  const tok = (s: string) => norm(s).split(" ").map((w) => w.replace(/[.,;:]+$/, ""));
  const e = tok(expected);
  const f = tok(found);
  const count = (arr: string[]) => arr.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map<string, number>());
  const ce = count(e);
  const cf = count(f);
  const missing: string[] = [];
  const extra: string[] = [];
  ce.forEach((n, w) => {
    for (let i = 0; i < n - (cf.get(w) ?? 0); i++) missing.push(w);
  });
  cf.forEach((n, w) => {
    for (let i = 0; i < n - (ce.get(w) ?? 0); i++) extra.push(w);
  });
  return { missing, extra };
}

const hasDigit = (w: string) => /\d/.test(w);

const LIMIT_RE = /max\s*\d+\s*(?:st|köp|kg|förp)\.?\s*\/\s*hushåll\.?/gi;

/** Split "… 500 g. Jfr-pris 99:80/kg. Max 3 st/hushåll." into info without the limit + the limit. */
export function splitLimit(info: string, limit: string | null): { info: string; limit: string } {
  const found: string[] = [...(info.match(LIMIT_RE) ?? []), ...(limit ? [limit] : [])];
  const cleaned = norm(info.replace(LIMIT_RE, " "));
  const lim = found.map((l) => norm(l).toLowerCase().replace(/\s+/g, "").replace(/\.$/, ""))[0] ?? "";
  return { info: cleaned, limit: lim };
}

// ---------- dates ----------

type DayMonth = { d: number; m: number; text: string };

/** Every day/month date in a text: "21/1", "6/12". Fractions with a unit ("1/2 kg") are not dates. */
export function datesIn(s: string | null | undefined): DayMonth[] {
  const out: DayMonth[] = [];
  const re = /(?<![\d\/])(\d{1,2})\/(\d{1,2})(?![\d\/])(?!\s*(?:kg|g|l|liter|dl|cl|ml|st)\b)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(s ?? "")))) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) out.push({ d, m: mo, text: m[0] });
  }
  return out;
}

const dateKeys = (s: string) => datesIn(s).map((x) => `${x.d}/${x.m}`).sort().join(",");

/**
 * The flyer's validity as comparable day numbers. Handles the turn of the year (week 53/01:
 * "28/12–3/1"): months before the start month count as next year.
 */
function flyerSpan(validity: string | null): { start: number; end: number; at: (x: DayMonth) => number } | null {
  const ds = datesIn(validity);
  if (ds.length < 2) return null;
  const startMonth = ds[0].m;
  const at = (x: DayMonth) => (x.m < startMonth - 6 ? x.m + 12 : x.m) * 32 + x.d;
  return { start: at(ds[0]), end: at(ds[ds.length - 1]), at };
}

/** Texts that state when the offer is valid (an error when wrong), not an event date such as "Kanelbullens dag 4/10". */
const VALIDITY_WORDS = /gäller|t\.?\s?o\.?\s?m|till och med|aktuella priser|erbjudande|fr\.?\s?o\.?\s?m|från och med|endast/i;

/**
 * Dates printed on the ad must lie inside the flyer's validity period, and a range must not end before it starts.
 * Stora Coop V49 ("till och med 6/11" for 6/12) and X:-TRA V51 MVK 9/10 (wrong weekend dates) went out like this.
 */
function dateIssues(reading: AdReading, flyerValidity: string | null): Issue[] {
  const issues: Issue[] = [];
  const texts = [reading.validity ?? "", ...allTexts(reading)].filter(Boolean);
  const seen = new Set<string>();
  const span = flyerSpan(flyerValidity);
  for (const t of texts) {
    const k = key(t);
    if (seen.has(k)) continue;
    seen.add(k);
    const ds = datesIn(t);
    if (!ds.length) continue;
    const isValidity = t === reading.validity || VALIDITY_WORDS.test(t) || ds.length >= 2;
    if (span) {
      const outside = ds.filter((x) => span.at(x) < span.start || span.at(x) > span.end);
      if (outside.length)
        issues.push({
          severity: isValidity ? "error" : "warning",
          message: isValidity
            ? `Date is outside the flyer's validity period (${outside.map((x) => x.text).join(", ")})`
            : `Date ${outside.map((x) => x.text).join(", ")} is outside the flyer's validity period — fine if it's an event date, otherwise fix it`,
          expected: flyerValidity!,
          found: t,
        });
    }
    if (ds.length >= 2 && isValidity) {
      const startMonth = ds[0].m;
      const at = (x: DayMonth) => (x.m < startMonth - 6 ? x.m + 12 : x.m) * 32 + x.d;
      if (at(ds[ds.length - 1]) < at(ds[0]))
        issues.push({ severity: "error", message: "Date range ends before it starts", found: t });
    }
  }
  return issues;
}

// ---------- matching ad items to expected products ----------

type Match = { exp: FlyerProduct; item: AdItem; by: "name" | "price" };

export function matchItems(expected: FlyerProduct[], items: AdItem[]) {
  const pairs: Array<{ e: number; i: number; score: number }> = [];
  expected.forEach((exp, e) => {
    items.forEach((it, i) => {
      const nameScore = Math.max(similarity(it.name, exp.heading || exp.manusName), similarity(it.name, exp.manusName));
      const priceBonus = exp.found && samePrice(it.price, exp.price) ? 0.25 : 0;
      pairs.push({ e, i, score: nameScore + priceBonus });
    });
  });
  pairs.sort((a, b) => b.score - a.score);
  const usedE = new Set<number>();
  const usedI = new Set<number>();
  const matches: Match[] = [];
  for (const p of pairs) {
    if (p.score < 0.5 || usedE.has(p.e) || usedI.has(p.i)) continue;
    usedE.add(p.e);
    usedI.add(p.i);
    matches.push({ exp: expected[p.e], item: items[p.i], by: "name" });
  }
  // second pass: a leftover ad item whose price equals a leftover product's price is probably
  // that product with the wrong name/text on it (e.g. chicken labelled "Clementiner")
  items.forEach((it, i) => {
    if (usedI.has(i)) return;
    const e = expected.findIndex((exp, k) => !usedE.has(k) && exp.found && samePrice(it.price, exp.price));
    if (e >= 0) {
      usedE.add(e);
      usedI.add(i);
      matches.push({ exp: expected[e], item: it, by: "price" });
    }
  });
  return {
    matches,
    missing: expected.filter((_, k) => !usedE.has(k)),
    extra: items.filter((_, k) => !usedI.has(k)),
  };
}

// ---------- per product ----------

function compareProduct(m: Match): Issue[] {
  const { exp, item } = m;
  const issues: Issue[] = [];
  const product = exp.heading || exp.manusName;

  if (!item.labelMatchesPhoto) {
    issues.push({
      severity: "error",
      product,
      message: "The text doesn't belong to the product photo",
      found: `text "${item.name}", photo shows ${item.photoShows}`,
    });
  }

  if (!exp.found) {
    // product not in the flyer (X:-TRA "egen vara"): arithmetic, unit style + spelling can be checked
    const style = checkUnitStyle(item.price);
    if (style && !style.ok) issues.push({ severity: "error", product, message: style.message, found: item.price });
    issues.push(...arithmetic(item, product, { jfr: true, saving: true }));
    return issues;
  }

  // name, price and info all different → it's another product, say that once instead of four times
  const infoDiffers = norm(exp.info).replace(/[.\s]+$/, "") !== norm(item.info).replace(/[.\s]+$/, "");
  if (m.by === "name" && similarity(item.name, exp.heading) < 0.8 && !samePrice(item.price, exp.price) && infoDiffers) {
    issues.push({
      severity: "error",
      product,
      message: "Looks like a different product than the manus asks for",
      expected: `${exp.heading} — ${exp.price}${exp.memberPrice ? " Medlemspris" : ""} — ${exp.info} (flyer p. ${exp.page ?? "?"})`,
      found: `${item.name} — ${item.price}${item.memberPrice ? " Medlemspris" : ""} — ${item.info}`,
    });
    return issues;
  }

  if (m.by === "price" || similarity(item.name, exp.heading) < 0.8) {
    issues.push({
      severity: m.by === "price" ? "error" : "warning",
      product,
      message: "Product name differs from the flyer",
      expected: exp.heading,
      found: item.name,
    });
  }

  if (!samePrice(item.price, exp.price)) {
    issues.push({ severity: "error", product, message: "Price differs from the flyer", expected: exp.price, found: item.price });
  } else {
    issues.push(...unitIssues(item.price, exp.price, product));
  }

  if (exp.memberPrice !== item.memberPrice) {
    issues.push({
      severity: "error",
      product,
      message: exp.memberPrice ? '"Medlemspris" is missing' : '"Medlemspris" is shown but the flyer has no member price',
    });
  }
  if (exp.klipp && !item.klipp) issues.push({ severity: "warning", product, message: '"KLIPP!" badge from the flyer is missing' });

  const e = splitLimit(exp.info, exp.limit);
  const a = splitLimit(item.info, item.limit);
  if (e.limit && !a.limit) issues.push({ severity: "error", product, message: "Purchase limit is missing", expected: exp.limit ?? e.limit });
  else if (!e.limit && a.limit) issues.push({ severity: "error", product, message: "Purchase limit is not in the flyer", found: item.limit ?? a.limit });
  else if (e.limit && a.limit && e.limit !== a.limit)
    issues.push({ severity: "error", product, message: "Purchase limit differs", expected: exp.limit ?? e.limit, found: item.limit ?? a.limit });

  // line breaks after "/" come back as "Nederländerna/ Sverige" — not a real difference
  const stripEnd = (x: string) => x.replace(/\s*\/\s*/g, "/").replace(/[.\s]+$/, "");
  // ' vs ’ is the same character to a reader; a missing space after "." may just be a line break in the ad
  const quotes = (x: string) => x.replace(/[’‘`´]/g, "'");
  const squash = (x: string) => quotes(stripEnd(x)).replace(/\s+/g, "");
  if (stripEnd(e.info) !== stripEnd(a.info) && squash(e.info) === squash(a.info)) {
    if (quotes(stripEnd(e.info)) !== quotes(stripEnd(a.info)))
      issues.push({
        severity: "warning",
        product,
        message: "Spacing differs from the flyer — check for a missing space (e.g. after a full stop)",
        expected: e.info,
        found: a.info,
      });
  } else if (stripEnd(e.info) !== stripEnd(a.info)) {
    const d = wordDiff(stripEnd(e.info), stripEnd(a.info));
    const numeric = [...d.missing, ...d.extra].some(hasDigit);
    const onlyPunct = !d.missing.length && !d.extra.length;
    issues.push({
      severity: onlyPunct ? "warning" : numeric || d.missing.length + d.extra.length > 0 ? "error" : "warning",
      product,
      message: onlyPunct ? "Info text differs from the flyer in punctuation/spacing" : "Info text differs from the flyer",
      expected: e.info,
      found: a.info,
    });
  }

  // No Jfr-pris recalculation for flyer products: the flyer is the source of truth and the info-line
  // comparison above already catches a wrong Jfr-pris. Recomputed numbers that aren't in the flyer only
  // confused the team (e.g. drained-weight products). "Du sparar" only when the price matches the flyer —
  // with a wrong price the recomputed saving is nonsense and the price error is already reported.
  issues.push(...arithmetic(item, product, { jfr: false, saving: samePrice(item.price, exp.price) }));
  return issues;
}

/** Price arithmetic. jfr: recompute Jfr-pris (only for products not in the flyer — nothing else to check against). */
function arithmetic(item: AdItem, product: string, opts: { jfr: boolean; saving: boolean }): Issue[] {
  const issues: Issue[] = [];
  if (opts.jfr)
    for (const f of checkJfr(item.price, item.info)) {
      if (!f.ok) issues.push({ severity: "error", product, message: f.message, expected: f.expected, found: f.found });
    }
  for (const s of item.splashes) {
    if (/sparar/i.test(s)) {
      if (!opts.saving) continue;
      const f = checkSaving(item.price, item.info, s);
      if (f && !f.ok) issues.push({ severity: "error", product, message: f.message, expected: f.expected, found: f.found });
    } else if (/^\s*(ca\s*)?\d+([.,]\d+)?\s*(g|kg|ml|cl|dl|l|liter)\s*$/i.test(s)) {
      const f = checkWeightSplash(s, item.info);
      if (f && !f.ok) issues.push({ severity: "error", product, message: f.message, expected: f.expected, found: f.found });
    }
  }
  return issues;
}

// ---------- texts on the ad ----------

function allTexts(r: AdReading): string[] {
  return [
    r.headline ?? "",
    ...r.otherText,
    ...r.items.flatMap((i) => [i.name, i.price, i.info, i.limit ?? "", ...i.splashes]),
  ].filter((t) => !!key(t));
}

function textMatches(t: string, want: string): boolean {
  const k = key(t);
  const w = key(want);
  if (!k || !w) return false;
  // "Gäller endast torsdag 10/12 - söndag 13/12" is 85 % similar to "… 17/12 - söndag 20/12": dates must agree exactly
  if ((datesIn(want).length || datesIn(t).length) && dateKeys(t) !== dateKeys(want)) return false;
  return k === w || (w.length >= 6 && (k.includes(w) || (w.includes(k) && k.length >= 6))) || similarity(t, want) >= 0.8;
}

/** The first text on the ad that matches `want` (headline, splashes, item names…), or null. */
export function findText(r: AdReading, want: string): string | null {
  return allTexts(r).find((t) => textMatches(t, want)) ?? null;
}

// ---------- per file ----------

export function checkFile(opts: {
  file: string;
  kind: "mvk" | "poster" | "cutout";
  expected: FlyerProduct[];
  reading: AdReading;
  flyerValidity: string | null;
  manusHeadline: string | null;
  headlineNeedsPeriod: boolean;
  fileNameProducts?: string[]; // product words taken from a poster's file name
  // from the client's feedback on the card (overrides the manus)
  forbidHeadline?: boolean; // client asked for no headline
  requiredTexts?: Array<{ text: string; quote: string }>; // must appear on the ad
  forbiddenTexts?: Array<{ text: string; product: string | null; quote: string }>; // must not appear
}): FileResult {
  const { reading } = opts;
  const issues: Issue[] = [];
  const { matches, missing, extra } = matchItems(opts.expected, reading.items);

  for (const m of missing)
    issues.push({ severity: "error", product: m.heading || m.manusName, message: "Product from the manus is missing" });
  for (const x of extra)
    issues.push({
      severity: "warning",
      product: x.name,
      message: "Product is not in the manus for this ad",
      found: `${x.name} ${x.price}`.trim(),
    });

  // the same product name twice on one ad is almost always a copy-paste slip
  const names = reading.items.map((i) => key(i.name));
  names.forEach((n, i) => {
    if (n && names.indexOf(n) !== i)
      issues.push({ severity: "error", product: reading.items[i].name, message: "Same product name appears twice" });
  });

  for (const m of matches) issues.push(...compareProduct(m));

  // validity dates: every date on the ad (not only the "Aktuella priser" line)
  issues.push(...dateIssues(reading, opts.flyerValidity));

  // headline. Ads often carry several big texts (an event splash like "Kanelbullens dag 4/10!",
  // "12-PACK", "Helgerbjudande …"), so the manus headline only has to appear in one of them.
  let headline = reading.headline;
  if (opts.manusHeadline) {
    const hit = findText(reading, opts.manusHeadline);
    // the same headline with other dates in it is a real error, not a wording difference
    const wrongDates = hit
      ? null
      : allTexts(reading).find((t) => similarity(t, opts.manusHeadline!) >= 0.75 && dateKeys(t) !== dateKeys(opts.manusHeadline!));
    if (hit) headline = hit;
    else if (wrongDates) {
      issues.push({ severity: "error", message: "Dates differ from the manus headline", expected: opts.manusHeadline, found: wrongDates });
      headline = wrongDates;
    } else if (!reading.headline) issues.push({ severity: "warning", message: "Headline from the manus is missing", expected: opts.manusHeadline });
    else
      issues.push({ severity: "warning", message: "Headline differs from the manus", expected: opts.manusHeadline, found: reading.headline });
  } else if (opts.forbidHeadline && reading.headline) {
    // a text the client asked for (e.g. a bauble "Julstöket kan börja!") may be read as the headline
    const wanted = (opts.requiredTexts ?? []).some((r) => textMatches(reading.headline!, r.text));
    if (!wanted) {
      issues.push({ severity: "error", message: "The client asked to remove the headline", found: reading.headline });
      headline = null;
    }
  }
  for (const r of opts.requiredTexts ?? [])
    if (!findText(reading, r.text))
      issues.push({ severity: "error", message: `Text the client asked for is missing (client: “${r.quote}”)`, expected: r.text });
  for (const f of opts.forbiddenTexts ?? []) {
    const where = f.product
      ? reading.items
          .filter((i) => similarity(i.name, f.product!) >= 0.5)
          .flatMap((i) => [i.name, i.price, i.info, i.limit ?? "", ...i.splashes])
      : allTexts(reading);
    const hit = where.find((t) => t && key(t).includes(key(f.text)));
    if (hit)
      issues.push({
        severity: "error",
        product: f.product ?? undefined,
        message: `The client asked to remove this (client: “${f.quote}”)`,
        found: hit,
      });
  }

  if (opts.headlineNeedsPeriod && headline && !/[.!?]$/.test(norm(headline)))
    issues.push({ severity: "warning", message: 'Headline should end with a period ("Alltid punkt i rubrik")', found: headline });

  // poster file name should name products that are on the poster
  for (const p of opts.fileNameProducts ?? []) {
    if (!reading.items.some((i) => similarity(i.name, p) >= 0.5))
      issues.push({ severity: "warning", message: "File name mentions a product that isn't on the poster", found: p });
  }

  const alreadyFound = new Set(issues.map((i) => key(i.found ?? "")).filter(Boolean));
  for (const t of reading.textIssues) {
    if (key(t.text) === key(t.suggestion)) continue; // "Röda äpplen" → "Röda äpplen"
    if (alreadyFound.has(key(t.text))) continue; // same thing as an arithmetic finding
    if (Array.from(alreadyFound).some((f) => f.includes(key(t.text)))) continue; // already shown in an info-line diff
    issues.push({ severity: "warning", message: `Text: ${t.issue}`, found: t.text, expected: t.suggestion });
  }
  for (const u of reading.unreadable) issues.push({ severity: "warning", message: "Couldn't read reliably — check by eye", found: u });

  return {
    file: opts.file,
    kind: opts.kind,
    expectedCount: opts.expected.length,
    foundCount: reading.items.length,
    matchedCount: matches.length,
    issues,
  };
}

/** "X_-TRA - Jul Veckoboost 48 - Potatis i påse & Brysselkål i nät- 70x100.jpg" → ["Potatis i påse", "Brysselkål i nät"] */
export function productsFromPosterName(fileName: string): string[] {
  const base = (fileName.split("/").pop() || fileName).replace(/\.[a-z]+$/i, "");
  const m = base.match(/(?:veckoboost|v)\s*\.?\s*\d{1,2}\s*-\s*(.+?)\s*-?\s*70\s*x\s*100/i);
  if (!m) return [];
  if (/favorit|skyl|poster|samlad|alla/i.test(m[1])) return [];
  // theme words in file names ("Jul", "Påsk", "Christmas") aren't products
  const theme = /^(jul|julen|jultema|christmas|xmas|påsk|nyår|midsommar|halloween|tema|theme|veckoboost|skyl+t|poster|final|ny|new|v\d+)$/i;
  return m[1]
    .split(/\s*&\s*|\s*,\s*|\s+och\s+/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 2 && !theme.test(s));
}

// ---------- chain / brand ----------

type Chain = "xtra" | "stora" | "coopplus" | "narhandel" | "coop";

// in the ad's own texts and in file names ("Stora-Coop_V48…", "xtra-coop-v03…", "Coop+_V50…")
const CHAIN_NAMES: Array<[Chain, RegExp]> = [
  ["stora", /(?<![a-zåäö])stora[\s_-]*coop(?![a-zåäö])/i],
  ["coopplus", /\bcoop\s*\+/i],
  ["xtra", /(?<![a-zåäö])x\s*:\s*-?\s*tra(?![a-zåäö])|(?<![a-zåäö])x[\s_-]+tra(?![a-zåäö])|^xtra[\s_-]/i], // the X:-TRA logo / file prefix, not the "Xtra" product label
];

// Coop, Coop+ and Coop Närhandel cards share material ("Coop - Jul - V.51" is a Coop+ job); Stora Coop and X:-TRA don't
const family = (c: Chain) => (c === "stora" || c === "xtra" ? c : "coop");

function otherChain(text: string, own: Chain): Chain | null {
  for (const [c, re] of CHAIN_NAMES) if (family(c) !== family(own) && re.test(text)) return c;
  return null;
}

export function chainLabel(chain: string | null): string {
  return chain === "stora" ? "Stora Coop" : chain === "coopplus" ? "Coop+" : chain === "xtra" ? "X:-TRA" : chain === "narhandel" ? "Coop Närhandel" : "Coop";
}

/**
 * Another chain's name in the ad's own texts (logo line, slogan, headline) — the Coop+ V49 poster said "Stora Coop".
 * Product names and info lines are not scanned: "Xtra. Fryst." is a product brand that every chain sells.
 */
export function chainIssues(reading: AdReading, chain: Chain | null): Issue[] {
  if (!chain) return [];
  const hit = [reading.headline ?? "", ...reading.otherText].filter(Boolean).find((t) => otherChain(t, chain));
  return hit ? [{ severity: "error", message: `Another chain's name is on the ad — this card is ${chainLabel(chain)}`, found: hit }] : [];
}

/** A file named for another chain or week is usually a copy of an old job ("X-TRA - Veckoboost 50 …" on the V51 card). */
export function fileNameIssues(fileName: string, chain: Chain | null, week: number | null): Issue[] {
  const base = (fileName.split("/").pop() || fileName).replace(/\.[a-z0-9]+$/i, "");
  const issues: Issue[] = [];
  if (chain && otherChain(base, chain))
    issues.push({ severity: "warning", message: `File name is for another chain — this card is ${chainLabel(chain)}. Is it an old file?`, found: base });
  const wk = base.match(/(?:veckoboost|vecka|\bv)[\s._-]*0?(\d{1,2})(?!\d)/i);
  if (week && wk && Number(wk[1]) !== week)
    issues.push({ severity: "warning", message: `File name says week ${Number(wk[1])}, the card is week ${week} — is it an old file?`, found: base });
  return issues;
}
