#!/usr/bin/env node
// KAZM site test lab — the front end's decision logic.
//
//   node test/run.js
//
// Why this exists: on 2026-12-27 two bugs shipped to mellowmountainradio.com
// that nothing could have caught, because no CI covered main.js at all.
//
//   1. getAlerts() returned [] both when the National Weather Service said
//      "no alerts" and when it could not be reached. The Oak Creek card then
//      printed "Flash-flood risk: Low — Dry pattern and steady flow." beside
//      "Swimming: Good — find your hole", on a creek that floods under blue
//      skies. An affirmative safety claim manufactured from absent data.
//
//   2. USGS replays the last reading a dead sensor ever sent, keeping its
//      original timestamp. Oak Creek's temperature and turbidity probes had
//      been down since 2026-11-01, so the card showed a 56-day-old 53°F water
//      temperature as current, next to "updated 2 hr ago".
//
// Both are pure functions of their inputs, so both are testable here.
//
// Design rules, following mcp-server/test/run.js:
//
//  1. NO DEPENDENCIES. Not even a browser. main.js is one 9,700-line IIFE that
//     exports nothing, so the functions under test are lifted out of its source
//     and evaluated in node:vm. That is a real constraint and it is deliberate:
//     the alternative was either a Playwright install in CI or refactoring live
//     production JS purely to make it importable.
//
//  2. EXTRACTION MUST FAIL LOUDLY. extract() requires exactly one match for a
//     function name. Rename or duplicate a function and this suite errors
//     instead of quietly testing nothing. A test that silently stops covering
//     its subject is worse than no test, and this project has already been
//     burned once by a harness reading a stale copy of its target.
//
//  3. NO NETWORK. fetch is injected. The suite must not go red because the
//     Forest Service had a bad morning — that trains people to ignore red.
//
// ── Known issues ──────────────────────────────────────────────────────────
// An entry in KNOWN_ISSUES that FAILS is reported but does not break the build.
// An entry that PASSES breaks the build, because the exemption is now stale.

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import vm from "vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const SRC = readFileSync(join(ROOT, "main.js"), "utf8");

const KNOWN_ISSUES = [];

let pass = 0, fail = 0, known = 0;
const staleEntries = [];

function record(name, okFlag, detail) {
  const isKnown = KNOWN_ISSUES.includes(name);
  if (okFlag && isKnown) { staleEntries.push(name); console.log(`  \x1b[35mSTALE\x1b[0m ${name} — known issue now passes`); return; }
  if (okFlag) { pass++; console.log(`  \x1b[32mok\x1b[0m   ${name}`); return; }
  if (isKnown) { known++; console.log(`  \x1b[33mknown\x1b[0m ${name}${detail ? " — " + detail : ""}`); return; }
  fail++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? "\n         " + detail : ""}`);
}
// Assertions take either a value or a thunk. A thunk that throws is a FAIL,
// not a crash: broken code is exactly when the rest of the suite still needs
// to report, and an exception here used to abort every later suite.
function evaluate(v) {
  if (typeof v !== "function") return { ok: true, value: v };
  try { return { ok: true, value: v() }; }
  catch (e) { return { ok: false, err: e && e.message ? e.message : String(e) }; }
}
function ok(name, cond, detail) {
  const r = evaluate(cond);
  if (!r.ok) return record(name, false, `threw: ${r.err}`);
  return record(name, !!r.value, detail);
}
function eq(name, got, want) {
  const r = evaluate(got);
  if (!r.ok) return record(name, false, `threw: ${r.err}`);
  return record(name, Object.is(r.value, want),
                `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.value)}`);
}

// ── Lifting functions out of the IIFE ─────────────────────────────────────

function extract(name) {
  const re = new RegExp("\\bfunction\\s+" + name + "\\s*\\(", "g");
  const hits = [...SRC.matchAll(re)];
  if (hits.length !== 1) {
    throw new Error(`extract(${name}): found ${hits.length} definitions, expected exactly 1. ` +
                    `main.js changed shape — fix this suite rather than deleting the test.`);
  }
  let depth = 0, j = SRC.indexOf("{", hits[0].index);
  for (; j < SRC.length; j++) {
    if (SRC[j] === "{") depth++;
    else if (SRC[j] === "}" && !--depth) break;
  }
  return SRC.slice(hits[0].index, j + 1);
}

function extractVar(name) {
  const m = SRC.match(new RegExp("\\bvar\\s+" + name + "\\s*=\\s*[^;]+;"));
  if (!m) throw new Error(`extractVar(${name}): not found in main.js`);
  return m[0];
}

// Build a context holding the named functions/vars and nothing else.
function sandbox(fns, vars = [], extra = {}) {
  const ctx = vm.createContext({ console, Date, Math, JSON, RegExp, String, Number, isFinite, ...extra });
  for (const v of vars) vm.runInContext(extractVar(v), ctx);
  for (const f of fns) vm.runInContext(extract(f), ctx);
  return ctx;
}
const call = (ctx, expr) => vm.runInContext(expr, ctx);

// ── A. The alert feed: unreachable must not read as "no alerts" ───────────

async function suiteAlerts() {
  console.log("\n\x1b[1malert feed — unreachable is not an all-clear\x1b[0m");

  // getAlerts memoizes in _alertsPromise, so every case gets a fresh context.
  const run = async (fetchImpl) => {
    const ctx = sandbox(["getAlerts"], ["NWS_ALERTS", "_alertsPromise"], { fetch: fetchImpl, Promise });
    return await call(ctx, "getAlerts()");
  };
  const res = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  eq("a 503 from NWS resolves to null, not an empty list",
     await run(async () => res(503, "upstream")), null);

  eq("a 404 from NWS resolves to null",
     await run(async () => res(404, {})), null);

  eq("a network failure resolves to null",
     await run(async () => { throw new Error("getaddrinfo ENOTFOUND"); }), null);

  eq("a 200 whose body has no features array resolves to null",
     await run(async () => res(200, { malformed: true })), null);

  const empty = await run(async () => res(200, { features: [] }));
  ok("a real all-clear (200, zero features) resolves to [] — NOT null",
     Array.isArray(empty) && empty.length === 0, `got ${JSON.stringify(empty)}`);

  const live = await run(async () => res(200, {
    features: [{ properties: { event: "Flash Flood Warning", severity: "Severe" } }],
  }));
  ok("active alerts come back as their properties",
     Array.isArray(live) && live.length === 1 && live[0].event === "Flash Flood Warning",
     `got ${JSON.stringify(live)}`);
}

// ── B. The flood verdict ──────────────────────────────────────────────────

function suiteFlood() {
  console.log("\n\x1b[1mflash-flood verdict\x1b[0m");
  const ctx = sandbox(["creekFlood"]);
  const F = (alerts) => call(ctx, `creekFlood(${JSON.stringify(alerts)}, 0, 0, 0, 52)`);

  // The bug: dry forecast + unreachable feed used to fall through to "low".
  const unknown = evaluate(() => F(null)).value || {};
  ok("an unreachable feed yields 'unknown', never a risk level", () => unknown.k === "unknown", `got k=${unknown.k}`);
  ok("...and it is not reported as Low", unknown.k !== "low");
  ok("...and the copy says plainly it is not an all-clear", () => /not an all-clear/i.test(unknown.note), unknown.note);
  ok("...and it names the NWS feed as the thing that failed", () => /National Weather Service/i.test(unknown.note));
  eq("an undefined alert list is treated as unknown too", () => F(undefined).k, "unknown");

  // Regressions: the genuine paths must be untouched.
  eq("a genuine all-clear (feed answered, zero alerts) still reads Low", () => F([]).k, "low");
  eq("a Flash Flood Warning still reads extreme", () => F([{ event: "Flash Flood Warning" }]).k, "extreme");
  eq("a Flood Watch still reads high", () => F([{ event: "Flood Watch" }]).k, "high");
  eq("a Flood Advisory still reads high", () => F([{ event: "Flood Advisory" }]).k, "high");

  // Rain-driven escalation must still work when the feed IS readable.
  eq("heavy rain in the forecast still escalates with an empty alert list",
     () => call(ctx, "creekFlood([], 0.8, 70, 0, 52).k"), "elevated");
}

// ── C. The "safe for kids?" answer ────────────────────────────────────────

function suiteKids() {
  console.log("\n\x1b[1msafe-for-kids verdict\x1b[0m");
  const ctx = sandbox(["creekKids"]);
  const K = (cfs, k) => call(ctx, `creekKids(${cfs}, ${JSON.stringify({ k })})`);

  ok("with the alert feed down, it defers to NWS rather than answering",
     () => /NWS/i.test(K(52, "unknown").label));
  ok("...and does not say the creek is good with supervision",
     () => !/Good with supervision/i.test(K(52, "unknown").label));
  eq("with a readable feed and calm flow it still says good with supervision",
     () => K(52, "low").label, "Good with supervision");
  eq("dangerous measured flow still wins over an unknown alert feed",
     () => K(300, "unknown").label, "Not right now");
  eq("an actual flood warning still says not right now", () => K(52, "extreme").label, "Not right now");
}

// ── D. Stale USGS sensors ─────────────────────────────────────────────────

function suiteStale() {
  console.log("\n\x1b[1mstale USGS sensors\x1b[0m");
  let ctx;
  try {
    ctx = sandbox(
      ["parseCreek", "creekFlow", "creekMM", "creekClarity", "creekKids", "creekFlood", "creekAgo", "creekTemp"],
      ["CREEK_MAX_AGE_MS"],
    );
  } catch (e) {
    // No staleness guard in main.js at all — that IS the bug this suite covers.
    ok("main.js declares a staleness cutoff for USGS readings", false, e.message);
    return;
  }

  // Shaped exactly like the live gauge 09504420 response.
  const series = (code, value, dateTime) => ({
    variable: { variableCode: [{ value: code }] },
    values: [{ value: [{ value: String(value), dateTime }] }],
  });
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const FRESH = iso(5 * 60 * 1000);          // 5 minutes old
  const DEAD  = "2026-11-01T19:15:00.000-07:00"; // when the probes actually died

  const parse = (ts) => call(ctx,
    `parseCreek(${JSON.stringify({ value: { timeSeries: ts } })}, null, [])`);

  // The live situation on 2026-12-27: flow current, temp and turbidity months old.
  const mixed = evaluate(() => parse([
    series("00060", 52.0, FRESH),
    series("00065", 1.96, FRESH),
    series("00010", 11.8, DEAD),
    series("63680", 1750, DEAD),
  ])).value;
  ok("a live flow reading is kept", () => mixed && mixed.cfs === 52);
  ok("a live gage height is kept", () => mixed && mixed.ft === 1.96);
  eq("a 56-day-old water temperature is dropped, not shown as current", () => mixed && mixed.tf, null);
  eq("a 56-day-old turbidity reading is dropped", () => mixed && mixed.ntu, null);
  eq("...so no clarity verdict is invented from it", () => mixed && mixed.clarity, null);

  // Regression: when the probes are alive, nothing is suppressed.
  const allFresh = evaluate(() => parse([
    series("00060", 52.0, FRESH),
    series("00065", 1.96, FRESH),
    series("00010", 11.8, FRESH),
    series("63680", 1.2, FRESH),
  ])).value;
  eq("a current water temperature is still reported", () => allFresh && allFresh.tf, 53);
  ok("a current turbidity still produces a clarity verdict", () => allFresh && allFresh.clarity && allFresh.clarity.label);

  // A wholly dead gauge must yield nothing, so the card shows its unavailable state.
  eq("every sensor stale yields no snapshot at all",
     () => parse([series("00060", 52.0, DEAD), series("00065", 1.96, DEAD)]), null);

  // A reading with no timestamp cannot be aged, so it cannot be trusted.
  eq("a reading with an unparseable timestamp is dropped",
     () => parse([series("00060", 52.0, "not-a-date"), series("00065", 1.96, FRESH)]).cfs, null);
}

// ── E. Stale fire restrictions ────────────────────────────────────────────

function suiteFire() {
  console.log("\n\x1b[1mstale fire restrictions\x1b[0m");
  let ctx;
  try { ctx = sandbox(["fireStaleDays", "fireStaleNote"], ["FIRE_STALE_MS"], { esc: x => String(x) }); }
  catch (e) { ok("main.js discloses the age of fire.json", false, e.message); return; }

  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const D = (o) => JSON.stringify(o);
  const staleDays = (o) => call(ctx, `fireStaleDays(${D(o)})`);
  const note = (o) => call(ctx, `fireStaleNote(${D(o)})`);

  // The live situation on 2026-12-30: eight days old behind a standing 403.
  const real = { updated: daysAgo(8), last_fetch_error: "fs.usda.gov 403", stage: 0 };
  eq("an eight-day-old file is reported as eight days stale", () => staleDays(real), 8);
  ok("...and the caveat says so in the card", () => /8 days ago/.test(note(real)));
  ok("...and names why the source went quiet", () => /fs\.usda\.gov 403/.test(note(real)));
  ok("...and warns it may be out of date", () => /out of date/i.test(note(real)));

  // Fresh data must stay silent — a caveat on every card teaches people to
  // ignore it, which is the failure mode this is meant to avoid.
  eq("a file refreshed an hour ago is not stale", () => staleDays({ updated: daysAgo(1 / 24) }), null);
  eq("...and gets no caveat", () => note({ updated: daysAgo(1 / 24) }), "");
  eq("a file one day old is still within tolerance", () => staleDays({ updated: daysAgo(1) }), null);
  eq("three days old is stale", () => staleDays({ updated: daysAgo(3) }), 3);

  // A transient error on otherwise-current data is not a staleness problem.
  eq("a recent fetch error with fresh data raises no caveat",
     () => note({ updated: daysAgo(0.1), last_fetch_error: "timeout" }), "");

  // Missing or unparseable timestamps cannot be aged, so nothing is claimed.
  eq("a file with no updated field yields no false age", () => staleDays({ stage: 0 }), null);
  eq("an unparseable timestamp yields no false age", () => staleDays({ updated: "not-a-date" }), null);
}

// ── F. Stale news feeds ───────────────────────────────────────────────────

function suiteNews() {
  console.log("\n\x1b[1mstale news feeds\x1b[0m");
  let ctx;
  try { ctx = sandbox(["feedStaleDays", "newsFromJson"], [], { esc: x => String(x), fetch: async () => { throw new Error("no network in tests"); } }); }
  catch (e) { ok("main.js can tell a stale feed from a current one", false, e.message); return; }

  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const sd = (m) => call(ctx, `feedStaleDays(${JSON.stringify(m)})`);

  eq("a feed that last succeeded 31 days ago reports 31", () => sd({ since: daysAgo(31) }), 31);
  eq("no `since` yields no invented age", () => sd({ error: "HTTP 404" }), null);
  eq("an unparseable `since` yields no invented age", () => sd({ since: "not-a-date" }), null);
  eq("null metadata is handled", () => sd(null), null);

  // renderFeed is the thing that must actually say so. It touches the DOM, so
  // assert on the markup it builds rather than on a rendered page.
  const src = SRC;
  ok("renderFeed emits a caveat when the feed is flagged stale",
     /items\.staleFeed/.test(src) && /rss-stale/.test(src));
  ok("...naming how long the publisher has been silent",
     /stopped answering/.test(src));
  ok("...and saying plainly these are not today's stories",
     /not today\\u2019s|not today\u2019s/.test(src));
  ok("newsFromJson carries the flag off news.json rather than dropping it",
     /feed\.stale/.test(src) && /staleFeed/.test(src));
  ok("...including the publisher's error",
     /last_fetch_error/.test(src));
}

// ── G. The safety copy itself ─────────────────────────────────────────────

function suiteCopy() {
  console.log("\n\x1b[1msafety wording\x1b[0m");
  const notAllClear = (SRC.match(/not an all-clear/gi) || []).length;
  ok("the 'not an all-clear' wording survives on every path that needs it (creek, roads, corridors)",
     notAllClear >= 3, `found ${notAllClear}, expected at least 3`);
  ok("the roads board still refuses to imply an all-clear when AZ511 is silent",
     /Road incident data is unavailable/i.test(SRC));
  ok("the alert banner still renders an explicit unavailable chip",
     /wx-alert-chip--off/.test(SRC));
}

// ── run ───────────────────────────────────────────────────────────────────

const only = process.argv[2];
const suites = { alerts: suiteAlerts, flood: suiteFlood, kids: suiteKids, stale: suiteStale, fire: suiteFire, news: suiteNews, copy: suiteCopy };

for (const [name, fn] of Object.entries(suites)) {
  if (only && only !== name) continue;
  try { await fn(); }
  catch (e) { record(`suite '${name}' ran to completion`, false, (e && e.message) || String(e)); }
}

console.log(`\n  \x1b[32m${pass} passed\x1b[0m  \x1b[31m${fail} failed\x1b[0m  ` +
            `\x1b[33m${known} known\x1b[0m  \x1b[35m${staleEntries.length} stale\x1b[0m`);

if (staleEntries.length) {
  console.log(`\n\x1b[35mThese are listed in KNOWN_ISSUES but now pass. Delete the entries:\x1b[0m`);
  staleEntries.forEach((n) => console.log(`  - ${n}`));
}
process.exit(fail || staleEntries.length ? 1 : 0);
