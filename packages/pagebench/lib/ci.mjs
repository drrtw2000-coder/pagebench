/**
 * PageBench CI helpers: finding aggregation, exit-code gate evaluation and patch bundle export.
 * Pure Node >= 20, zero dependencies.
 */
import fs from "node:fs";
import path from "node:path";
import { grade, brandName, brandPatchText } from "./report.mjs";

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, info: 3 };

/** Collect findings from every section of a report, deduped by severity + message. */
export function collectFindings(report) {
  const lists = [
    ...((report && report.geo && report.geo.findings) || []),
    ...((report && report.meta && report.meta.detail && report.meta.detail.findings) || []),
    ...((report && report.scripts && report.scripts.findings) || []),
    ...((report && report.deep && report.deep.findings) || []),
  ];
  const seen = new Set();
  const out = [];
  for (const f of lists) {
    if (!f || !f.msg) continue;
    const sev = SEVERITY_ORDER[f.severity] != null ? f.severity : "info";
    const key = `${sev}|${f.msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ severity: sev, msg: f.msg });
  }
  return out;
}

export function sortFindings(findings) {
  return findings.slice().sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
}

export function severityCounts(findings) {
  const counts = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  return counts;
}

/** Parse --min-score value. Empty/absent -> null (no threshold). Invalid -> { ok: false, message }. */
export function parseMinScore(value) {
  if (value === undefined || value === null || value === "" || value === true) return { ok: true, value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    return { ok: false, message: `--min-score must be a number between 0 and 100 (got "${value}")` };
  }
  return { ok: true, value: n };
}

/**
 * Evaluate CI thresholds against a report.
 * Options: { minScore?: number|null, failOnHigh?, failOnMedium?, failOnLow? }
 * Returns { passed, gated, score, grade, counts, thresholds, reasons }.
 */
export function evaluateGate(report, options = {}) {
  const minScore = options.minScore === undefined || options.minScore === null ? null : Number(options.minScore);
  const failOnHigh = !!options.failOnHigh;
  const failOnMedium = !!options.failOnMedium;
  const failOnLow = !!options.failOnLow;
  const score = Number(report && report.scores && report.scores.overall != null ? report.scores.overall : 0);
  const findings = collectFindings(report);
  const counts = severityCounts(findings);
  const reasons = [];
  const thresholds = [];
  if (minScore != null) {
    thresholds.push(`--min-score ${minScore}`);
    if (score < minScore) reasons.push(`score ${score} < --min-score ${minScore}`);
  }
  if (failOnHigh) {
    thresholds.push("--fail-on-high");
    if (counts.high > 0) reasons.push(`${counts.high} high-severity finding${counts.high === 1 ? "" : "s"} (--fail-on-high)`);
  }
  if (failOnMedium) {
    thresholds.push("--fail-on-medium");
    const hm = counts.high + counts.medium;
    if (hm > 0) reasons.push(`${hm} high/medium finding${hm === 1 ? "" : "s"} (--fail-on-medium)`);
  }
  if (failOnLow) {
    thresholds.push("--fail-on-low");
    const hml = counts.high + counts.medium + counts.low;
    if (hml > 0) reasons.push(`${hml} high/medium/low finding${hml === 1 ? "" : "s"} (--fail-on-low)`);
  }
  return {
    passed: reasons.length === 0,
    gated: thresholds.length > 0,
    score,
    grade: (report && report.scores && report.scores.grade) || grade(score),
    counts,
    thresholds,
    reasons,
  };
}

/** Two-line compact summary for --ci stdout. */
export function formatCiSummary(report, gate) {
  const url = (report && (report.finalUrl || report.url)) || "?";
  const vendors = ((report && report.scripts && report.scripts.vendors) || []).length;
  const c = gate.counts;
  const line1 = `PageBench CI | ${url} | Score: ${gate.score}/100 (${gate.grade}) | Findings: H:${c.high} M:${c.medium} L:${c.low} | Vendors: ${vendors}`;
  let line2;
  if (!gate.gated) line2 = "GATE PASSED (no thresholds configured)";
  else if (gate.passed) line2 = `GATE PASSED (${gate.thresholds.join(", ")})`;
  else line2 = `GATE FAILED: ${gate.reasons.join("; ")}`;
  return `${line1}\n${line2}`;
}

function safeKind(value) {
  return String(value || "block").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "block";
}

/**
 * Write a copy-ready patch bundle (Pro): llms.txt, robots recommendation, JSON-LD starter blocks,
 * image dimension/alt checklists and a short README. Nothing is applied to the audited site.
 * Returns the list of written relative paths (empty when the report has no patches).
 */
export function exportPatchBundle(report, outDir, opts = {}) {
  const patches = brandPatchText((report && report.patches) || {}, brandName(opts, report || {}));
  const brand = brandName(opts, report || {});
  const files = [];
  if (!outDir) return files;
  fs.mkdirSync(outDir, { recursive: true });
  const write = (rel, content) => {
    const full = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(content), "utf8");
    files.push(rel);
  };
  if (patches.llmsDraft) write("llms.txt", patches.llmsDraft);
  if (patches.robotsRecommendation) write("robots-recommendation.txt", patches.robotsRecommendation);
  const blocks = Array.isArray(patches.jsonLdDraft) ? patches.jsonLdDraft : [];
  blocks.forEach((b, i) => {
    if (!b || !b.json) return;
    write(`schema/${String(i + 1).padStart(2, "0")}-${safeKind(b.kind)}.jsonld`, JSON.stringify(b.json, null, 2) + "\n");
  });
  const dims = Array.isArray(patches.imageChecklist) ? patches.imageChecklist : [];
  if (dims.length) {
    write("image-dimensions.md", [
      "# Images missing width and/or height attributes (CLS risk)", "",
      ...dims.map((i) => `- [ ] \`${i.src}\` — ${i.issue || "missing dimensions"}${i.alt ? ` (current alt: "${i.alt}")` : ""}`),
      "",
    ].join("\n"));
  }
  const alts = Array.isArray(patches.imageAltChecklist) ? patches.imageAltChecklist : [];
  if (alts.length) {
    write("image-alt-text.md", [
      "# Images missing alt text", "",
      ...alts.map((i) => `- [ ] \`${i.src}\` — add descriptive alt text`),
      "",
    ].join("\n"));
  }
  if (files.length) {
    const host = (() => { try { return new URL(report.finalUrl || report.url).hostname; } catch { return "site"; } })();
    // List only what was actually written: a bundle README that points at a missing file makes the
    // paid deliverable look broken.
    const bullets = [];
    if (files.includes("llms.txt")) bullets.push("- `llms.txt` -> publish at `/llms.txt`");
    if (files.includes("robots-recommendation.txt")) bullets.push("- `robots-recommendation.txt` -> merge with your existing `/robots.txt`");
    if (files.some((f) => f.startsWith("schema/"))) bullets.push("- `schema/*.jsonld` -> add inside a `<script type=\"application/ld+json\">` tag in `<head>` (one block per tag)");
    if (files.includes("image-dimensions.md")) bullets.push("- `image-dimensions.md` -> engineering checklist (missing width/height, CLS)");
    if (files.includes("image-alt-text.md")) bullets.push("- `image-alt-text.md` -> engineering checklist (missing alt text)");
    write("README.md", [
      `# ${brand} patch bundle - ${host}`, "",
      "Drafts generated from observed page content. Review before publishing; nothing here has been applied to your site.", "",
      ...bullets, "",
    ].join("\n"));
  }
  return files;
}
