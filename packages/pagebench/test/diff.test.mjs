import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateKeyPair, signLicense } from "../lib/license.mjs";
import {
  diffFindingKey, validateReport, parseFailOnDrop, compareReports, evaluateDiffGate, formatDiffCiSummary,
} from "../lib/diff.mjs";
import { renderDiffHtml, renderDiffMarkdown } from "../lib/diff-report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "..", "bin", "pagebench.mjs");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pb-diff-"));

function tmpDir(name) {
  const d = path.join(TMP_ROOT, name + "-" + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function runCli(args, { env = {}, cwd = TMP_ROOT } = {}) {
  return new Promise((resolve) => {
    const baseEnv = { ...process.env };
    for (const k of ["PAGEBENCH_LICENSE", "PAGEBENCH_LICENSE_PUBLIC_KEY", "PAGEBENCH_LICENSE_VALIDATE_URL", "PAGEBENCH_POLAR_ORG_ID", "PAGEBENCH_LICENSE_PRIVATE_KEY", "PAGEBENCH_LICENSE_CACHE"]) delete baseEnv[k];
    baseEnv.PAGEBENCH_LICENSE_CACHE = path.join(TMP_ROOT, "default-empty-cache.json");
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...baseEnv, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 30000);
    child.on("close", (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr }); });
  });
}

function proEnv(tier, dir) {
  const kp = generateKeyPair();
  const key = signLicense({ tier, sub: "agency@example.com" }, kp.privateKeyPem);
  return {
    PAGEBENCH_LICENSE: key,
    PAGEBENCH_LICENSE_PUBLIC_KEY: kp.publicKeyPem.replace(/\n/g, "\\n"),
    PAGEBENCH_LICENSE_CACHE: path.join(dir, "cache.json"),
  };
}

// ---------------------------------------------------------------------------
// Fixtures: before (54/D) and after (86/A) single-page reports
// ---------------------------------------------------------------------------

const URL_MAIN = "https://client.example/";

function bots(status) {
  return [
    { name: "GPTBot", operator: "OpenAI", status },
    { name: "OAI-SearchBot", operator: "OpenAI", status },
    { name: "ClaudeBot", operator: "Anthropic", status },
  ];
}

function beforeReport() {
  return {
    product: "pagebench", version: "0.1.0", mode: "raw-html", fetchedAt: "2026-12-18T09:00:00.000Z",
    url: URL_MAIN, finalUrl: URL_MAIN, title: "Hi",
    scores: { overall: 54, geo: 50, scripts: 55, meta: 56 },
    meta: {
      title: "Hi", description: "", canonical: null, robots: "", viewport: "width=device-width, initial-scale=1", lang: "en",
      h1s: ["One", "Two", "Three", "Four"], ogTitle: "Hi", ogImage: "", totalImages: 12, missingDimensions: 14, missingAlt: 7,
      wordCount: 300, detail: { findings: [
        { severity: "medium", msg: "Title is short (2 chars): \"Hi\"." },
        { severity: "low", msg: "No canonical link - duplicates can dilute search signals." },
        { severity: "medium", msg: "7 image(s) missing alt text." },
      ] },
    },
    scripts: {
      score: 55, counts: { total: 40, external: 30, inline: 10, inlineKB: 120, blocking: 3 }, externalScripts: [],
      thirdPartyHosts: [{ host: "cdn.rebuy.com", scripts: 12 }, { host: "static.klaviyo.com", scripts: 8 }, { host: "cdn.shopify.com", scripts: 6 }],
      vendors: [{ vendor: "Rebuy" }, { vendor: "Klaviyo" }, { vendor: "Shopify" }],
      findings: [
        { severity: "high", msg: "3 render-blocking external script(s) in <head>: https://cdn.rebuy.com/a.js, https://static.klaviyo.com/b.js." },
        { severity: "medium", msg: "30 external scripts referenced in HTML - high tag sprawl." },
      ],
    },
    geo: {
      score: 50, robots: { present: true, bots: bots("blocked") }, llms: { present: false, valid: false },
      jsonld: { present: false, valid: false, types: [] }, ssr: { rawWords: 120, renderedWords: 120, parity: 100, verdict: "good" },
      rawWords: 120, renderedWords: 120,
      findings: [
        { severity: "high", msg: "AI search/answer crawlers blocked from the homepage: OAI-SearchBot, ClaudeBot." },
        { severity: "medium", msg: "No JSON-LD structured data found. Search engines and AI assistants cannot reliably extract products, FAQs, reviews or entities." },
        { severity: "high", msg: "Client-rendered shell: raw HTML exposes only ~40 words with client-rendering markers (empty root node) - AI crawlers may see almost nothing." },
      ],
    },
    deep: { findings: [] },
    patches: {},
  };
}

function afterReport() {
  const r = beforeReport();
  r.fetchedAt = "2026-12-21T09:00:00.000Z";
  r.title = "Client - Web performance audits for Shopify teams";
  r.scores = { overall: 86, geo: 92, scripts: 80, meta: 82 };
  r.meta = {
    ...r.meta,
    title: r.title, description: "PageBench audits Shopify storefronts for script bloat, AI-search readiness and mobile layout issues. Book a teardown.",
    canonical: URL_MAIN, h1s: ["One"], missingDimensions: 0, missingAlt: 1, wordCount: 520,
    detail: { findings: [{ severity: "low", msg: "1 image(s) missing alt text." }] },
  };
  r.scripts = {
    ...r.scripts,
    score: 80, counts: { total: 22, external: 14, inline: 8, inlineKB: 60, blocking: 1 },
    thirdPartyHosts: [{ host: "cdn.shopify.com", scripts: 6 }],
    vendors: [{ vendor: "Shopify" }],
    findings: [{ severity: "medium", msg: "1 render-blocking external script(s) in <head>: https://cdn.shopify.com/x.js." }],
  };
  r.geo = {
    ...r.geo,
    score: 92, robots: { present: true, bots: bots("allowed") }, llms: { present: true, valid: true },
    jsonld: { present: true, valid: true, types: ["Organization", "WebSite", "FAQPage"] },
    ssr: { rawWords: 540, renderedWords: 540, parity: 100, verdict: "good" }, rawWords: 540, renderedWords: 540,
    findings: [],
  };
  r.deep = { findings: [] };
  return r;
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test("diff finding template keys collapse counts, plurals, quotes, URLs and list tails", () => {
  assert.equal(diffFindingKey("3 images missing alt text."), diffFindingKey("1 image missing alt text."));
  assert.equal(diffFindingKey("3 image(s) missing alt text."), diffFindingKey("1 image(s) missing alt text."));
  assert.equal(
    diffFindingKey("2 render-blocking external script(s) in <head>: https://a.com/x.js, https://b.com/y.js."),
    diffFindingKey("1 render-blocking external script(s) in <head>: https://c.com/z.js."),
  );
  assert.equal(
    diffFindingKey('Title is short (12 chars): "Hi there".'),
    diffFindingKey('Title is short (48 chars): "Another title".'),
  );
  assert.equal(
    diffFindingKey("AI search/answer crawlers blocked from the homepage: GPTBot, ClaudeBot."),
    diffFindingKey("AI search/answer crawlers blocked from the homepage: OAI-SearchBot."),
  );
  assert.equal(
    diffFindingKey("4 of 12 <img> tags lack width/height (CLS risk)."),
    diffFindingKey("9 of 40 <img> tags lack width/height (CLS risk)."),
  );
  assert.notEqual(diffFindingKey("Missing meta description."), diffFindingKey('Missing <title>.'));
  assert.notEqual(
    diffFindingKey("AI search/answer crawlers blocked from the homepage: GPTBot."),
    diffFindingKey("AI answer crawlers see partial path rules: GPTBot."),
  );
});

test("diff: informational findings never count as new regressions", () => {
  const before = afterReport();
  const after = afterReport();
  after.geo.findings = [{ severity: "info", msg: "No blocking scripts or obvious vendor overlap detected in raw HTML." }];
  after.meta.detail.findings = [];
  const d = compareReports(before, after, { now: new Date("2026-12-21T10:00:00Z") });
  assert.equal(d.findings.summary.added, 0);
  assert.equal(d.findings.added.length, 0);
  assert.equal(d.findings.summary.resolved, 1); // the removed low finding is still a win
  assert.equal(d.gate.passed, true);
});

test("parseFailOnDrop + validateReport reject bad inputs cleanly", () => {
  assert.deepEqual(parseFailOnDrop(null), { ok: true, value: null });
  assert.deepEqual(parseFailOnDrop("5"), { ok: true, value: 5 });
  assert.deepEqual(parseFailOnDrop("0"), { ok: true, value: 0 });
  assert.equal(parseFailOnDrop("-1").ok, false);
  assert.equal(parseFailOnDrop("abc").ok, false);
  assert.equal(parseFailOnDrop("101").ok, false);
  assert.match(parseFailOnDrop("abc").message, /--fail-on-drop must be a number between 0 and 100/);

  assert.equal(validateReport(beforeReport()).ok, true);
  assert.match(validateReport({ kind: "pagebench-batch", pages: [] }).message, /batch report/);
  assert.equal(validateReport([{ scores: { overall: 1 } }]).ok, false);
  assert.match(validateReport({ url: "https://x.test" }).message, /missing scores\.overall/);
  assert.equal(validateReport(null).ok, false);
});

test("compareReports: improvement fixture detects resolved, vendor, GEO and meta changes", () => {
  const diff = compareReports(beforeReport(), afterReport(), { now: new Date("2026-12-21T10:00:00Z") });
  assert.equal(diff.kind, "pagebench-diff");
  assert.equal(diff.generatedAt, "2026-12-21T10:00:00.000Z");
  assert.deepEqual(diff.before.scores, { overall: 54, geo: 50, scripts: 55, meta: 56 });
  assert.deepEqual(diff.after.scores, { overall: 86, geo: 92, scripts: 80, meta: 82 });
  assert.deepEqual(diff.deltas, { overall: 32, geo: 42, scripts: 25, meta: 26, gradeChange: "D -> A", direction: "improved" });
  assert.deepEqual(diff.warnings, []);

  assert.equal(diff.findings.summary.resolved, 6);
  assert.equal(diff.findings.summary.added, 0);
  assert.equal(diff.findings.summary.persisting, 2);
  assert.equal(diff.findings.summary.escalated, 0);
  const resolvedMsgs = diff.findings.resolved.map((f) => f.msg).join(" | ");
  assert.match(resolvedMsgs, /AI search\/answer crawlers blocked/);
  assert.match(resolvedMsgs, /No JSON-LD structured data found/);
  assert.match(resolvedMsgs, /Title is short/);
  assert.match(resolvedMsgs, /No canonical link/);
  assert.match(resolvedMsgs, /30 external scripts referenced/);
  assert.equal(diff.findings.resolved[0].severity, "high"); // sorted by severity

  const alt = diff.findings.persisting.find((p) => /missing alt text/.test(p.afterMsg));
  assert.ok(alt, "alt-text count shift must persist");
  assert.equal(alt.severityBefore, "medium");
  assert.equal(alt.severityAfter, "low");
  assert.equal(alt.escalated, false);
  assert.equal(alt.deescalated, true);
  assert.match(alt.beforeMsg, /^7 image\(s\)/);
  assert.match(alt.afterMsg, /^1 image\(s\)/);
  assert.equal(alt.msgChanged, true);
  const blocking = diff.findings.persisting.find((p) => /render-blocking/.test(p.afterMsg));
  assert.ok(blocking, "render-blocking list shift must persist");
  assert.equal(blocking.severityBefore, "high");
  assert.equal(blocking.severityAfter, "medium");
  assert.equal(blocking.escalated, false);

  assert.deepEqual(diff.vendors, { added: [], removed: ["Klaviyo", "Rebuy"], unchangedCount: 1 });
  assert.deepEqual(diff.bloat, {
    externalBefore: 30, externalAfter: 14, externalDelta: -16,
    totalBefore: 40, totalAfter: 22, totalDelta: -18,
    thirdPartyHostsBefore: 3, thirdPartyHostsAfter: 1,
    inlineKBBefore: 120, inlineKBAfter: 60,
  });
  assert.deepEqual(diff.geoChanges.robotsChanged.map((r) => [r.name, r.before, r.after]), [
    ["ClaudeBot", "blocked", "allowed"], ["GPTBot", "blocked", "allowed"], ["OAI-SearchBot", "blocked", "allowed"],
  ]);
  assert.equal(diff.geoChanges.llmsChange, "missing -> valid");
  assert.deepEqual(diff.geoChanges.jsonLdAdded, ["FAQPage", "Organization", "WebSite"]);
  assert.deepEqual(diff.geoChanges.jsonLdRemoved, []);
  assert.equal(diff.geoChanges.jsonLdValidChange, "invalid -> valid");
  assert.equal(diff.geoChanges.ssrWordsDelta, 420);
  assert.equal(diff.metaChanges.titleChanged, true);
  assert.equal(diff.metaChanges.canonicalChanged, true);
  assert.equal(diff.metaChanges.h1Delta, -3);
  assert.equal(diff.metaChanges.missingDimsDelta, -14);
  assert.equal(diff.metaChanges.missingAltDelta, -6);
  assert.equal(diff.metaChanges.wordDelta, 220);
  assert.deepEqual(diff.gate, { passed: true, gated: false, thresholds: [], reasons: [], drop: 0 });
});

test("count-shift and severity changes stay persisting; real escalations count as new", () => {
  // Count shift only: alert text stays the same template -> no phantom add.
  const b = beforeReport();
  const a = afterReport();
  a.meta.detail.findings = [{ severity: "low", msg: "1 image(s) missing alt text." }];
  // Remove every other before finding so only the image finding persists.
  b.geo.findings = []; b.scripts.findings = []; b.meta.detail.findings = [
    { severity: "medium", msg: "7 image(s) missing alt text." },
  ];
  a.geo.findings = []; a.scripts.findings = [];
  b.scores.overall = 70; a.scores.overall = 68;
  const d = compareReports(b, a, { gate: { failOnNewHigh: true, failOnNewMedium: true, failOnDrop: 5 } });
  assert.equal(d.findings.summary.resolved, 0);
  assert.equal(d.findings.summary.added, 0);
  assert.equal(d.findings.summary.persisting, 1);
  assert.equal(d.findings.summary.escalated, 0);
  assert.equal(d.gate.passed, true); // de-escalation + 2-pt drop < 5

  // Medium -> high escalation on the same template must trip --fail-on-new-high.
  const b2 = beforeReport();
  const a2 = afterReport();
  b2.geo.findings = []; b2.scripts.findings = []; b2.meta.detail.findings = [
    { severity: "medium", msg: "2 of 12 <img> tags lack width/height (CLS risk)." },
  ];
  a2.geo.findings = []; a2.scripts.findings = []; a2.meta.detail.findings = [
    { severity: "high", msg: "9 of 14 <img> tags lack width/height (CLS risk)." },
  ];
  const d2 = compareReports(b2, a2, { gate: { failOnNewHigh: true } });
  assert.equal(d2.findings.summary.persisting, 1);
  assert.equal(d2.findings.summary.escalated, 1);
  assert.equal(d2.findings.persisting[0].escalated, true);
  assert.equal(d2.gate.passed, false);
  assert.match(d2.gate.reasons[0], /1 new high-severity finding \(--fail-on-new-high\)/);

  // A genuinely new high finding also trips the gate.
  const a3 = afterReport();
  a3.geo.findings = [...a3.geo.findings, { severity: "high", msg: "Meta robots says \"noindex\" - page is excluded from search indexes." }];
  const d3 = compareReports(afterReport(), a3, { gate: { failOnNewHigh: true, failOnNewMedium: true } });
  assert.equal(d3.findings.summary.added, 1);
  assert.equal(d3.gate.passed, false);
  assert.match(d3.gate.reasons.join(" "), /high-severity/);
  const d3m = compareReports(afterReport(), a3, { gate: { failOnNewMedium: true } });
  assert.equal(d3m.gate.passed, false);
  assert.match(d3m.gate.reasons.join(" "), /new high\/medium finding/);
});

test("gate math for --fail-on-drop (0 = any drop, N = drop of at least N) and default informational", () => {
  const regressed = compareReports(afterReport(), beforeReport()); // 86 -> 54, drop 32
  assert.equal(regressed.deltas.direction, "regressed");
  assert.equal(regressed.findings.summary.added, 6);
  assert.equal(regressed.findings.summary.resolved, 0);
  assert.equal(regressed.gate.gated, false);
  assert.equal(regressed.gate.passed, true);
  assert.match(formatDiffCiSummary(regressed), /GATE PASSED \(no thresholds configured\)/);

  assert.equal(evaluateDiffGate(regressed, { failOnDrop: 32 }).passed, false);
  assert.equal(evaluateDiffGate(regressed, { failOnDrop: 33 }).passed, true);
  assert.equal(evaluateDiffGate(regressed, { failOnDrop: 5 }).passed, false);
  assert.equal(evaluateDiffGate(regressed, { failOnDrop: 0 }).passed, false);
  assert.equal(evaluateDiffGate(compareReports(beforeReport(), afterReport()), { failOnDrop: 0 }).passed, true);

  const same = compareReports(beforeReport(), beforeReport(), { gate: { failOnDrop: 0 } });
  assert.equal(same.gate.gated, true);
  assert.equal(same.gate.passed, true);
  assert.deepEqual(same.deltas, { overall: 0, geo: 0, scripts: 0, meta: 0, gradeChange: "D -> D", direction: "unchanged" });

  const passText = formatDiffCiSummary(compareReports(beforeReport(), afterReport(), { gate: { failOnDrop: 5, failOnNewHigh: true } }));
  assert.match(passText, /^PageBench diff CI \| https:\/\/client\.example\/ \| 54\/100 \(D\) -> 86\/100 \(A\) \| \+32 pts \| Resolved: 6 \| New: 0 \| Persisting: 2/m);
  assert.match(passText, /GATE PASSED \(--fail-on-drop 5, --fail-on-new-high\)/);
  const failText = formatDiffCiSummary(regressed);
  assert.match(failText, /54\/100 \(D\)/);
});

test("URL and mode mismatches become warnings, not failures", () => {
  const staged = afterReport();
  staged.finalUrl = "https://staging.client.example/";
  staged.url = "https://staging.client.example/";
  const d1 = compareReports(beforeReport(), staged, { gate: { failOnDrop: 5 } });
  assert.equal(d1.warnings.length, 1);
  assert.match(d1.warnings[0], /URL differs: before https:\/\/client\.example\/, after https:\/\/staging\.client\.example\//);
  assert.equal(d1.gate.passed, true);
  assert.equal(d1.gate.gated, true);

  // Same host, different protocol / www / trailing slash -> no URL warning.
  const sameHost = afterReport();
  sameHost.url = "http://www.client.example";
  sameHost.finalUrl = "http://www.client.example";
  assert.equal(compareReports(beforeReport(), sameHost).warnings.length, 0);

  const deepAfter = afterReport();
  deepAfter.mode = "deep-cdp";
  deepAfter.scores.deep = 78;
  const d2 = compareReports(beforeReport(), deepAfter);
  assert.equal(d2.warnings.length, 1);
  assert.match(d2.warnings[0], /Mode differs: before raw-html, after deep-cdp/);

  const rawAfter = afterReport();
  rawAfter.scores.deep = 78; // same mode, deep score on one side only
  const d3 = compareReports(beforeReport(), rawAfter);
  assert.equal(d3.warnings.length, 1);
  assert.match(d3.warnings[0], /Deep browser score present in after only/);
  assert.equal(typeof d3.deltas.deep, "undefined");

  const bothDeepB = beforeReport(); bothDeepB.mode = "deep-cdp"; bothDeepB.scores.deep = 60;
  const bothDeepA = afterReport(); bothDeepA.mode = "deep-cdp"; bothDeepA.scores.deep = 78;
  const d4 = compareReports(bothDeepB, bothDeepA);
  assert.equal(d4.deltas.deep, 18);
  assert.equal(d4.warnings.length, 0);
});

test("renderers: free vs white-label, improved vs regressed, no undefined/NaN", () => {
  const diff = compareReports(beforeReport(), afterReport());
  const freeHtml = renderDiffHtml(diff, {});
  assert.match(freeHtml, /<title>Before \/ after proof - client\.example<\/title>/);
  assert.match(freeHtml, /Prepared with PageBench/);
  assert.match(freeHtml, /\+32 pts/);
  assert.match(freeHtml, /Wins delivered/);
  assert.match(freeHtml, /New regressions/);
  assert.match(freeHtml, /Vendor &amp; bloat delta/);
  assert.match(freeHtml, /GEO &amp; meta changes/);
  assert.match(freeHtml, /Still open/);
  assert.match(freeHtml, /GPTBot/);
  assert.match(freeHtml, /FAQPage/);
  assert.ok(!/undefined|NaN/.test(freeHtml), "no undefined/NaN in free HTML");
  const freeMd = renderDiffMarkdown(diff, {});
  assert.match(freeMd, /^# Before \/ after proof - client\.example/m);
  assert.match(freeMd, /## Wins delivered \(resolved: 6\)/);
  assert.match(freeMd, /## New regressions \(added: 0, escalated: 0\)/);
  assert.match(freeMd, /Prepared with PageBench/);
  assert.ok(!/undefined|NaN/.test(freeMd), "no undefined/NaN in free Markdown");

  const proHtml = renderDiffHtml(diff, { whiteLabel: true, brand: "Northstar CRO", brandColor: "#1d4ed8" });
  assert.match(proHtml, /Northstar CRO/);
  assert.match(proHtml, /#1d4ed8/);
  assert.ok(!/PageBench/.test(proHtml), "white-label diff HTML must never mention PageBench");
  const proMd = renderDiffMarkdown(diff, { whiteLabel: true, brand: "Northstar CRO" });
  assert.match(proMd, /Northstar CRO/);
  assert.ok(!/PageBench/.test(proMd), "white-label diff Markdown must never mention PageBench");

  const regressed = compareReports(afterReport(), beforeReport());
  const regHtml = renderDiffHtml(regressed, {});
  assert.match(regHtml, /-32 pts/);
  assert.match(regHtml, /regressed/);
  assert.match(regHtml, /No findings were resolved between these two scans\./);
  assert.match(regHtml, /AI search\/answer crawlers blocked from the homepage/);
  assert.match(regHtml, /No JSON-LD structured data found/);
  assert.ok(!/undefined|NaN/.test(regHtml), "no undefined/NaN in regressed HTML");
  const regMd = renderDiffMarkdown(regressed, {});
  // Reversing the fix escalates the two persisting findings (medium -> high, low -> medium).
  assert.match(regMd, /## New regressions \(added: 6, escalated: 2\)/);
  assert.ok(!/undefined|NaN/.test(regMd), "no undefined/NaN in regressed Markdown");

  const warned = compareReports(beforeReport(), Object.assign(afterReport(), { mode: "deep-cdp", scores: { ...afterReport().scores, deep: 80 } }));
  assert.match(renderDiffHtml(warned, {}), /Mode differs/);
  assert.match(renderDiffMarkdown(warned, {}), /> Note: Mode differs/);
});

// ---------------------------------------------------------------------------
// CLI integration
// ---------------------------------------------------------------------------

function writeFixture(dir, before, after) {
  const b = path.join(dir, "before.json");
  const a = path.join(dir, "after.json");
  fs.writeFileSync(b, JSON.stringify(before, null, 2), "utf8");
  fs.writeFileSync(a, JSON.stringify(after, null, 2), "utf8");
  return { b, a };
}

test("cli diff: default run writes html/md/json and prints a human summary; no thresholds -> exit 0", async () => {
  const dir = tmpDir("cli-ok");
  const { b, a } = writeFixture(dir, beforeReport(), afterReport());
  const outDir = path.join(dir, "out");
  const r = await runCli(["diff", b, a, `--out=${outDir}`], { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PageBench diff - client\.example: 54\/100 \(D\) -> 86\/100 \(A\) \(\+32 pts, improved\)/);
  assert.match(r.stdout, /GEO \+42 · Scripts \+25 · Meta \+26/);
  assert.match(r.stdout, /Findings: 6 resolved · 0 new · 2 persisting/);
  assert.match(r.stdout, /Vendors: removed Klaviyo, Rebuy · added none/);
  for (const f of ["diff-report.html", "diff-report.md", "diff-report.json"]) {
    assert.ok(fs.existsSync(path.join(outDir, f)), `${f} should exist`);
  }
  const json = JSON.parse(fs.readFileSync(path.join(outDir, "diff-report.json"), "utf8"));
  assert.equal(json.kind, "pagebench-diff");
  assert.equal(json.findings.summary.resolved, 6);
  assert.equal(json.gate.passed, true);
  assert.equal(json.gate.gated, false);
});

test("cli diff --ci: gates on drop and new findings; --json emits pure JSON; no files without --out", async () => {
  const dir = tmpDir("cli-ci");
  const improved = writeFixture(dir, beforeReport(), afterReport());
  const cwd = tmpDir("cwd-ci");

  const pass = await runCli(["diff", improved.b, improved.a, "--ci", "--fail-on-drop", "5", "--fail-on-new-high", "--fail-on-new-medium", "--json"], { cwd });
  assert.equal(pass.status, 0, pass.stderr);
  const parsed = JSON.parse(pass.stdout);
  assert.equal(parsed.gate.gated, true);
  assert.equal(parsed.gate.passed, true);
  assert.deepEqual(parsed.gate.thresholds, ["--fail-on-drop 5", "--fail-on-new-high", "--fail-on-new-medium"]);
  assert.ok(!fs.existsSync(path.join(cwd, "pagebench-diff")), "--ci without --out must not write files");

  // Text CI mode on a passing run.
  const passText = await runCli(["diff", improved.b, improved.a, "--ci", "--fail-on-drop=5"], { cwd });
  assert.equal(passText.status, 0, passText.stderr);
  assert.match(passText.stdout, /PageBench diff CI \| https:\/\/client\.example\/ \| 54\/100 \(D\) -> 86\/100 \(A\) \| \+32 pts \| Resolved: 6 \| New: 0 \| Persisting: 2/);
  assert.match(passText.stdout, /GATE PASSED \(--fail-on-drop 5\)/);

  // Regression fixture: 86/A -> 54/D (drop 32, 6 new findings incl. 2 high).
  const regDir = tmpDir("cli-reg");
  const reg = writeFixture(regDir, afterReport(), beforeReport());
  const fail = await runCli(["diff", reg.b, reg.a, "--ci", "--fail-on-drop", "5"], { cwd });
  assert.equal(fail.status, 1, fail.stderr);
  assert.match(fail.stdout, /86\/100 \(A\) -> 54\/100 \(D\) \| -32 pts/);
  assert.match(fail.stdout, /GATE FAILED: overall score dropped 32 points \(86 -> 54 vs --fail-on-drop 5\)/);

  const relaxed = await runCli(["diff", reg.b, reg.a, "--ci", "--fail-on-drop", "40"], { cwd });
  assert.equal(relaxed.status, 0, relaxed.stderr);
  assert.match(relaxed.stdout, /GATE PASSED \(--fail-on-drop 40\)/);

  const dropZero = await runCli(["diff", reg.b, reg.a, "--ci", "--fail-on-drop=0"], { cwd });
  assert.equal(dropZero.status, 1);
  assert.match(dropZero.stdout, /--fail-on-drop 0/);

  const same = await runCli(["diff", improved.b, improved.b, "--ci", "--fail-on-drop=0", "--json"], { cwd });
  assert.equal(same.status, 0, same.stderr);
  assert.equal(JSON.parse(same.stdout).gate.passed, true);

  // 2 newly added high findings + 1 escalated medium -> high.
  const newHigh = await runCli(["diff", reg.b, reg.a, "--ci", "--fail-on-new-high"], { cwd });
  assert.equal(newHigh.status, 1, newHigh.stderr);
  assert.match(newHigh.stdout, /GATE FAILED: 3 new high-severity findings \(--fail-on-new-high\)/);

  const newMed = await runCli(["diff", reg.b, reg.a, "--ci", "--fail-on-new-medium", "--json"], { cwd });
  assert.equal(newMed.status, 1, newMed.stderr);
  const medJson = JSON.parse(newMed.stdout);
  assert.equal(medJson.gate.passed, false);
  assert.match(medJson.gate.reasons.join(" "), /new high\/medium findings? \(--fail-on-new-medium\)/);

  // Non-CI with thresholds: exit 1 and a stderr line; still writes to --out.
  const outDir = path.join(regDir, "out");
  const failHuman = await runCli(["diff", reg.b, reg.a, "--fail-on-drop", "5", `--out=${outDir}`], { cwd });
  assert.equal(failHuman.status, 1);
  assert.match(failHuman.stderr, /diff gate failed: overall score dropped 32 points/);
  assert.ok(fs.existsSync(path.join(outDir, "diff-report.html")));
});

test("cli diff: URL/mode mismatch warns and continues; white-label gated by Pro license", async () => {
  const dir = tmpDir("cli-warn");
  const staged = afterReport();
  staged.url = "https://staging.client.example/";
  staged.finalUrl = "https://staging.client.example/";
  staged.mode = "deep-cdp";
  staged.scores.deep = 80;
  const { b, a } = writeFixture(dir, beforeReport(), staged);
  const r = await runCli(["diff", b, a, "--ci", "--json"], { cwd: tmpDir("cwd-warn") });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.warnings.length, 2);
  assert.match(parsed.warnings.join(" "), /URL differs/);
  assert.match(parsed.warnings.join(" "), /Mode differs/);
  const human = await runCli(["diff", b, a, "--out", path.join(dir, "out")], { cwd: tmpDir("cwd-warn2") });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stderr, /note: URL differs/);
  assert.match(human.stderr, /note: Mode differs/);

  // Unlicensed white-label falls back with a warning; --strict-license exits 2.
  const impro = writeFixture(dir, beforeReport(), afterReport());
  const outFree = path.join(dir, "out-free");
  const free = await runCli(["diff", impro.b, impro.a, "--white-label", "--brand=Northstar CRO", `--out=${outFree}`], { cwd: tmpDir("cwd-free") });
  assert.equal(free.status, 0, free.stderr);
  assert.match(free.stderr, /white-label branding is a PageBench Pro feature/);
  const freeHtml = fs.readFileSync(path.join(outFree, "diff-report.html"), "utf8");
  assert.match(freeHtml, /Prepared with PageBench/);
  assert.ok(!/Northstar CRO/.test(freeHtml), "unlicensed brand must not be applied");
  const strict = await runCli(["diff", impro.b, impro.a, "--white-label", "--brand=Northstar CRO", "--strict-license"], { cwd: tmpDir("cwd-strict") });
  assert.equal(strict.status, 2);
  assert.match(strict.stderr, /Pro license required for --white-label/);

  // Agency license unlocks white-label; PageBench must not appear in the output.
  const licDir = tmpDir("cli-pro");
  const outPro = path.join(licDir, "out");
  const pro = await runCli(["diff", impro.b, impro.a, "--white-label", "--brand=Northstar CRO", "--brand-color=#1d4ed8", `--out=${outPro}`], { env: proEnv("agency", licDir), cwd: tmpDir("cwd-pro") });
  assert.equal(pro.status, 0, pro.stderr);
  const proHtml = fs.readFileSync(path.join(outPro, "diff-report.html"), "utf8");
  const proMd = fs.readFileSync(path.join(outPro, "diff-report.md"), "utf8");
  assert.match(proHtml, /Northstar CRO/);
  assert.match(proHtml, /#1d4ed8/);
  assert.ok(!/PageBench/.test(proHtml), "white-label CLI HTML must not mention PageBench");
  assert.ok(!/PageBench/.test(proMd), "white-label CLI Markdown must not mention PageBench");
});

test("cli diff: usage and input errors exit 2 (missing args, missing/bad files, batch JSON, bad flags)", async () => {
  const dir = tmpDir("cli-err");
  const { b, a } = writeFixture(dir, beforeReport(), afterReport());
  const cwd = tmpDir("cwd-err");

  const noArgs = await runCli(["diff"], { cwd });
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /Usage: pagebench diff <before\.json> <after\.json>/);
  const oneArg = await runCli(["diff", b], { cwd });
  assert.equal(oneArg.status, 2);
  const extraArg = await runCli(["diff", b, a, "extra"], { cwd });
  assert.equal(extraArg.status, 2);
  assert.match(extraArg.stderr, /unexpected argument "extra"/);

  const missing = await runCli(["diff", path.join(dir, "nope.json"), a], { cwd });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /could not read before file/);
  const missingAfter = await runCli(["diff", b, path.join(dir, "nope.json")], { cwd });
  assert.equal(missingAfter.status, 2);
  assert.match(missingAfter.stderr, /could not read after file/);

  const badJson = path.join(dir, "bad.json");
  fs.writeFileSync(badJson, "{not json", "utf8");
  const bad = await runCli(["diff", b, badJson], { cwd });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /is not valid JSON/);

  const batchFile = path.join(dir, "batch.json");
  fs.writeFileSync(batchFile, JSON.stringify({ kind: "pagebench-batch", pages: [] }), "utf8");
  const batchRes = await runCli(["diff", b, batchFile], { cwd });
  assert.equal(batchRes.status, 2);
  assert.match(batchRes.stderr, /batch report; pass individual page report\.json files/);

  const arrFile = path.join(dir, "compare.json");
  fs.writeFileSync(arrFile, JSON.stringify([beforeReport(), afterReport()]), "utf8");
  const arrRes = await runCli(["diff", arrFile, a], { cwd });
  assert.equal(arrRes.status, 2);
  assert.match(arrRes.stderr, /not a single-page report object/);

  const badDrop = await runCli(["diff", b, a, "--fail-on-drop", "abc"], { cwd });
  assert.equal(badDrop.status, 2);
  assert.match(badDrop.stderr, /--fail-on-drop must be a number between 0 and 100/);
  const negDrop = await runCli(["diff", b, a, "--fail-on-drop=-3"], { cwd });
  assert.equal(negDrop.status, 2);
  const noVal = await runCli(["diff", b, a, "--fail-on-drop"], { cwd });
  assert.equal(noVal.status, 2);
  assert.match(noVal.stderr, /--fail-on-drop requires a value/);

  // --json without --ci still prints pure JSON and writes to --out.
  const outDir = path.join(dir, "out-json");
  const j = await runCli(["diff", b, a, "--json", `--out=${outDir}`], { cwd });
  assert.equal(j.status, 0, j.stderr);
  assert.equal(JSON.parse(j.stdout).kind, "pagebench-diff");
  assert.ok(fs.existsSync(path.join(outDir, "diff-report.json")));

  const help = await runCli(["--help"], { cwd });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /pagebench diff <before\.json> <after\.json>/);
  assert.match(help.stdout, /--fail-on-drop=<N>/);
  assert.match(help.stdout, /--fail-on-new-high/);
});
