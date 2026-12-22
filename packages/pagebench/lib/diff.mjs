/**
 * PageBench diff: compare two saved single-page report.json files and produce a
 * regression report — score deltas, new vs resolved findings, vendor and GEO changes —
 * with an optional CI gate. Pure Node >= 20, zero dependencies.
 */
import { findingKey } from "./batch.mjs";
import { grade } from "./report.mjs";

const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 };

const SECTIONS = [
  ["geo", (r) => r && r.geo && r.geo.findings],
  ["meta", (r) => r && r.meta && r.meta.detail && r.meta.detail.findings],
  ["scripts", (r) => r && r.scripts && r.scripts.findings],
  ["deep", (r) => r && r.deep && r.deep.findings],
];

const PLURALS = {
  images: "image", scripts: "script", chars: "char", characters: "character", blocks: "block",
  pages: "page", files: "file", links: "link", requests: "request", elements: "element",
  tags: "tag", issues: "issue", errors: "error", findings: "finding", items: "item",
  entries: "entry", headings: "heading", bytes: "byte", hosts: "host", duplicates: "duplicate",
  snippets: "snippet", rules: "rule", lines: "line", words: "word", labels: "label",
  fields: "field", inputs: "input", buttons: "button", targets: "target",
  selectors: "selector", icons: "icon",
};

/**
 * Template key for a finding message: digits, quoted values, URLs, plural forms and the
 * variable detail after ": " (lists of script names, crawlers, missing schema fields) collapse
 * so a shifting count or list never masquerades as a new or resolved issue.
 */
export function diffFindingKey(msg) {
  let s = findingKey(msg).toLowerCase();
  s = s.replace(/https?:\/\/[^\s,;)]+/g, "<url>");
  s = s.replace(/\b([a-z]+)\(s\)/g, "$1");
  s = s.replace(/\b([a-z]{3,})s\b/g, (m, w) => PLURALS[`${w}s`] || m);
  const colon = s.indexOf(": ");
  if (colon >= 0) s = s.slice(0, colon) + ": ...";
  return s.replace(/\s+/g, " ").trim();
}

/** Validate that a parsed JSON value looks like a single-page PageBench report.json. */
export function validateReport(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    return { ok: false, message: "not a single-page report object - expected a PageBench report.json" };
  }
  if (report.kind === "pagebench-batch") {
    return { ok: false, message: "this is a batch report; pass individual page report.json files (batch diff is not supported yet)" };
  }
  if (!report.scores || typeof report.scores.overall !== "number" || !Number.isFinite(report.scores.overall)) {
    return { ok: false, message: "missing scores.overall - expected a PageBench report.json" };
  }
  return { ok: true };
}

/** Parse --fail-on-drop value. Empty/absent -> null. Invalid -> { ok: false, message }. */
export function parseFailOnDrop(value) {
  if (value === undefined || value === null || value === "" || value === true) return { ok: true, value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    return { ok: false, message: `--fail-on-drop must be a number between 0 and 100 (got "${value}")` };
  }
  return { ok: true, value: n };
}

function collectSectionFindings(report) {
  const seen = new Set();
  const out = [];
  for (const [section, getter] of SECTIONS) {
    for (const f of getter(report) || []) {
      if (!f || !f.msg) continue;
      const severity = SEVERITY_RANK[f.severity] != null ? f.severity : "info";
      const k = `${section}|${severity}|${f.msg}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ section, severity, msg: f.msg });
    }
  }
  return out;
}

/** Map template key -> finding; colliding templates within one report get #1, #2 suffixes. */
function keyedFindings(report) {
  const sorted = collectSectionFindings(report)
    .map((f) => ({ ...f, baseKey: `${f.section}::${diffFindingKey(f.msg)}` }))
    .sort((a, b) => (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) || (a.msg < b.msg ? -1 : a.msg > b.msg ? 1 : 0));
  const byBase = new Map();
  for (const f of sorted) {
    if (!byBase.has(f.baseKey)) byBase.set(f.baseKey, []);
    byBase.get(f.baseKey).push(f);
  }
  const map = new Map();
  for (const [baseKey, list] of byBase) {
    list.forEach((f, i) => {
      const key = list.length > 1 ? `${baseKey}#${i + 1}` : baseKey;
      map.set(key, { ...f, key });
    });
  }
  return map;
}

function classifyFindings(before, after) {
  const b = keyedFindings(before);
  const a = keyedFindings(after);
  const resolved = [];
  const added = [];
  const persisting = [];
  for (const [key, f] of b) {
    if (!a.has(key)) resolved.push({ key, section: f.section, severity: f.severity, msg: f.msg });
  }
  for (const [key, f] of a) {
    // Informational notices ("No blocking scripts...", crawler policy notes) are not
    // regressions; only low/medium/high findings can be "new".
    if (!b.has(key) && f.severity !== "info") added.push({ key, section: f.section, severity: f.severity, msg: f.msg });
  }
  for (const [key, fa] of a) {
    const fb = b.get(key);
    if (!fb) continue;
    const escalated = SEVERITY_RANK[fa.severity] < SEVERITY_RANK[fb.severity];
    const deescalated = SEVERITY_RANK[fa.severity] > SEVERITY_RANK[fb.severity];
    persisting.push({
      key, section: fa.section,
      severityBefore: fb.severity, severityAfter: fa.severity,
      escalated, deescalated, msgChanged: fb.msg !== fa.msg,
      beforeMsg: fb.msg, afterMsg: fa.msg,
    });
  }
  const bySev = (x, y) => ((SEVERITY_RANK[x.severity ?? x.severityAfter] ?? 9) - (SEVERITY_RANK[y.severity ?? y.severityAfter] ?? 9)) || ((x.msg || x.afterMsg) < (y.msg || y.afterMsg) ? -1 : (x.msg || x.afterMsg) > (y.msg || y.afterMsg) ? 1 : 0);
  resolved.sort(bySev);
  added.sort(bySev);
  persisting.sort((x, y) => ((SEVERITY_RANK[x.severityAfter] ?? 9) - (SEVERITY_RANK[y.severityAfter] ?? 9)) || (x.afterMsg < y.afterMsg ? -1 : x.afterMsg > y.afterMsg ? 1 : 0));
  return {
    summary: {
      resolved: resolved.length,
      added: added.length,
      persisting: persisting.length,
      escalated: persisting.filter((p) => p.escalated).length,
    },
    resolved, added, persisting,
  };
}

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function side(r) {
  const overall = Number(r.scores.overall);
  const scores = { overall, geo: numOrNull(r.scores.geo), scripts: numOrNull(r.scores.scripts), meta: numOrNull(r.scores.meta) };
  if (typeof r.scores.deep === "number" && Number.isFinite(r.scores.deep)) scores.deep = r.scores.deep;
  return {
    url: r.finalUrl || r.url || "",
    requestedUrl: r.requestedUrl || r.url || "",
    title: r.title || "",
    mode: r.mode || "unknown",
    fetchedAt: r.fetchedAt || null,
    scores,
    grade: grade(overall),
  };
}

function normCompareUrl(u) {
  try {
    const x = new URL(u);
    const p = (x.pathname.replace(/\/+$/, "") || "/").toLowerCase();
    const host = x.hostname.replace(/^www\./i, "").toLowerCase();
    return `${host}${x.port ? `:${x.port}` : ""}${p}${x.search}`;
  } catch {
    return String(u || "").trim().toLowerCase().replace(/\/+$/, "");
  }
}

function vendorNames(r) {
  const list = (r && r.scripts && r.scripts.vendors) || [];
  return Array.from(new Set(list.map((v) => (typeof v === "string" ? v : v && v.vendor)).filter(Boolean))).sort((x, y) => x.localeCompare(y));
}

function bloatSide(r) {
  const s = r.scripts || {};
  const counts = s.counts || {};
  const external = numOrNull(counts.external) ?? (Array.isArray(s.externalScripts) ? s.externalScripts.length : null);
  const total = numOrNull(counts.total);
  const hosts = Array.isArray(s.thirdPartyHosts) ? s.thirdPartyHosts.length : null;
  return { external, total, thirdPartyHosts: hosts, inlineKB: numOrNull(counts.inlineKB) };
}

function geoChanges(before, after) {
  const botsOf = (r) => {
    const list = (r && r.geo && r.geo.robots && r.geo.robots.bots) || [];
    const map = new Map();
    for (const b of list) if (b && b.name) map.set(b.name, b);
    return map;
  };
  const bb = botsOf(before);
  const ab = botsOf(after);
  const names = Array.from(new Set([...bb.keys(), ...ab.keys()])).sort((x, y) => x.localeCompare(y));
  const robotsChanged = [];
  for (const name of names) {
    const b = bb.get(name);
    const a = ab.get(name);
    const bs = b ? b.status || "unspecified" : "missing";
    const as = a ? a.status || "unspecified" : "missing";
    if (bs === as) continue;
    robotsChanged.push({ name, operator: (a && a.operator) || (b && b.operator) || "", before: bs, after: as });
  }
  const llmsLabel = (r) => {
    const l = (r && r.geo && r.geo.llms) || {};
    return l.present ? (l.valid ? "valid" : "present, needs review") : "missing";
  };
  const llmsChange = `${llmsLabel(before)} -> ${llmsLabel(after)}`;
  const typesOf = (r) => new Set(((r && r.geo && r.geo.jsonld && r.geo.jsonld.types) || []).filter(Boolean));
  const bt = typesOf(before);
  const at = typesOf(after);
  const jsonLdAdded = Array.from(at).filter((t) => !bt.has(t)).sort((x, y) => x.localeCompare(y));
  const jsonLdRemoved = Array.from(bt).filter((t) => !at.has(t)).sort((x, y) => x.localeCompare(y));
  const validOf = (r) => !!((r && r.geo && r.geo.jsonld) || {}).valid;
  const jvB = validOf(before);
  const jvA = validOf(after);
  const jsonLdValidChange = jvB === jvA ? "unchanged" : `${jvB ? "valid" : "invalid"} -> ${jvA ? "valid" : "invalid"}`;
  const rawWords = (r) => {
    const ssr = (r && r.geo && r.geo.ssr) || {};
    return numOrNull(ssr.rawWords) ?? numOrNull(r && r.geo && r.geo.rawWords) ?? 0;
  };
  return {
    robotsChanged,
    llmsChange,
    jsonLdAdded,
    jsonLdRemoved,
    jsonLdTypesBefore: Array.from(bt).sort((x, y) => x.localeCompare(y)),
    jsonLdTypesAfter: Array.from(at).sort((x, y) => x.localeCompare(y)),
    jsonLdValidChange,
    jsonLdValidBefore: jvB,
    jsonLdValidAfter: jvA,
    ssrWordsDelta: rawWords(after) - rawWords(before),
    ssrWordsBefore: rawWords(before),
    ssrWordsAfter: rawWords(after),
  };
}

function metaChanges(before, after) {
  const mb = before.meta || {};
  const ma = after.meta || {};
  const h1Count = (r, m) => (Array.isArray(m.h1s) ? m.h1s.length : numOrNull(m.h1Count) ?? 0);
  const titleBefore = mb.title || "";
  const titleAfter = ma.title || "";
  const canonicalBefore = mb.canonical || null;
  const canonicalAfter = ma.canonical || null;
  const missingDimsBefore = numOrNull(mb.missingDimensions) ?? 0;
  const missingDimsAfter = numOrNull(ma.missingDimensions) ?? 0;
  const missingAltBefore = numOrNull(mb.missingAlt) ?? 0;
  const missingAltAfter = numOrNull(ma.missingAlt) ?? 0;
  const h1Before = h1Count(before, mb);
  const h1After = h1Count(after, ma);
  const wordBefore = numOrNull(mb.wordCount) ?? 0;
  const wordAfter = numOrNull(ma.wordCount) ?? 0;
  return {
    titleChanged: titleBefore !== titleAfter,
    titleBefore, titleAfter,
    canonicalChanged: canonicalBefore !== canonicalAfter,
    canonicalBefore, canonicalAfter,
    h1Before, h1After, h1Delta: h1After - h1Before,
    missingDimsBefore, missingDimsAfter, missingDimsDelta: missingDimsAfter - missingDimsBefore,
    missingAltBefore, missingAltAfter, missingAltDelta: missingAltAfter - missingAltBefore,
    wordBefore, wordAfter, wordDelta: wordAfter - wordBefore,
  };
}

/** Evaluate diff CI thresholds against a computed diff object. */
export function evaluateDiffGate(diff, options = {}) {
  const failOnDrop = options.failOnDrop == null ? null : Number(options.failOnDrop);
  const failOnNewHigh = !!options.failOnNewHigh;
  const failOnNewMedium = !!options.failOnNewMedium;
  const reasons = [];
  const thresholds = [];
  const bScore = diff.before && diff.before.scores ? diff.before.scores.overall : 0;
  const aScore = diff.after && diff.after.scores ? diff.after.scores.overall : 0;
  const drop = Math.max(0, bScore - aScore);
  if (failOnDrop != null) {
    thresholds.push(`--fail-on-drop ${failOnDrop}`);
    const breached = failOnDrop === 0 ? drop > 0 : drop >= failOnDrop;
    if (breached) reasons.push(`overall score dropped ${drop} point${drop === 1 ? "" : "s"} (${bScore} -> ${aScore} vs --fail-on-drop ${failOnDrop})`);
  }
  const findings = diff.findings || { added: [], persisting: [] };
  const fresh = [
    ...(findings.added || []).map((f) => ({ severity: f.severity, msg: f.msg })),
    ...(findings.persisting || []).filter((p) => p.escalated).map((p) => ({ severity: p.severityAfter, msg: p.afterMsg })),
  ];
  const rankOf = (s) => (SEVERITY_RANK[s] != null ? SEVERITY_RANK[s] : 9);
  if (failOnNewHigh) {
    thresholds.push("--fail-on-new-high");
    const highs = fresh.filter((f) => rankOf(f.severity) <= SEVERITY_RANK.high);
    if (highs.length) reasons.push(`${highs.length} new high-severity finding${highs.length === 1 ? "" : "s"} (--fail-on-new-high)`);
  }
  if (failOnNewMedium) {
    thresholds.push("--fail-on-new-medium");
    const hm = fresh.filter((f) => rankOf(f.severity) <= SEVERITY_RANK.medium);
    if (hm.length) reasons.push(`${hm.length} new high/medium finding${hm.length === 1 ? "" : "s"} (--fail-on-new-medium)`);
  }
  return { passed: reasons.length === 0, gated: thresholds.length > 0, thresholds, reasons, drop };
}

/**
 * Compare two single-page reports. Returns the diff object (including gate).
 * Options: { gate?: { failOnDrop?, failOnNewHigh?, failOnNewMedium? }, now?: Date }
 */
export function compareReports(before, after, options = {}) {
  const vb = validateReport(before);
  if (!vb.ok) throw new Error(`before report: ${vb.message}`);
  const va = validateReport(after);
  if (!va.ok) throw new Error(`after report: ${va.message}`);

  const b = side(before);
  const a = side(after);
  const warnings = [];
  if (b.url && a.url && normCompareUrl(b.url) !== normCompareUrl(a.url)) {
    warnings.push(`URL differs: before ${b.url}, after ${a.url}`);
  }
  if (b.mode !== a.mode) {
    warnings.push(`Mode differs: before ${b.mode}, after ${a.mode} - scores from a raw HTML pass and a deep browser pass are not strictly comparable`);
  }
  const hasDeepB = typeof b.scores.deep === "number";
  const hasDeepA = typeof a.scores.deep === "number";
  if (hasDeepB !== hasDeepA && b.mode === a.mode) {
    warnings.push(`Deep browser score present in ${hasDeepB ? "before" : "after"} only; deep delta skipped`);
  }
  const delta = (k) => (typeof a.scores[k] === "number" && typeof b.scores[k] === "number" ? a.scores[k] - b.scores[k] : null);
  const deltas = {
    overall: a.scores.overall - b.scores.overall,
    geo: delta("geo"), scripts: delta("scripts"), meta: delta("meta"),
    ...(delta("deep") != null ? { deep: delta("deep") } : {}),
    gradeChange: `${b.grade} -> ${a.grade}`,
    direction: a.scores.overall > b.scores.overall ? "improved" : a.scores.overall < b.scores.overall ? "regressed" : "unchanged",
  };

  const bv = vendorNames(before);
  const av = vendorNames(after);
  const bvSet = new Set(bv);
  const avSet = new Set(av);
  const vendors = {
    added: av.filter((v) => !bvSet.has(v)),
    removed: bv.filter((v) => !avSet.has(v)),
    unchangedCount: bv.filter((v) => avSet.has(v)).length,
  };
  const bB = bloatSide(before);
  const aB = bloatSide(after);
  const diffNum = (x, y) => (x != null && y != null ? y - x : null);
  const bloat = {
    externalBefore: bB.external, externalAfter: aB.external, externalDelta: diffNum(bB.external, aB.external),
    totalBefore: bB.total, totalAfter: aB.total, totalDelta: diffNum(bB.total, aB.total),
    thirdPartyHostsBefore: bB.thirdPartyHosts, thirdPartyHostsAfter: aB.thirdPartyHosts,
    inlineKBBefore: bB.inlineKB, inlineKBAfter: aB.inlineKB,
  };

  const now = options.now instanceof Date ? options.now : new Date();
  const diff = {
    product: "pagebench",
    version: before.version || after.version || "0.1.0",
    kind: "pagebench-diff",
    generatedAt: now.toISOString(),
    before: b,
    after: a,
    warnings,
    deltas,
    vendors,
    bloat,
    geoChanges: geoChanges(before, after),
    metaChanges: metaChanges(before, after),
    findings: classifyFindings(before, after),
    gate: { passed: true, gated: false, thresholds: [], reasons: [], drop: 0 },
  };
  diff.gate = evaluateDiffGate(diff, options.gate || {});
  return diff;
}

/** Two-line compact summary for `pagebench diff --ci`. */
export function formatDiffCiSummary(diff) {
  const url = diff.after.url || diff.before.url || "?";
  const d = diff.deltas.overall;
  const sign = d > 0 ? `+${d}` : `${d}`;
  const s = diff.findings.summary;
  const line1 = `PageBench diff CI | ${url} | ${diff.before.scores.overall}/100 (${diff.before.grade}) -> ${diff.after.scores.overall}/100 (${diff.after.grade}) | ${sign} pts | Resolved: ${s.resolved} | New: ${s.added} | Persisting: ${s.persisting}`;
  let line2;
  if (!diff.gate.gated) line2 = "GATE PASSED (no thresholds configured)";
  else if (diff.gate.passed) line2 = `GATE PASSED (${diff.gate.thresholds.join(", ")})`;
  else line2 = `GATE FAILED: ${diff.gate.reasons.join("; ")}`;
  return `${line1}\n${line2}`;
}
