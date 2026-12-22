#!/usr/bin/env node
/**
 * PageBench CLI — zero-dependency web perf, script-bloat & AI-search (GEO) auditor.
 *
 * Exit codes: 0 = ok / gate passed, 1 = CI gate failed, 2 = operational error (bad flags, scan failure).
 */
import fs from "node:fs";
import path from "node:path";
import { auditUrl } from "../lib/run.mjs";
import { renderReportHtml, renderReportMarkdown } from "../lib/report.mjs";
import { collectFindings, sortFindings, evaluateGate, formatCiSummary, parseMinScore, exportPatchBundle } from "../lib/ci.mjs";
import {
  resolveLicense, activateLicense, clearCache, generateKeyPair, signLicense,
  licenseCachePath,
} from "../lib/license.mjs";
import { BATCH_DEFAULTS, runBatch, loadSitemapUrls, loadUrlsFile } from "../lib/batch.mjs";
import { renderBatchHtml, renderBatchMarkdown } from "../lib/batch-report.mjs";
import { compareReports, validateReport, parseFailOnDrop, formatDiffCiSummary } from "../lib/diff.mjs";
import { renderDiffHtml, renderDiffMarkdown } from "../lib/diff-report.mjs";

const VALUE_FLAGS = new Set([
  "out", "out-dir", "brand", "brand-color", "logo", "license", "min-score",
  "private-key-file", "sub", "tier", "days", "exp",
  "sitemap", "urls", "max-pages", "delay", "fail-on-drop",
  "snapshot", "key", "ruleset",
]);
const BOOL_OR_EQ_FLAGS = new Set([
  "help", "version", "no-deep", "no-shots", "json", "white-label", "ci",
  "fail-on-high", "fail-on-medium", "fail-on-low", "export-patches", "strict-license", "deep",
  "fail-on-new-high", "fail-on-new-medium", "allow-expired",
]);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, ...BOOL_OR_EQ_FLAGS]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const errors = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (!tok.startsWith("--")) { positional.push(tok); continue; }
    const eq = tok.indexOf("=");
    const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    let value;
    if (eq >= 0) value = tok.slice(eq + 1);
    else if (VALUE_FLAGS.has(name)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) { errors.push(`--${name} requires a value`); value = ""; }
      else { value = next; i++; }
    } else value = true;
    if (!KNOWN_FLAGS.has(name)) { errors.push(`Unknown flag --${name}`); continue; }
    flags[name] = value;
  }
  return { flags, positional, errors };
}

const pkg = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  } catch {
    return { name: "pagebench", version: "0.0.0" };
  }
})();

const HELP = `PageBench — web perf, script-bloat & AI-search (GEO) auditor

Usage:
  pagebench --version                          Print the CLI version
  pagebench <url> [options]                    Audit a page (alias: pagebench audit <url>)
  pagebench audit --sitemap <url|file> [opts]  Batch site audit from a sitemap (Free: 3 pages · Founder: 10 · Agency: 20)
  pagebench audit --urls <file> [opts]         Batch site audit from a .txt (one URL per line) or .json list
  pagebench report <report.json> [options]     Re-render a saved audit
  pagebench diff <before.json> <after.json>    Before/after regression report + CI gate (free gate; white-label Pro)
  pagebench compare <url1> <url2> [...]        Competitor matrix (Free: 2 URLs · Founder: 5 · Agency: 20)
  pagebench verify-cert <certificate.json>     Verify an Agent-Readiness Index certificate offline (Ed25519 + snapshot + ruleset)
  pagebench vendors                            List vendor signatures
  pagebench license status|activate|clear|keygen|sign

Agent-Readiness Index certificate verification:
  pagebench verify-cert <certificate.json> [--snapshot=<file>] [--key=<pem|issuer.json>] [--ruleset=<file>]
  Re-hashes the snapshot, checks h_R, recomputes S from dimensions and verifies the Ed25519 signature.
  By default the snapshot, issuer.json and ruleset.json are read from the index directory beside
  certificates/. Use --allow-expired to audit a historical certificate. --json prints machine output.

Audit & report options:
  --out=<dir>, --out-dir=<dir>   Output directory (default: ./pagebench-out/<host>; batch: ./pagebench-batch)
  --no-deep                      Skip local Chrome CDP pass (raw HTML only; fast)
  --no-shots                     Skip screenshots in the deep pass
  --json                         Print JSON to stdout (with --ci: gate result + report)
  --brand=<name>                 White-label report brand (Pro)
  --brand-color=#hex             Accent colour for white-label reports (Pro)
  --logo=<url>                   Logo image URL for white-label reports (Pro)
  --white-label                  Remove the "Prepared with PageBench" footer (Pro)
  --export-patches[=<dir>]       Write the copy-ready patch bundle to <dir> (Pro; default <out>/patches)
  --license=<key>                PageBench Pro license key (or PAGEBENCH_LICENSE env)
  --strict-license               Exit 2 instead of falling back when a Pro feature needs a license

Batch site audit (one consolidated, white-label-ready report for a whole site):
  --sitemap=<url|file>           Sitemap URL or local .xml (follows up to 3 child sitemaps of a sitemap index)
  --urls=<file>                  .txt (one URL per line, # comments ignored) or .json array of URLs
  --max-pages=<N>                Pages to audit (default and ceiling: Free 3 · Founder 10 · Agency 20)
  --delay=<ms>                   Pause between page fetches (default 300, minimum 100; always sequential)
  --deep                         Also run the headless-Chrome pass on every page (batch defaults to raw HTML)
  Sitemap URLs are filtered to the sitemap's host, de-duplicated, stripped of assets and
  robots.txt-disallowed paths, then sampled round-robin across path clusters. Output:
  batch-report.html + batch-report.md + batch-report.json. With --ci, every audited page
  must pass the thresholds below (exit 0 all pass / 1 any page fails or errors / 2 error).

CI gate (free; exit codes: 0 = passed, 1 = gate failed, 2 = error):
  --ci                           Compact CI summary; writes no files unless --out is given
  --min-score=<0-100>            Fail when the overall score is below N
  --fail-on-high                 Fail on any high-severity finding
  --fail-on-medium               Fail on any high or medium finding
  --fail-on-low                  Fail on any high, medium or low finding

Diff (before/after regression report; compare two saved report.json files):
  pagebench diff <before.json> <after.json> [--out=<dir>] [--ci] [--json]
  --fail-on-drop=<N>             Fail when overall score drops: N=0 any drop, N>0 drop of at least N points
  --fail-on-new-high             Fail on any new (or escalated) high-severity finding
  --fail-on-new-medium           Fail on any new (or escalated) high or medium finding
  No thresholds -> informational diff, exit 0. Writes diff-report.html, diff-report.md and
  diff-report.json to --out (default ./pagebench-diff; none in --ci without --out). A URL or
  mode mismatch is reported as a warning, not a failure. With --ci + --json, stdout is JSON only.
  White-label Before/After proof reports use the same Pro branding flags as audit/report.

Pro license:
  Free: 2-URL compare, 3-page batch audit, diff gate and Before/After reports (PageBench footer),
    standard reports, JSON + Markdown exports.
  Founder ($49 one-time): white-label reports (brand/colour/logo, incl. batch and diff),
    compare up to 5 URLs, batch audit up to 10 pages per site, patch bundle export (--export-patches).
  Agency ($79 one-time): everything in Founder, compare up to 20 URLs, batch audit up to 20 pages.
  The CI gate (including diff) is free and always will be.
  Env: PAGEBENCH_LICENSE=<key>, PAGEBENCH_LICENSE_VALIDATE_URL=<MoR validate endpoint>,
       PAGEBENCH_POLAR_ORG_ID=<org id> (optional), PAGEBENCH_LICENSE_CACHE=<file> (optional).

Examples:
  npx pagebench https://example.com --out=./audit
  npx pagebench https://example.com --no-deep --ci --min-score 80 --fail-on-high
  npx pagebench audit --sitemap https://example.com/sitemap.xml --max-pages 20 --brand="Northstar CRO" --white-label
  npx pagebench audit --urls ./urls.txt --ci --min-score 70 --fail-on-high
  npx pagebench diff ./before/report.json ./after/report.json --ci --fail-on-drop 5 --fail-on-new-high
  npx pagebench diff ./before/report.json ./after/report.json --brand="Northstar CRO" --white-label
  npx pagebench report ./audit/report.json --brand="Northstar CRO" --white-label
  npx pagebench license activate PB1.xxxx.yyyy`;

const LICENSE_HELP = `PageBench license commands

  pagebench license status [--json]
      Show the active tier (free | founder | agency), source and expiry.

  pagebench license activate <key>
      Verify a signed offline key or a merchant-of-record key (online) and cache it locally.

  pagebench license clear
      Remove the cached license from ~/.pagebench/license.json.

  pagebench license keygen
      Generate an Ed25519 keypair. Paste the PUBLIC key into packages/pagebench/lib/license.mjs
      (EMBEDDED_PUBLIC_KEY) and keep the PRIVATE key secret and offline. Never commit it.

  pagebench license sign --tier=founder|agency [--sub=<buyer id>] [--days=<n> | --exp=<unix>]
                         [--private-key-file=<pem>]
      Sign a buyer key with the private key (or PAGEBENCH_LICENSE_PRIVATE_KEY env). Prints the key.
      Omit --days/--exp for a lifetime license (one-time purchase).

Key resolution order: --license flag, then PAGEBENCH_LICENSE env, then ~/.pagebench/license.json.`;

function writeOutputs(report, outDir, opts) {
  fs.mkdirSync(outDir, { recursive: true });
  const json = JSON.stringify(report, null, 2);
  fs.writeFileSync(path.join(outDir, "report.json"), json, "utf8");
  fs.writeFileSync(path.join(outDir, "report.md"), renderReportMarkdown(report, opts), "utf8");
  fs.writeFileSync(path.join(outDir, "report.html"), renderReportHtml(report, opts), "utf8");
  return { json: path.join(outDir, "report.json"), md: path.join(outDir, "report.md"), html: path.join(outDir, "report.html") };
}

const slugify = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase(); } catch { return "site"; } };
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function main() {
  const { flags, positional, errors } = parseArgs(process.argv.slice(2));
  const has = (n) => Object.prototype.hasOwnProperty.call(flags, n);
  const str = (n) => (typeof flags[n] === "string" ? flags[n] : "");

  if (has("help") || positional[0] === "help") { console.log(HELP); return 0; }
  if (has("version") || positional[0] === "version" || positional[0] === "-v" || positional[0] === "-V") {
    console.log(`${pkg.name} ${pkg.version}`);
    return 0;
  }
  if (errors.length) {
    for (const e of errors) console.error(`pagebench: ${e}`);
    console.error("Run `pagebench help` for usage.");
    return 2;
  }
  const cmd = positional[0];
  if (!cmd) { console.log(HELP); return 0; }

  const flagKey = str("license");
  let licPromise = null;
  const getLic = () => (licPromise ||= resolveLicense({ flagKey }));

  // White-label / branding options with license gating (fall back to standard branding with a warning).
  const wantsBrand = has("white-label") || str("brand") !== "" || str("brand-color") !== "" || str("logo") !== "";
  const requestedReportOpts = {
    brand: str("brand") || undefined,
    brandColor: str("brand-color") || undefined,
    logoUrl: str("logo") || undefined,
    whiteLabel: has("white-label"),
    pro: has("white-label") || !!str("brand"),
  };
  async function buildReportOpts() {
    if (!wantsBrand) return { ok: true, opts: requestedReportOpts, degraded: false };
    const lic = await getLic();
    for (const w of lic.warnings) console.error(`warning: ${w}`);
    if (lic.entitlements.whiteLabel) return { ok: true, opts: { ...requestedReportOpts, pro: true }, degraded: false };
    if (has("strict-license")) {
      console.error("Pro license required for --white-label / --brand / --brand-color / --logo (--strict-license). Buy a Founder ($49) or Agency ($79) license, then run `pagebench license activate <key>`.");
      return { ok: false };
    }
    console.error("warning: white-label branding is a PageBench Pro feature (Founder $49 / Agency $79). Rendering the standard report with the PageBench footer instead. Already bought? Run `pagebench license activate <key>`.");
    return { ok: true, opts: {}, degraded: true };
  }

  // Patch bundle export directory (Pro), computed once per command.
  async function resolvePatchDir(outDir, ciMode) {
    if (!has("export-patches")) return { ok: true, dir: null };
    const lic = await getLic();
    for (const w of lic.warnings) console.error(`warning: ${w}`);
    if (!lic.entitlements.exportPatches) {
      if (has("strict-license")) {
        console.error("Pro license required for --export-patches (--strict-license). Buy a Founder ($49) or Agency ($79) license, then run `pagebench license activate <key>`.");
        return { ok: false };
      }
      console.error("warning: --export-patches is a PageBench Pro feature (Founder $49 / Agency $79); skipped. The patches are still in report.json / report.html. Run `pagebench license activate <key>` after purchase.");
      return { ok: true, dir: null, degraded: true };
    }
    const val = flags["export-patches"];
    if (typeof val === "string" && val) return { ok: true, dir: path.resolve(val) };
    if (outDir) return { ok: true, dir: path.join(outDir, "patches") };
    if (ciMode) {
      console.error("--export-patches in --ci mode needs a directory: --export-patches=<dir> (or pass --out=<dir>).");
      return { ok: false };
    }
    return { ok: true, dir: path.resolve("pagebench-out", "patches") };
  }

  if (cmd === "vendors") {
    const { VENDORS } = await import("../lib/vendors.mjs");
    const byCat = {};
    for (const v of VENDORS) (byCat[v.category] ||= []).push(v.vendor);
    for (const [cat, list] of Object.entries(byCat)) console.log(`${cat} (${list.length}): ${list.join(", ")}`);
    return 0;
  }

  if (cmd === "license") {
    const sub = positional[1] || "status";
    if (sub === "help") { console.log(LICENSE_HELP); return 0; }
    if (sub === "status") {
      const lic = await resolveLicense({ flagKey });
      for (const w of lic.warnings) console.error(`warning: ${w}`);
      if (has("json")) { console.log(JSON.stringify(lic, null, 2)); return 0; }
      console.log(`Tier:    ${lic.label}${lic.pro ? " (Pro)" : ""}`);
      console.log(`Source:  ${lic.source}${lic.keyMasked ? ` · key ${lic.keyMasked}` : ""}`);
      if (lic.pro) {
        console.log(`Expires: ${lic.expiresAt || "never (one-time license)"}`);
        console.log(`Features: white-label=${lic.entitlements.whiteLabel} · compareMax=${lic.entitlements.compareMax} · batchMax=${lic.entitlements.batchMax} · exportPatches=${lic.entitlements.exportPatches}`);
      } else {
        console.log("Free tier: standard reports with PageBench footer, Before/After diff reports, compare up to 2 URLs, batch audit up to 3 pages, CI gate (incl. diff), JSON + Markdown exports.");
        console.log("Pro (Founder $49 / Agency $79): white-label reports (incl. batch + diff), multi-site compare, batch site audit (10 / 20 pages), patch bundle export.");
      }
      return 0;
    }
    if (sub === "activate") {
      const keyArg = positional[2] || flagKey || "";
      if (!keyArg) { console.error("Usage: pagebench license activate <key>"); return 2; }
      const r = await activateLicense(keyArg);
      if (r.ok) {
        console.log(`License activated: ${r.label}.${r.expiresAt ? ` Expires ${r.expiresAt}.` : " Lifetime license."} Key ${r.keyMasked}.`);
        return 0;
      }
      console.error(`License not activated: ${r.message || r.reason}`);
      return 1;
    }
    if (sub === "clear") {
      const removed = clearCache();
      console.log(removed ? `Cleared cached license (${licenseCachePath()}).` : "No cached license found.");
      return 0;
    }
    if (sub === "keygen") {
      const kp = generateKeyPair();
      console.log("PageBench Ed25519 license keypair generated.\n");
      console.log("PUBLIC KEY — paste into packages/pagebench/lib/license.mjs (EMBEDDED_PUBLIC_KEY),");
      console.log("or set PAGEBENCH_LICENSE_PUBLIC_KEY with the PEM on one line using \\n escapes:\n");
      console.log(kp.publicKeyPem);
      console.log("PRIVATE KEY — keep secret and offline; never commit it. Sign buyer keys with:");
      console.log("  $env:PAGEBENCH_LICENSE_PRIVATE_KEY = \"<private key PEM>\"");
      console.log("  pagebench license sign --tier=founder --sub=buyer@example.com\n");
      console.log(kp.privateKeyPem);
      return 0;
    }
    if (sub === "sign") {
      const tier = (str("tier") || "founder").toLowerCase();
      const subId = str("sub");
      const nowSec = Math.floor(Date.now() / 1000);
      let exp = 0;
      if (str("exp")) {
        exp = Number(str("exp"));
        if (!Number.isFinite(exp) || exp < 0) { console.error("--exp must be a unix timestamp in seconds, or 0 for lifetime"); return 2; }
      } else if (str("days")) {
        const d = Number(str("days"));
        if (!Number.isFinite(d) || d <= 0) { console.error("--days must be a positive number"); return 2; }
        exp = nowSec + Math.round(d * 86400);
      }
      const keyFile = str("private-key-file");
      let privateKey = process.env.PAGEBENCH_LICENSE_PRIVATE_KEY || "";
      if (keyFile) {
        try { privateKey = fs.readFileSync(path.resolve(keyFile), "utf8"); }
        catch (e) { console.error(`Could not read --private-key-file: ${e.message}`); return 2; }
      }
      if (!privateKey) {
        console.error("No signing key. Set PAGEBENCH_LICENSE_PRIVATE_KEY or pass --private-key-file=<pem>. Generate a keypair with: pagebench license keygen");
        return 2;
      }
      try {
        const key = signLicense({ tier, sub: subId, exp }, privateKey);
        console.log(key);
        console.error(`Signed ${tier} license${subId ? ` for ${subId}` : ""}; ${exp ? `expires ${new Date(exp * 1000).toISOString()}` : "lifetime (no expiry)"}.`);
        return 0;
      } catch (e) { console.error(`Signing failed: ${e.message}`); return 2; }
    }
    console.error(`Unknown license subcommand "${sub}". Try: pagebench license status|activate|clear|keygen|sign`);
    return 2;
  }

  if (cmd === "report") {
    const jsonPath = positional[1];
    if (!jsonPath) { console.error("Usage: pagebench report <report.json> [--out=<dir>]"); return 2; }
    let report;
    try { report = JSON.parse(fs.readFileSync(path.resolve(jsonPath), "utf8")); }
    catch (e) { console.error(`Could not read report JSON: ${e.message}`); return 2; }
    const outDir = path.resolve(str("out") || str("out-dir") || path.dirname(jsonPath));
    const rp = await buildReportOpts();
    if (!rp.ok) return 2;
    const pd = await resolvePatchDir(outDir, false);
    if (!pd.ok) return 2;
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "report.html"), renderReportHtml(report, rp.opts), "utf8");
    fs.writeFileSync(path.join(outDir, "report.md"), renderReportMarkdown(report, rp.opts), "utf8");
    console.log(`Wrote ${path.join(outDir, "report.html")} and report.md`);
    if (pd.dir) {
      const files = exportPatchBundle(report, pd.dir, rp.opts);
      console.log(`Patch bundle: ${files.length} file(s) in ${pd.dir}`);
    }
    return 0;
  }

  if (cmd === "verify-cert" || cmd === "verify-certificate") {
    const { verifyIndexCertificate, INDEX_RULESET } = await import("../lib/index.mjs");
    const certArg = positional[1];
    if (!certArg) {
      console.error("Usage: pagebench verify-cert <certificate.json> [--snapshot=<file>] [--key=<pem|issuer.json>] [--ruleset=<file>] [--allow-expired] [--json]");
      return 2;
    }
    const certFile = path.resolve(certArg);
    let cert;
    try { cert = JSON.parse(fs.readFileSync(certFile, "utf8")); }
    catch (e) { console.error(`pagebench verify-cert: could not read certificate JSON: ${e.message}`); return 2; }
    const certDir = path.dirname(certFile);
    const indexDir = path.basename(certDir) === "certificates" ? path.dirname(certDir) : certDir;
    const cidHex = String((cert && cert.payload && cert.payload.snapshot && cert.payload.snapshot.cid) || "").replace(/^sha256:/, "");
    const snapFile = str("snapshot") ? path.resolve(str("snapshot")) : path.join(indexDir, "snapshots", `${cidHex}.json`);
    let snapshot;
    try { snapshot = JSON.parse(fs.readFileSync(snapFile, "utf8")); }
    catch (e) { console.error(`pagebench verify-cert: could not read snapshot ${snapFile}: ${e.message}`); return 2; }
    let keyArg = str("key") || path.join(indexDir, "issuer.json");
    let publicKeyPem = "";
    try {
      const raw = fs.readFileSync(path.resolve(keyArg), "utf8");
      if (/\.json$/i.test(keyArg) || raw.trim().startsWith("{")) {
        const j = JSON.parse(raw);
        publicKeyPem = j.publicKeyPem || (j.publicKey && j.publicKey.pem) || "";
      } else publicKeyPem = raw;
    } catch (e) { console.error(`pagebench verify-cert: could not read public key ${keyArg}: ${e.message}`); return 2; }
    if (!publicKeyPem) { console.error("pagebench verify-cert: no Ed25519 public key found (--key=<pem|issuer.json>)"); return 2; }
    let ruleset = INDEX_RULESET;
    const rulesetArg = str("ruleset") || (fs.existsSync(path.join(indexDir, "ruleset.json")) ? path.join(indexDir, "ruleset.json") : "");
    if (rulesetArg) {
      try { ruleset = JSON.parse(fs.readFileSync(path.resolve(rulesetArg), "utf8")); }
      catch (e) { console.error(`pagebench verify-cert: could not read ruleset ${rulesetArg}: ${e.message}`); return 2; }
    }
    const result = verifyIndexCertificate({ certificate: cert, snapshot, publicKeyPem, ruleset, requireUnexpired: !has("allow-expired") });
    if (has("json")) {
      console.log(JSON.stringify({ ok: result.ok, reasons: result.reasons, expired: result.expired, cid: result.cid, payload: result.payload }, null, 2));
    } else if (result.ok) {
      const p = result.payload;
      console.log(`VALID  ${p.subject.domain}  score ${p.score} (${p.grade})  rank #${p.rank}/${p.rankedCount}  epoch ${p.epoch}  expires ${p.expiresAt}`);
      console.log(`       ruleset ${p.ruleset.id} v${p.ruleset.version}  h_R ${p.ruleset.hash}`);
      console.log(`       snapshot cid matches; score recomputed from dimensions; Ed25519 signature verified`);
    } else {
      console.error(`INVALID  ${result.reasons.join("; ")}`);
    }
    return result.ok ? 0 : 1;
  }

  if (cmd === "diff") {
    const beforePath = positional[1];
    const afterPath = positional[2];
    if (!beforePath || !afterPath) {
      console.error("Usage: pagebench diff <before.json> <after.json> [--out=<dir>] [--ci] [--json] [--fail-on-drop=<N>] [--fail-on-new-high|medium] [--white-label --brand=...]");
      return 2;
    }
    if (positional.length > 3) {
      console.error(`pagebench diff: unexpected argument "${positional[3]}" (usage: pagebench diff <before.json> <after.json>)`);
      return 2;
    }
    const readReport = (label, p) => {
      let raw;
      try { raw = fs.readFileSync(path.resolve(p), "utf8"); }
      catch (e) { return { ok: false, message: `could not read ${label} file ${p}: ${e.code || e.message}` }; }
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (e) { return { ok: false, message: `${label} file ${p} is not valid JSON: ${e.message}` }; }
      const v = validateReport(parsed);
      if (!v.ok) return { ok: false, message: `${label} file ${p}: ${v.message}` };
      return { ok: true, report: parsed };
    };
    const rb = readReport("before", beforePath);
    if (!rb.ok) { console.error(`pagebench diff: ${rb.message}`); return 2; }
    const ra = readReport("after", afterPath);
    if (!ra.ok) { console.error(`pagebench diff: ${ra.message}`); return 2; }
    const fod = parseFailOnDrop(has("fail-on-drop") ? flags["fail-on-drop"] : null);
    if (!fod.ok) { console.error(fod.message); return 2; }
    const gateOpts = { failOnDrop: fod.value, failOnNewHigh: has("fail-on-new-high"), failOnNewMedium: has("fail-on-new-medium") };

    const rp = await buildReportOpts();
    if (!rp.ok) return 2;

    let diff;
    try { diff = compareReports(rb.report, ra.report, { gate: gateOpts }); }
    catch (e) { console.error(`pagebench diff: ${e.message}`); return 2; }

    const ciMode = has("ci");
    const outArg = str("out") || str("out-dir");
    const outDir = outArg ? path.resolve(outArg) : (ciMode ? null : path.resolve("pagebench-diff"));
    let files = null;
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      files = {
        json: path.join(outDir, "diff-report.json"),
        md: path.join(outDir, "diff-report.md"),
        html: path.join(outDir, "diff-report.html"),
      };
      fs.writeFileSync(files.json, JSON.stringify(diff, null, 2), "utf8");
      fs.writeFileSync(files.md, renderDiffMarkdown(diff, rp.opts), "utf8");
      fs.writeFileSync(files.html, renderDiffHtml(diff, rp.opts), "utf8");
    }

    const fmtDelta = (n) => (n == null ? "-" : n > 0 ? `+${n}` : `${n}`);
    const host = (() => { try { return new URL(diff.after.url || diff.before.url || "https://site").hostname.replace(/^www\./, ""); } catch { return "site"; } })();
    if (!has("json")) for (const w of diff.warnings) console.error(`note: ${w}`);
    if (has("json")) {
      console.log(JSON.stringify(diff, null, 2));
    } else if (ciMode) {
      console.log(formatDiffCiSummary(diff));
    } else {
      const dlt = diff.deltas;
      const s = diff.findings.summary;
      console.log(`PageBench diff - ${host}: ${diff.before.scores.overall}/100 (${diff.before.grade}) -> ${diff.after.scores.overall}/100 (${diff.after.grade}) (${fmtDelta(dlt.overall)} pts, ${dlt.direction})`);
      console.log(`  GEO ${fmtDelta(dlt.geo)} · Scripts ${fmtDelta(dlt.scripts)} · Meta ${fmtDelta(dlt.meta)}${typeof dlt.deep === "number" ? ` · Deep ${fmtDelta(dlt.deep)}` : ""}`);
      console.log(`  Findings: ${s.resolved} resolved · ${s.added} new · ${s.persisting} persisting${s.escalated ? ` (${s.escalated} escalated)` : ""}`);
      if (diff.vendors.removed.length || diff.vendors.added.length) {
        console.log(`  Vendors: removed ${diff.vendors.removed.join(", ") || "none"} · added ${diff.vendors.added.join(", ") || "none"}`);
      }
      if (files) console.log(`Report: ${path.relative(process.cwd(), files.html)} · ${path.relative(process.cwd(), files.md)} · ${path.relative(process.cwd(), files.json)}`);
    }
    if (!diff.gate.passed && !ciMode && !has("json")) console.error(`diff gate failed: ${diff.gate.reasons.join("; ")}`);
    return diff.gate.passed ? 0 : 1;
  }

  if (cmd === "compare") {
    const urls = positional.slice(1);
    if (urls.length < 2) { console.error("Usage: pagebench compare <url1> <url2> [...] [--out=<dir>] [--no-deep]"); return 2; }
    const lic = await getLic();
    const max = lic.entitlements.compareMax;
    if (urls.length > max) {
      for (const w of lic.warnings) console.error(`note: ${w}`);
      console.error(`pagebench compare: ${urls.length} URLs requested, but the ${lic.label} tier compares up to ${max}. A Pro license raises the cap (Founder $49: 5 URLs · Agency $79: 20 URLs). Run: pagebench license activate <key>`);
      return 2;
    }
    const outDirArg = str("out") || str("out-dir");
    const results = [];
    for (const u of urls) {
      process.stderr.write(`Scanning ${u} ... `);
      try {
        const r = await auditUrl(u, { deep: !has("no-deep"), shots: !has("no-shots"), outDir: path.resolve(outDirArg || `pagebench-out/${slugify(u)}`), timeoutMs: 20000 });
        results.push(r);
        process.stderr.write(`overall ${r.scores.overall}/100\n`);
      } catch (e) { process.stderr.write(`FAILED: ${e.message}\n`); results.push({ url: u, error: e.message }); }
    }
    const outDir = path.resolve(outDirArg || `pagebench-out/compare-${Date.now()}`);
    fs.mkdirSync(outDir, { recursive: true });
    const rows = results.map((r) => r.error
      ? `<tr><td>${escHtml(r.url)}</td><td colspan="5">error: ${escHtml(r.error)}</td></tr>`
      : `<tr><td>${escHtml(r.finalUrl || r.url)}</td><td class="num">${r.scores.overall}</td><td class="num">${r.scores.geo}</td><td class="num">${r.scores.scripts}</td><td class="num">${r.scores.meta}</td><td>${escHtml((r.scripts.vendors || []).map((v) => v.vendor).join(", ") || "—")}</td></tr>`).join("");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PageBench Competitor Matrix</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:0;background:#f8fafc;color:#111827}.wrap{max-width:980px;margin:0 auto;padding:28px}table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden}th,td{padding:10px 12px;border-bottom:1px solid #e5e7eb;text-align:left}th{background:#0b1220;color:#e2e8f0;font-size:11px;text-transform:uppercase;letter-spacing:.05em}td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}h1{font-size:22px;margin:0 0 4px}p{color:#6b7280;margin:0 0 18px}</style></head><body><div class="wrap"><h1>Competitor Matrix</h1><p>${new Date().toISOString().slice(0, 10)} · ${results.length} sites scanned with PageBench</p>
<table><thead><tr><th>Site</th><th class="num">Overall</th><th class="num">GEO</th><th class="num">Scripts</th><th class="num">Meta</th><th>Vendors detected</th></tr></thead><tbody>${rows}</tbody></table></div></body></html>`;
    fs.writeFileSync(path.join(outDir, "compare.html"), html, "utf8");
    fs.writeFileSync(path.join(outDir, "compare.json"), JSON.stringify(results, null, 2), "utf8");
    console.log(`Comparison: ${path.join(outDir, "compare.html")}`);
    return 0;
  }

  // Batch site audit (Pro): `pagebench audit --sitemap <url|file> | --urls <file>`.
  if (has("sitemap") || has("urls")) {
    if (cmd !== "audit") {
      console.error("Batch mode is invoked as: pagebench audit --sitemap <url|file> | --urls <file> [options]");
      return 2;
    }
    if (has("sitemap") && has("urls")) { console.error("Use either --sitemap or --urls, not both."); return 2; }
    if (positional.length > 1) { console.error("Do not combine a <url> argument with --sitemap / --urls."); return 2; }
    const sitemapArg = str("sitemap");
    const urlsArg = str("urls");
    if (has("sitemap") && !sitemapArg) { console.error("--sitemap requires a sitemap URL or local .xml path."); return 2; }
    if (has("urls") && !urlsArg) { console.error("--urls requires a .txt or .json file path."); return 2; }

    const lic = await getLic();
    const tierCap = lic.entitlements.batchMax || 3;
    let requestedMax = tierCap;
    if (has("max-pages")) {
      const n = Number(str("max-pages"));
      if (!Number.isInteger(n) || n < 1) { console.error(`--max-pages must be a positive integer (got "${str("max-pages")}").`); return 2; }
      requestedMax = n;
    }
    const cap = Math.min(requestedMax, tierCap);
    if (requestedMax > tierCap) {
      if (has("strict-license")) {
        console.error(`--max-pages ${requestedMax} exceeds the ${lic.label} tier batch cap of ${tierCap} (--strict-license). Pro raises it: Founder $49 audits up to 10 pages per batch, Agency $79 up to 20. Run: pagebench license activate <key>`);
        return 2;
      }
      console.error(`note: --max-pages ${requestedMax} exceeds the ${lic.label} tier batch cap of ${tierCap}; auditing ${cap} page(s). Pro raises the cap (Founder $49: 10 pages per batch · Agency $79: 20). Run: pagebench license activate <key>`);
    }
    let delayMs = BATCH_DEFAULTS.delayMs;
    if (has("delay")) {
      const d = Number(str("delay"));
      if (!Number.isFinite(d) || d < 0) { console.error(`--delay must be a non-negative number of milliseconds (got "${str("delay")}").`); return 2; }
      delayMs = Math.max(BATCH_DEFAULTS.minDelayMs, d);
    }

    const ciMode = has("ci");
    const ms = parseMinScore(has("min-score") ? flags["min-score"] : null);
    if (!ms.ok) { console.error(ms.message); return 2; }
    const gateOpts = {
      minScore: ms.value,
      failOnHigh: has("fail-on-high"),
      failOnMedium: has("fail-on-medium"),
      failOnLow: has("fail-on-low"),
    };
    const gateRequested = ciMode || gateOpts.minScore != null || gateOpts.failOnHigh || gateOpts.failOnMedium || gateOpts.failOnLow;

    let rawUrls = [];
    let sameHost = null;
    let sitemapMeta = null;
    let source;
    try {
      if (has("sitemap")) {
        const loaded = await loadSitemapUrls(sitemapArg, { log: (m) => console.error(`note: ${m}`) });
        rawUrls = loaded.rawUrls;
        sameHost = loaded.sameHost;
        sitemapMeta = { kind: loaded.kind, sitemapsVisited: loaded.sitemapsVisited, childLimitReached: loaded.childLimitReached };
        source = { type: "sitemap", value: sitemapArg };
      } else {
        rawUrls = loadUrlsFile(urlsArg);
        source = { type: "urls", value: urlsArg };
      }
      if (!rawUrls.length) { console.error("No URLs found to audit."); return 2; }
    } catch (e) { console.error(`pagebench batch: ${e.message}`); return 2; }

    const rp = await buildReportOpts();
    if (!rp.ok) return 2;

    const outArg = str("out") || str("out-dir");
    const outDir = outArg ? path.resolve(outArg) : (ciMode ? null : path.resolve("pagebench-batch"));
    const deep = has("deep") && !has("no-deep");
    process.stderr.write(`Batch audit: ${rawUrls.length} URL(s) discovered · cap ${cap} (${lic.label} tier) · ${deep ? "raw + deep CDP" : "raw HTML"} · sequential, ${delayMs}ms delay\n`);

    const { summary, gates } = await runBatch({
      rawUrls, sameHost, cap, delayMs, deep, shots: !has("no-shots"), source, sitemapMeta,
      license: { tier: lic.tier, label: lic.label }, gateRequested, gateOpts,
      onProgress: ({ index, total, url }) => process.stderr.write(`Scanning ${index + 1}/${total} ${url} ... `),
      onResult: (entry) => {
        if (entry.error) process.stderr.write("FAILED\n");
        else process.stderr.write(`overall ${entry.score}/100 (${entry.grade})\n`);
      },
      log: (m) => console.error(`note: ${m}`),
    });

    if (summary.totals.overCap > 0) {
      const upgrade = !lic.pro && cap === tierCap ? " Upgrade to Pro (Founder $49: 10 pages per batch · Agency $79: 20) to audit more: pagebench license activate <key>" : "";
      console.error(`note: ${summary.totals.overCap} URL(s) not audited (cap ${cap}${cap === tierCap ? ` for the ${lic.label} tier` : ""}).${upgrade}`);
    }

    const host = (() => { try { return new URL((summary.pages[0] && (summary.pages[0].url || summary.pages[0].requestedUrl)) || "https://site").hostname.replace(/^www\./, ""); } catch { return "site"; } })();
    let files = null;
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      files = {
        json: path.join(outDir, "batch-report.json"),
        md: path.join(outDir, "batch-report.md"),
        html: path.join(outDir, "batch-report.html"),
      };
      fs.writeFileSync(files.json, JSON.stringify(summary, null, 2), "utf8");
      fs.writeFileSync(files.md, renderBatchMarkdown(summary, rp.opts), "utf8");
      fs.writeFileSync(files.html, renderBatchHtml(summary, rp.opts), "utf8");
    }

    const t = summary.totals;
    if (has("json")) {
      console.log(JSON.stringify(summary, null, 2));
    } else if (ciMode) {
      console.log(`PageBench batch CI | ${host} | ${t.audited}/${summary.caps.selected} pages audited | Avg: ${t.avgScore != null ? t.avgScore : "-"}/100 | Worst: ${t.worst ? `${t.worst.score}/100` : "-"} | Errors: ${t.errors}`);
      for (const g of gates) {
        const c = g.counts || {};
        const scoreTxt = g.score != null ? `${g.score}/100 (${g.grade})` : "n/a";
        console.log(`${g.passed ? "PASS" : "FAIL"} ${g.requestedUrl || g.url} | Score: ${scoreTxt} | Findings: H:${c.high || 0} M:${c.medium || 0} L:${c.low || 0}${g.passed ? "" : ` | ${g.reasons.join("; ")}`}`);
      }
      if (summary.gate) {
        console.log(summary.gate.passed
          ? `GATE PASSED (${summary.gate.thresholds.join(", ") || "no thresholds configured"})`
          : `GATE FAILED: ${summary.gate.failedPages} of ${summary.gate.pages} pages failed${summary.gate.thresholds.length ? ` (${summary.gate.thresholds.join(", ")})` : ""}`);
      }
    } else {
      console.log(`PageBench site audit - ${host} (${t.audited}/${summary.caps.selected} pages, avg ${t.avgScore != null ? t.avgScore : "-"}/100${t.worst ? `, worst ${t.worst.score} (${t.worst.grade})` : ""})`);
      for (const o of summary.origins) {
        if (o.robots.present) {
          const blocked = o.robots.bots.filter((b) => b.status === "blocked").map((b) => b.name);
          const partial = o.robots.bots.filter((b) => b.status === "partial").map((b) => b.name);
          console.log(`  AI crawlers: ${blocked.length ? `blocked ${blocked.join(", ")}` : "none blocked"}${partial.length ? ` · partial ${partial.join(", ")}` : ""} · llms.txt ${o.llms.present ? (o.llms.valid ? "valid" : "needs review") : "missing"}`);
        } else {
          console.log(`  AI crawlers: no robots.txt · llms.txt ${o.llms.present ? "present" : "missing"}`);
        }
      }
      for (const r of summary.recurring.filter((x) => x.severity !== "info").slice(0, 3)) {
        console.log(`  [${r.severity}] ${r.sample} (${r.pages}/${r.of} pages)`);
      }
      if (files) console.log(`Report: ${path.relative(process.cwd(), files.html)} · ${path.relative(process.cwd(), files.md)} · ${path.relative(process.cwd(), files.json)}`);
    }

    if (!t.audited) {
      console.error("pagebench batch: no pages could be audited.");
      return 2;
    }
    if (summary.gate && !summary.gate.passed) {
      if (!ciMode && !has("json")) {
        for (const f of summary.gate.failures) console.error(`gate failed: ${f.url} - ${f.reasons.join("; ")}`);
      }
      return 1;
    }
    return 0;
  }

  // Single URL audit (alias: `audit <url>`)
  const url = cmd === "audit" ? positional[1] : cmd;
  if (!url) { console.error("Missing URL. Usage: pagebench <url> [options]"); return 2; }
  if (cmd === "audit" && positional.length > 2) { console.error(`Unexpected extra argument: ${positional[2]}`); return 2; }

  const ciMode = has("ci");
  const ms = parseMinScore(has("min-score") ? flags["min-score"] : null);
  if (!ms.ok) { console.error(ms.message); return 2; }
  const gateOpts = {
    minScore: ms.value,
    failOnHigh: has("fail-on-high"),
    failOnMedium: has("fail-on-medium"),
    failOnLow: has("fail-on-low"),
  };
  const gateRequested = ciMode || gateOpts.minScore != null || gateOpts.failOnHigh || gateOpts.failOnMedium || gateOpts.failOnLow;

  const outArg = str("out") || str("out-dir");
  const outDir = outArg ? path.resolve(outArg) : (ciMode ? null : path.resolve(path.join("pagebench-out", slugify(url))));

  const rp = await buildReportOpts();
  if (!rp.ok) return 2;
  const pd = await resolvePatchDir(outDir, ciMode);
  if (!pd.ok) return 2;

  process.stderr.write(`Scanning ${url}${has("no-deep") ? " (raw mode)" : " (raw + deep CDP)"} ... `);
  const report = await auditUrl(url, { deep: !has("no-deep"), shots: !has("no-shots"), outDir: outDir || undefined, timeoutMs: 20000 });
  process.stderr.write("done\n");

  let files = null;
  if (outDir) files = writeOutputs(report, outDir, rp.opts);
  if (pd.dir) {
    const patchFiles = exportPatchBundle(report, pd.dir, rp.opts);
    process.stderr.write(`Patch bundle: ${patchFiles.length} file(s) in ${pd.dir}\n`);
  }

  const gate = gateRequested ? evaluateGate(report, gateOpts) : null;

  if (ciMode) {
    if (has("json")) {
      console.log(JSON.stringify({
        passed: gate.passed, gated: gate.gated, score: gate.score, grade: gate.grade,
        counts: gate.counts, thresholds: gate.thresholds, reasons: gate.reasons,
        url: report.finalUrl || report.url, report,
      }, null, 2));
    } else {
      console.log(formatCiSummary(report, gate));
    }
    return gate.passed ? 0 : 1;
  }

  const s = report.scores;
  if (has("json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const findings = sortFindings(collectFindings(report));
    const counts = findings.reduce((acc, f) => { acc[f.severity] = (acc[f.severity] || 0) + 1; return acc; }, { high: 0, medium: 0, low: 0, info: 0 });
    console.log(`PageBench ${report.title || report.finalUrl}`);
    console.log(`  Overall ${s.overall}/100 · GEO ${s.geo} · Scripts ${s.scripts} · Meta ${s.meta}${s.deep != null ? ` · Deep ${s.deep}` : ""}`);
    console.log(`  Findings: H:${counts.high} M:${counts.medium} L:${counts.low} · Vendors: ${(report.scripts.vendors || []).length}`);
    const top = findings.filter((f) => f.severity === "high" || f.severity === "medium").slice(0, 8);
    for (const f of top) console.log(`  [${f.severity}] ${f.msg}`);
    if (files) console.log(`Report: ${path.relative(process.cwd(), files.html)} · ${path.relative(process.cwd(), files.md)} · ${path.relative(process.cwd(), files.json)}`);
  }
  if (gate && !gate.passed) {
    for (const r of gate.reasons) console.error(`gate failed: ${r}`);
    return 1;
  }
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((e) => { console.error("PageBench failed:", e && e.stack ? e.stack : e); process.exitCode = 2; });
