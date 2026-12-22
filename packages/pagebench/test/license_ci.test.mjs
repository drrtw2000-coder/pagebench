import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  generateKeyPair, signLicense, verifyOfflineKey, maskKey, resolveLicense, activateLicense,
  validateOnlineKey, readCache, clearCache, ENTITLEMENTS,
} from "../lib/license.mjs";
import {
  collectFindings, severityCounts, evaluateGate, formatCiSummary, parseMinScore, exportPatchBundle,
} from "../lib/ci.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "..", "bin", "pagebench.mjs");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pb-lic-ci-"));
const PUB_ENV = (pem) => pem.replace(/\n/g, "\\n");

function tmpDir(name) {
  const d = path.join(TMP_ROOT, name + "-" + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function futureIso(ms = 30 * 86400 * 1000) { return new Date(Date.now() + ms).toISOString(); }

const GOOD_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Acme Widgets - durable tools for field teams</title>
<meta name="description" content="Acme Widgets designs and ships durable widgets for field teams, with clear pricing and a two-year warranty on every order.">
<link rel="canonical" href="https://acme.example/">
<meta property="og:title" content="Acme Widgets"><meta property="og:image" content="https://acme.example/og.png">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme Widgets","url":"https://acme.example/"}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Acme Widgets","url":"https://acme.example/"}</script>
</head><body><main><h1>Acme Widgets</h1><p>Acme Widgets builds durable widgets for field teams that need dependable tools in rough conditions, with honest pricing and a two-year warranty on every unit.</p>
<img src="/a.png" width="640" height="480" alt="A durable Acme widget on a workbench"></main></body></html>`;

const BAD_HTML = `<!doctype html><html><head><title>x</title></head><body>
<h2>No heading or viewport here</h2>
<script src="https://cdn1.example.com/a.js"></script><script src="https://cdn2.example.com/b.js"></script>
<script src="https://cdn3.example.com/c.js"></script><script src="https://cdn4.example.com/d.js"></script>
<script src="https://cdn5.example.com/e.js"></script><img src="/x.png"><p>hi</p></body></html>`;

const ROBOTS = "User-agent: *\nAllow: /\n";
const LLMS = "# Acme Widgets\n\n> Durable widgets for field teams.\n\n## Pages\n\n- [Home](/)\n";

let server;
let baseUrl;

test.before(async () => {
  server = http.createServer((req, res) => {
    const p = (req.url || "/").split("?")[0];
    if (p === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); res.end(ROBOTS); return; }
    if (p === "/llms.txt") { res.writeHead(200, { "content-type": "text/plain" }); res.end(LLMS); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(p === "/bad" ? BAD_HTML : GOOD_HTML);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server && server.close();
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------------------
// License: offline signed keys
// ---------------------------------------------------------------------------

test("license: offline key signs and verifies; lifetime and expiring keys", () => {
  const kp = generateKeyPair();
  const key = signLicense({ tier: "founder", sub: "buyer@example.com", exp: 0 }, kp.privateKeyPem);
  assert.match(key, /^PB1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const v = verifyOfflineKey(key, { publicKeyPem: kp.publicKeyPem });
  assert.equal(v.ok, true);
  assert.equal(v.tier, "founder");
  assert.equal(v.sub, "buyer@example.com");
  assert.equal(v.exp, 0);

  const nowSec = Math.floor(Date.now() / 1000);
  const expiring = signLicense({ tier: "agency", sub: "a", exp: nowSec + 3600 }, kp.privateKeyPem);
  assert.equal(verifyOfflineKey(expiring, { publicKeyPem: kp.publicKeyPem }).tier, "agency");
  const expired = signLicense({ tier: "founder", sub: "b", exp: nowSec - 60 }, kp.privateKeyPem);
  const ev = verifyOfflineKey(expired, { publicKeyPem: kp.publicKeyPem });
  assert.equal(ev.ok, false);
  assert.equal(ev.reason, "expired");
  assert.throws(() => signLicense({ tier: "platinum" }, kp.privateKeyPem), /tier must be/);
});

test("license: tampered payload, wrong key and missing public key are rejected", () => {
  const kp = generateKeyPair();
  const other = generateKeyPair();
  const key = signLicense({ tier: "agency", sub: "x" }, kp.privateKeyPem);
  const [prefix, payload, sig] = key.split(".");
  const forgedPayload = Buffer.from(JSON.stringify({ v: 1, tier: "agency", sub: "attacker", iat: 1, exp: 0 })).toString("base64url");
  assert.equal(verifyOfflineKey(`${prefix}.${forgedPayload}.${sig}`, { publicKeyPem: kp.publicKeyPem }).reason, "bad-signature");
  assert.equal(verifyOfflineKey(key, { publicKeyPem: other.publicKeyPem }).reason, "bad-signature");
  assert.equal(verifyOfflineKey(key, { publicKeyPem: "" }).reason, "no-public-key");
  assert.equal(verifyOfflineKey("not-a-key", { publicKeyPem: kp.publicKeyPem }).reason, "bad-format");
  assert.equal(verifyOfflineKey("PB1.!!!.???", { publicKeyPem: kp.publicKeyPem }).ok, false);
  assert.ok(maskKey(key).startsWith("PB1."));
  assert.ok(!maskKey(key).includes(sig));
});

test("license: resolveLicense reads env key, rejects bad key, falls back to free", async () => {
  const kp = generateKeyPair();
  const cachePath = path.join(tmpDir("cache"), "license.json");
  const env = {
    PAGEBENCH_LICENSE: signLicense({ tier: "agency", sub: "agency@example.com" }, kp.privateKeyPem),
    PAGEBENCH_LICENSE_PUBLIC_KEY: PUB_ENV(kp.publicKeyPem),
    PAGEBENCH_LICENSE_CACHE: cachePath,
  };
  const lic = await resolveLicense({ env });
  assert.equal(lic.tier, "agency");
  assert.equal(lic.pro, true);
  assert.equal(lic.entitlements.whiteLabel, true);
  assert.equal(lic.entitlements.compareMax, ENTITLEMENTS.agency.compareMax);
  assert.equal(lic.entitlements.exportPatches, true);
  assert.equal(lic.expiresAt, null);

  const bad = await resolveLicense({ env: { ...env, PAGEBENCH_LICENSE: "PB1.abc.def" } });
  assert.equal(bad.tier, "free");
  assert.equal(bad.pro, false);
  assert.equal(bad.entitlements.compareMax, 2);
  assert.ok(bad.warnings.length >= 1);

  const flag = await resolveLicense({ flagKey: signLicense({ tier: "founder" }, kp.privateKeyPem), env: { ...env, PAGEBENCH_LICENSE: "" } });
  assert.equal(flag.tier, "founder");
  assert.equal(flag.entitlements.compareMax, 5);
});

test("license: activate caches a signed key; clear removes it", async () => {
  const kp = generateKeyPair();
  const cachePath = path.join(tmpDir("cache"), "license.json");
  const env = { PAGEBENCH_LICENSE_PUBLIC_KEY: PUB_ENV(kp.publicKeyPem), PAGEBENCH_LICENSE_CACHE: cachePath };
  const key = signLicense({ tier: "founder", sub: "cached@example.com" }, kp.privateKeyPem);
  const act = await activateLicense(key, { env });
  assert.equal(act.ok, true);
  assert.equal(act.tier, "founder");
  assert.equal(readCache(cachePath).tier, "founder");

  // No env key: resolved from the cache by re-verifying the signed key.
  const fromCache = await resolveLicense({ env });
  assert.equal(fromCache.tier, "founder");
  assert.equal(fromCache.source, "cache-offline");
  assert.equal(fromCache.keyMasked, maskKey(key));
  assert.equal(clearCache(cachePath), true);
  const after = await resolveLicense({ env });
  assert.equal(after.tier, "free");
});

// ---------------------------------------------------------------------------
// License: online merchant-of-record keys + grace cache
// ---------------------------------------------------------------------------

test("license: online validation posts the key and respects valid/expired/rejected answers", async () => {
  const env = { PAGEBENCH_LICENSE_VALIDATE_URL: "https://validate.example/license", PAGEBENCH_POLAR_ORG_ID: "org_123" };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ valid: true, tier: "agency", expiresAt: futureIso() }) };
  };
  const r = await validateOnlineKey("key_abc", { env, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.tier, "agency");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.key, "key_abc");
  assert.equal(calls[0].body.organization_id, "org_123");

  const rejected = await validateOnlineKey("key_bad", { env, fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ valid: false, status: "revoked" }) }) });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "rejected");

  const expired = await validateOnlineKey("key_old", { env, fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ valid: true, expiresAt: new Date(Date.now() - 1000).toISOString() }) }) });
  assert.equal(expired.reason, "expired");

  const unconfigured = await validateOnlineKey("key_abc", { env: { PAGEBENCH_LICENSE_VALIDATE_URL: "" }, fetchImpl });
  assert.equal(unconfigured.reason, "online-unconfigured");
});

test("license: default endpoint + Polar customer-portal validate contract (status granted, benefit/prefix tier inference)", async () => {
  const org = "fd9ab5e4-a20b-447d-b57a-ce93c5f1de87";
  const calls = [];
  const polarFetch = (payload, status = 200) => async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
  };
  const base = { organization_id: org, status: "granted", created_at: "2026-12-21T00:00:00Z", expires_at: null, member_id: null, member: null, activation: null };
  const AGENCY_BENEFIT = "71c7e0d4-713d-47f4-b2df-83b2b8e9b460";
  const FOUNDER_BENEFIT = "861db61f-f64c-4f18-8ca5-ac85b104a398";

  // With no env at all, the CLI uses the embedded public Polar endpoint + org (no auth header).
  const agency = await validateOnlineKey("PBA-AAAA-BBBB-CCCC", { env: {}, fetchImpl: polarFetch({ ...base, key: "PBA-AAAA-BBBB-CCCC", display_key: "****-CCCC", benefit_id: AGENCY_BENEFIT }) });
  assert.equal(agency.ok, true);
  assert.equal(agency.tier, "agency");
  assert.equal(calls[0].url, "https://api.polar.sh/v1/customer-portal/license-keys/validate");
  assert.equal(calls[0].body.key, "PBA-AAAA-BBBB-CCCC");
  assert.equal(calls[0].body.organization_id, org);
  assert.equal(calls[0].init.headers.authorization, undefined);

  // Tier inference order: explicit tier > benefit_id > raw key prefix (never display_key) > founder + warning.
  const explicit = await validateOnlineKey("PBF-1111-2222-3333", { env: {}, fetchImpl: polarFetch({ ...base, key: "PBF-1111-2222-3333", tier: "agency" }) });
  assert.equal(explicit.tier, "agency");
  const byBenefit = await validateOnlineKey("KEY-0000000000", { env: {}, fetchImpl: polarFetch({ ...base, key: "KEY-0000000000", benefit_id: FOUNDER_BENEFIT }) });
  assert.equal(byBenefit.tier, "founder");
  const byPrefix = await validateOnlineKey("PBA-1234-5678-9012", { env: {}, fetchImpl: polarFetch({ ...base, key: "PBA-1234-5678-9012", display_key: "****-9012" }) });
  assert.equal(byPrefix.tier, "agency");
  const founderByPrefix = await validateOnlineKey("PBF-1234-5678-9012", { env: {}, fetchImpl: polarFetch({ ...base, key: "PBF-1234-5678-9012", display_key: "****-9012" }) });
  assert.equal(founderByPrefix.tier, "founder");
  const unknown = await validateOnlineKey("KEY-0000000000", { env: {}, fetchImpl: polarFetch({ ...base, key: "KEY-0000000000" }) });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.tier, "founder");
  assert.match(unknown.warnings.join(" "), /Unknown license key prefix/);

  // Rejections: revoked/disabled status, 404 unknown key (Polar's real answer), expired expires_at, org mismatch.
  assert.equal((await validateOnlineKey("PBF-1", { env: {}, fetchImpl: polarFetch({ ...base, status: "revoked", key: "PBF-1" }) })).reason, "rejected");
  assert.equal((await validateOnlineKey("PBF-1", { env: {}, fetchImpl: polarFetch({ ...base, status: "disabled", key: "PBF-1" }) })).reason, "rejected");
  const missing = await validateOnlineKey("PBF-nope", { env: {}, fetchImpl: polarFetch({ error: "ResourceNotFound", detail: "Not found" }, 404) });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "rejected");
  const expired = await validateOnlineKey("PBF-1", { env: {}, fetchImpl: polarFetch({ ...base, key: "PBF-1", expires_at: new Date(Date.now() - 5000).toISOString() }) });
  assert.equal(expired.reason, "expired");
  const wrongOrg = await validateOnlineKey("PBF-1", { env: {}, fetchImpl: polarFetch({ ...base, organization_id: "00000000-0000-0000-0000-000000000000", key: "PBF-1" }) });
  assert.equal(wrongOrg.reason, "rejected");
});

test("license: online key caches with 7-day grace, then falls back to free when offline", async () => {
  const cachePath = path.join(tmpDir("online-cache"), "license.json");
  const now = Date.now();
  const env = {
    PAGEBENCH_LICENSE_VALIDATE_URL: "https://validate.example/license",
    PAGEBENCH_LICENSE_CACHE: cachePath,
  };
  const okFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ valid: true, tier: "founder", expiresAt: futureIso(60 * 86400 * 1000) }) });
  const act = await activateLicense("key_live_1234567890", { env, fetchImpl: okFetch, now });
  assert.equal(act.ok, true);
  assert.equal(act.tier, "founder");
  const cache = readCache(cachePath);
  assert.equal(cache.source, "online");
  assert.ok(Date.parse(cache.graceUntil) > now + 6 * 86400 * 1000);

  // Within grace: no network needed, even if the endpoint is unreachable.
  const offlineFetch = async () => { throw new Error("offline"); };
  const inGrace = await resolveLicense({ env: { ...env }, fetchImpl: offlineFetch, now: now + 2 * 86400 * 1000 });
  assert.equal(inGrace.tier, "founder");
  assert.equal(inGrace.source, "cache-online");

  // After grace: tries online; endpoint down -> free with a warning.
  const afterGrace = await resolveLicense({ env: { ...env }, fetchImpl: offlineFetch, now: now + 9 * 86400 * 1000 });
  assert.equal(afterGrace.tier, "free");
  assert.ok(afterGrace.warnings.some((w) => /no longer valid|reach/i.test(w)));

  // After grace but endpoint answers valid -> refreshed.
  const refreshed = await resolveLicense({ env: { ...env }, fetchImpl: okFetch, now: now + 9 * 86400 * 1000 });
  assert.equal(refreshed.tier, "founder");
  assert.equal(refreshed.source, "cache-online");
});

// ---------------------------------------------------------------------------
// CI gate unit tests
// ---------------------------------------------------------------------------

const SYNTH_REPORT = {
  url: "https://acme.example/", finalUrl: "https://acme.example/",
  scores: { overall: 76, geo: 83, scripts: 80, meta: 66 },
  geo: { findings: [{ severity: "high", msg: "A" }, { severity: "medium", msg: "B" }] },
  meta: { detail: { findings: [{ severity: "medium", msg: "B" }, { severity: "low", msg: "C" }] } },
  scripts: { vendors: [{ vendor: "Shopify" }], findings: [{ severity: "high", msg: "D" }] },
  deep: { findings: [{ severity: "info", msg: "E" }] },
};

test("ci: collectFindings dedupes across sections and counts severities", () => {
  const f = collectFindings(SYNTH_REPORT);
  assert.equal(f.length, 5); // A, B (deduped), C, D, E
  assert.deepEqual(severityCounts(f), { high: 2, medium: 1, low: 1, info: 1 });
});

test("ci: evaluateGate passes with no thresholds and fails each threshold correctly", () => {
  assert.equal(evaluateGate(SYNTH_REPORT).passed, true);
  assert.equal(evaluateGate(SYNTH_REPORT).gated, false);
  assert.equal(evaluateGate(SYNTH_REPORT, { minScore: 70 }).passed, true);
  const s = evaluateGate(SYNTH_REPORT, { minScore: 80 });
  assert.equal(s.passed, false);
  assert.match(s.reasons[0], /score 76 < --min-score 80/);
  assert.equal(s.grade, "B");
  assert.equal(evaluateGate(SYNTH_REPORT, { failOnHigh: true }).passed, false);
  assert.equal(evaluateGate(SYNTH_REPORT, { failOnHigh: true, failOnMedium: true }).reasons.length, 2);
  assert.equal(evaluateGate(SYNTH_REPORT, { failOnMedium: true }).passed, false);
  assert.equal(evaluateGate(SYNTH_REPORT, { failOnLow: true }).passed, false);
  // low threshold passes when there are no low or worse findings
  const clean = { scores: { overall: 95 }, geo: { findings: [{ severity: "info", msg: "ok" }] } };
  assert.equal(evaluateGate(clean, { failOnLow: true, minScore: 90 }).passed, true);
});

test("ci: parseMinScore validates range and formatCiSummary has both lines", () => {
  assert.deepEqual(parseMinScore("80"), { ok: true, value: 80 });
  assert.deepEqual(parseMinScore(""), { ok: true, value: null });
  assert.deepEqual(parseMinScore(undefined), { ok: true, value: null });
  assert.equal(parseMinScore("abc").ok, false);
  assert.equal(parseMinScore("101").ok, false);
  assert.equal(parseMinScore("-1").ok, false);
  const gate = evaluateGate(SYNTH_REPORT, { minScore: 80, failOnHigh: true });
  const txt = formatCiSummary(SYNTH_REPORT, gate);
  assert.match(txt, /^PageBench CI \| https:\/\/acme\.example\/ \| Score: 76\/100 \(B\) \| Findings: H:2 M:1 L:1 \| Vendors: 1/m);
  assert.match(txt, /GATE FAILED: score 76 < --min-score 80; 2 high-severity findings \(--fail-on-high\)/);
});

test("ci: exportPatchBundle writes llms, robots, schema and checklists", () => {
  const dir = tmpDir("patches");
  const withPatches = {
    ...SYNTH_REPORT,
    patches: {
      llmsDraft: "# Acme\n\n> Summary\n",
      robotsRecommendation: "User-agent: *\nAllow: /\n",
      jsonLdDraft: [{ kind: "Organization", note: "n", json: { "@context": "https://schema.org", "@type": "Organization", name: "Acme" } }],
      imageChecklist: [{ src: "/x.png", alt: "", issue: "missing width + height" }],
      imageAltChecklist: [{ src: "/x.png", issue: "missing alt" }],
    },
  };
  const files = exportPatchBundle(withPatches, dir);
  assert.deepEqual(files.sort(), [
    "README.md", "image-alt-text.md", "image-dimensions.md", "llms.txt",
    "robots-recommendation.txt", "schema/01-organization.jsonld",
  ]);
  assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /nothing here has been applied/i);
  assert.match(fs.readFileSync(path.join(dir, "schema", "01-organization.jsonld"), "utf8"), /Organization/);
  assert.match(fs.readFileSync(path.join(dir, "image-dimensions.md"), "utf8"), /\/x\.png/);
  assert.deepEqual(exportPatchBundle(SYNTH_REPORT, tmpDir("patches-empty")), []);
});

// ---------------------------------------------------------------------------
// CLI integration (local fixture HTTP server, raw mode)
// ---------------------------------------------------------------------------

function runCli(args, { env = {}, cwd = TMP_ROOT } = {}) {
  // Async spawn: the fixture HTTP server runs in this process and must stay responsive.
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
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

test("cli ci: exit 0 when gate passes, 1 when it fails, 2 on bad flags", async () => {
  const pass = await runCli([`${baseUrl}/good`, "--no-deep", "--ci", "--min-score", "50"]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /PageBench CI \| http:\/\/127\.0\.0\.1:\d+\/good \| Score: \d+\/100 \([A-F]\) \| Findings: H:\d+ M:\d+ L:\d+ \| Vendors: \d+/);
  assert.match(pass.stdout, /GATE PASSED \(--min-score 50\)/);
  // --ci without --out writes no files
  assert.ok(!fs.existsSync(path.join(TMP_ROOT, "pagebench-out")));

  const fail = await runCli([`${baseUrl}/bad`, "--no-deep", "--ci", "--min-score", "99", "--fail-on-high"]);
  assert.equal(fail.status, 1, fail.stderr);
  assert.match(fail.stdout, /GATE FAILED: .*--min-score 99/);
  assert.match(fail.stdout, /--fail-on-high/);

  const badFlag = await runCli([`${baseUrl}/good`, "--no-deep", "--bogus"]);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown flag --bogus/);

  const badScore = await runCli([`${baseUrl}/good`, "--no-deep", "--ci", "--min-score=abc"]);
  assert.equal(badScore.status, 2);
  assert.match(badScore.stderr, /--min-score must be a number/);
});

test("cli ci: --json + --ci emits pure parseable JSON with gate fields and report", async () => {
  const r = await runCli([`${baseUrl}/bad`, "--no-deep", "--ci", "--json", "--fail-on-high"]);
  assert.equal(r.status, 1, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.passed, false);
  assert.equal(typeof parsed.score, "number");
  assert.ok(parsed.counts.high >= 1);
  assert.ok(parsed.report && parsed.report.scores && typeof parsed.report.scores.overall === "number");
  assert.ok(parsed.thresholds.includes("--fail-on-high"));
});

test("cli: unlicensed white-label warns and falls back; a signed key unlocks white-label and patches", async () => {
  const kp = generateKeyPair();
  const key = signLicense({ tier: "founder", sub: "buyer@example.com" }, kp.privateKeyPem);
  const outFree = tmpDir("out-free");
  const free = await runCli([`${baseUrl}/good`, "--no-deep", `--out=${outFree}`, "--white-label", "--brand=Northstar CRO", "--export-patches"]);
  assert.equal(free.status, 0, free.stderr);
  assert.match(free.stderr, /Pro feature/);
  const freeHtml = fs.readFileSync(path.join(outFree, "report.html"), "utf8");
  assert.match(freeHtml, /Prepared with PageBench/);
  assert.ok(!fs.existsSync(path.join(outFree, "patches")));

  const outPro = tmpDir("out-pro");
  const licEnv = {
    PAGEBENCH_LICENSE: key,
    PAGEBENCH_LICENSE_PUBLIC_KEY: PUB_ENV(kp.publicKeyPem),
    PAGEBENCH_LICENSE_CACHE: path.join(outPro, "cache.json"),
  };
  const pro = await runCli([`${baseUrl}/bad`, "--no-deep", `--out=${outPro}`, "--white-label", "--brand=Northstar CRO", "--export-patches"], { env: licEnv });
  assert.equal(pro.status, 0, pro.stderr);
  const proHtml = fs.readFileSync(path.join(outPro, "report.html"), "utf8");
  assert.match(proHtml, /Northstar CRO/);
  assert.ok(!/Prepared with PageBench/.test(proHtml));
  const patchesDir = path.join(outPro, "patches");
  assert.ok(fs.existsSync(path.join(patchesDir, "llms.txt")), "llms.txt exported");
  assert.ok(fs.existsSync(path.join(patchesDir, "robots-recommendation.txt")));
  assert.ok(fs.readdirSync(path.join(patchesDir, "schema")).some((f) => f.endsWith(".jsonld")));
  assert.ok(fs.existsSync(path.join(patchesDir, "image-dimensions.md")));
  assert.ok(fs.existsSync(path.join(patchesDir, "image-alt-text.md")));

  const strict = await runCli([`${baseUrl}/good`, "--no-deep", `--out=${tmpDir("out-strict")}`, "--white-label", "--strict-license"]);
  assert.equal(strict.status, 2);
  assert.match(strict.stderr, /Pro license required/);
});

test("cli: compare caps free at 2 URLs and Founder at 5; Pro unlocks 3+", async () => {
  const kp = generateKeyPair();
  const key = signLicense({ tier: "founder", sub: "agency@example.com" }, kp.privateKeyPem);
  const freeDir = tmpDir("cmp-free");
  const free = await runCli(["compare", `${baseUrl}/a`, `${baseUrl}/b`, `${baseUrl}/c`, "--no-deep", `--out=${freeDir}`]);
  assert.equal(free.status, 2);
  assert.match(free.stderr, /Free tier compares up to 2/);

  const proDir = tmpDir("cmp-pro");
  const pro = await runCli(["compare", `${baseUrl}/a`, `${baseUrl}/b`, `${baseUrl}/c`, "--no-deep", `--out=${proDir}`], {
    env: { PAGEBENCH_LICENSE: key, PAGEBENCH_LICENSE_PUBLIC_KEY: PUB_ENV(kp.publicKeyPem), PAGEBENCH_LICENSE_CACHE: path.join(proDir, "cache.json") },
  });
  assert.equal(pro.status, 0, pro.stderr);
  const html = fs.readFileSync(path.join(proDir, "compare.html"), "utf8");
  assert.match(html, /3 sites scanned/);
});

test("cli license: sign -> activate -> status -> clear round-trip", async () => {
  const kp = generateKeyPair();
  const dir = tmpDir("lic-cli");
  const keyFile = path.join(dir, "private.pem");
  fs.writeFileSync(keyFile, kp.privateKeyPem, "utf8");
  const cachePath = path.join(dir, "cache.json");

  const signed = await runCli(["license", "sign", "--tier=agency", "--sub=cli@example.com", "--days=365", `--private-key-file=${keyFile}`]);
  assert.equal(signed.status, 0, signed.stderr);
  const key = signed.stdout.trim();
  assert.match(key, /^PB1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.match(signed.stderr, /Signed agency license for cli@example\.com; expires /);

  const env = { PAGEBENCH_LICENSE_PUBLIC_KEY: PUB_ENV(kp.publicKeyPem), PAGEBENCH_LICENSE_CACHE: cachePath };
  const act = await runCli(["license", "activate", key], { env });
  assert.equal(act.status, 0, act.stderr);
  assert.match(act.stdout, /License activated: Agency/);

  const status = await runCli(["license", "status", "--json"], { env });
  assert.equal(status.status, 0, status.stderr);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.tier, "agency");
  assert.equal(parsed.source, "cache-offline");
  assert.equal(parsed.pro, true);
  assert.ok(parsed.expiresAt);
  assert.equal(parsed.keyMasked.startsWith("PB1."), true);

  const cleared = await runCli(["license", "clear"], { env });
  assert.equal(cleared.status, 0);
  assert.match(cleared.stdout, /Cleared cached license/);
  const after = await runCli(["license", "status", "--json"], { env });
  assert.equal(JSON.parse(after.stdout).tier, "free");

  const bad = await runCli(["license", "activate", "PB1.bad.key"], { env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not activated/i);
});

// ---------------------------------------------------------------------------
// MCP stdio server: clean JSON-RPC framing, tools, and patch output
// ---------------------------------------------------------------------------

const MCP = path.resolve(__dirname, "..", "bin", "pagebench-mcp.mjs");

function runMcp(messages, { env = {}, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const baseEnv = { ...process.env };
    for (const k of ["PAGEBENCH_LICENSE", "PAGEBENCH_LICENSE_PUBLIC_KEY", "PAGEBENCH_LICENSE_VALIDATE_URL", "PAGEBENCH_POLAR_ORG_ID", "PAGEBENCH_LICENSE_PRIVATE_KEY", "PAGEBENCH_LICENSE_CACHE"]) delete baseEnv[k];
    baseEnv.PAGEBENCH_LICENSE_CACHE = path.join(TMP_ROOT, "default-empty-cache.json");
    const child = spawn(process.execPath, [MCP], { cwd: TMP_ROOT, env: { ...baseEnv, ...env } });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let lastId = null;
    for (const m of messages) if (m.id != null) lastId = m.id;
    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    };
    child.stdout.on("data", (d) => {
      stdout += d;
      const ids = stdout.split("\n").slice(0, -1).map((l) => { try { return JSON.parse(l).id; } catch { return undefined; } });
      if (ids.includes(lastId)) child.stdin.end();
    });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status, signal) => finish(status, signal));
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(null, "TIMEOUT"); }, timeoutMs);
    for (const m of messages) child.stdin.write(JSON.stringify(m) + "\n");
  });
}

test("mcp: stdio JSON-RPC handshake, tool calls and patch output are clean", async () => {
  const messages = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_vendors", arguments: { category: "reviews" } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "audit_page", arguments: { url: `${baseUrl}/good`, include_patches: true } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "audit_page", arguments: { url: `${baseUrl}/good`, include_patches: false } } },
  ];
  const r = await runMcp(messages);
  assert.equal(r.signal, null, `mcp server timed out or crashed: ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 5, `expected 5 JSON-RPC responses, got ${lines.length}: ${r.stdout.slice(0, 300)}`);
  const byId = new Map();
  for (const line of lines) {
    const msg = JSON.parse(line); // any stray non-JSON stdout line fails here
    assert.equal(msg.jsonrpc, "2.0");
    byId.set(msg.id, msg);
  }
  assert.equal(byId.get(1).result.serverInfo.name, "pagebench");
  assert.deepEqual(byId.get(2).result.tools.map((t) => t.name), ["audit_page", "compare_pages", "list_vendors", "diagnose_intent"]);
  const vendorsText = byId.get(3).result.content[0].text;
  assert.match(vendorsText, /"total": \d+/);
  const withPatches = byId.get(4).result.content[0].text;
  assert.match(withPatches, /"scores"/);
  assert.match(withPatches, /## Copy-ready patches/);
  assert.ok(!/undefined|NaN/.test(withPatches), "MCP tool output must not leak undefined/NaN");
  const noPatches = byId.get(5).result.content[0].text;
  assert.ok(!/Copy-ready patches/.test(noPatches));
  assert.ok(!/undefined|NaN/.test(noPatches));
});
