/**
 * PageBench batch site audit (Pro): sitemap or URL-list input, polite sequential
 * fetching (concurrency 1, delay floor), robots-aware URL selection, template-diverse
 * round-robin sampling, per-origin robots/llms caching and site-wide aggregation.
 * Node-local CLI feature; zero dependencies.
 */
import fs from "node:fs";
import path from "node:path";
import { getText, looksLikeHtml } from "./fetch.mjs";
import { auditUrl } from "./run.mjs";
import { parseRobots, analyzeRobots, validateLlmsTxt } from "./geo.mjs";
import { collectFindings, sortFindings, evaluateGate } from "./ci.mjs";
import { grade } from "./report.mjs";

export const BATCH_DEFAULTS = { delayMs: 300, minDelayMs: 100, maxChildSitemaps: 3, timeoutMs: 20000 };
const UA_TOKEN = "pagebenchbot";
const ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|pdf|xml|rss|atom|css|js|mjs|json|zip|gz|tgz|rar|7z|mp3|mp4|m4a|mov|avi|webm|wav|ogg|woff2?|ttf|otf|eot|docx?|xlsx?|pptx?|csv|txt)$/i;
const SEV_RANK = { high: 0, medium: 1, low: 2, info: 3 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// XML / sitemap input
// ---------------------------------------------------------------------------

export function decodeXmlEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

export function extractLocs(xml) {
  const out = [];
  const re = /<loc>\s*([\s\S]*?)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(String(xml || "")))) {
    let v = m[1].trim();
    const cd = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
    if (cd) v = cd[1].trim();
    v = decodeXmlEntities(v).trim();
    if (v) out.push(v);
  }
  return out;
}

export function parseSitemapXml(xml) {
  const text = String(xml || "");
  const kind = /<sitemapindex[\s>]/i.test(text) ? "index" : "urlset";
  return { kind, locs: extractLocs(text) };
}

/** Load URLs from a sitemap URL or local .xml file. Follows at most maxChildSitemaps children of a sitemap index. */
export async function loadSitemapUrls(source, { maxChildSitemaps = BATCH_DEFAULTS.maxChildSitemaps, log = () => {} } = {}) {
  const src = String(source || "").trim();
  if (!src) throw new Error("Sitemap source is required");
  if (/\.gz(?:$|[?#])/i.test(src)) throw new Error("Gzipped sitemaps (.xml.gz) are not supported yet - pass a plain sitemap URL or use --urls <file>.");
  const isRemote = /^https?:\/\//i.test(src);
  const read = async (loc) => {
    if (/^https?:\/\//i.test(loc)) {
      const res = await getText(loc, { timeoutMs: 15000, maxBytes: 5_000_000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}${res.error ? ` (${res.error})` : ""}`);
      if (looksLikeHtml(res.text)) throw new Error("returned HTML instead of sitemap XML");
      return { text: res.text, finalUrl: res.finalUrl || loc };
    }
    return { text: fs.readFileSync(path.resolve(loc), "utf8"), finalUrl: loc };
  };

  let root;
  try { root = await read(src); }
  catch (e) { throw new Error(`Could not read sitemap ${src}: ${e.message}`); }
  const rootParsed = parseSitemapXml(root.text);
  if (!rootParsed.locs.length) throw new Error(`No <loc> entries found in sitemap ${src}.`);

  const rootHost = isRemote ? hostKey(new URL(root.finalUrl).hostname) : null;
  const sitemapsVisited = [root.finalUrl];
  let rawUrls = [];
  let kind = rootParsed.kind;
  let childLimitReached = false;

  if (rootParsed.kind === "index") {
    const seen = new Set();
    const childCandidates = rootParsed.locs.filter((c) => {
      if (!/^https?:\/\//i.test(c)) return false;
      let h;
      try { h = new URL(c); } catch { return false; }
      if (!/^https?:$/.test(h.protocol)) return false;
      if (rootHost && hostKey(h.hostname) !== rootHost) return false;
      const key = h.href.replace(/#.*$/, "");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    childLimitReached = childCandidates.length > maxChildSitemaps;
    const children = childCandidates.slice(0, maxChildSitemaps);
    for (const child of children) {
      try {
        const res = await read(child);
        const parsed = parseSitemapXml(res.text);
        sitemapsVisited.push(res.finalUrl || child);
        if (parsed.kind === "index") { log(`Skipping nested sitemap index ${child} (only one level is followed).`); continue; }
        rawUrls.push(...parsed.locs);
      } catch (e) {
        log(`Skipping child sitemap ${child}: ${e.message}`);
      }
    }
  } else {
    rawUrls = rootParsed.locs;
  }

  let sameHost = rootHost;
  if (!sameHost) {
    for (const u of rawUrls) {
      try { const parsed = new URL(u); if (/^https?:$/.test(parsed.protocol)) { sameHost = parsed.hostname; break; } } catch { /* next */ }
    }
  }
  return { rawUrls, kind, sitemapsVisited, sameHost, childLimitReached };
}

/** Read URLs from a .json (string array) or newline-delimited .txt file (blank lines and # comments ignored). */
export function loadUrlsFile(file) {
  const p = path.resolve(String(file || ""));
  let text;
  try { text = fs.readFileSync(p, "utf8"); }
  catch (e) { throw new Error(`Could not read --urls file ${p}: ${e.message}`); }
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let arr;
    try { arr = JSON.parse(trimmed); } catch (e) { throw new Error(`--urls JSON is not valid JSON: ${e.message}`); }
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== "string")) throw new Error("--urls JSON must be an array of URL strings.");
    return arr.map((s) => s.trim()).filter(Boolean);
  }
  return trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

// ---------------------------------------------------------------------------
// URL hygiene, robots and sampling
// ---------------------------------------------------------------------------

export function hostKey(hostname) {
  return String(hostname || "").toLowerCase().replace(/^www\./, "");
}

export function isAssetUrl(href) {
  try { return ASSET_EXT_RE.test(new URL(href).pathname); } catch { return true; }
}

/** Normalize one URL for batch auditing. Returns { ok, url } or { ok: false, reason }. */
export function hygieneUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return { ok: false, reason: "empty" };
  if (/^[/?#]/.test(s)) return { ok: false, reason: "invalid-url" }; // relative paths need a host
  let u;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(s);
    u = new URL(hasScheme ? s : `https://${s}`);
  } catch { return { ok: false, reason: "invalid-url" }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, reason: "non-http" };
  u.hash = "";
  if (isAssetUrl(u.href)) return { ok: false, reason: "asset-extension" };
  return { ok: true, url: u.href };
}

export function dedupeKey(href) {
  const u = new URL(href);
  const p = u.pathname.replace(/\/+$/, "") || "/";
  return `${u.protocol}//${u.host.toLowerCase()}${p}${u.search}`;
}

export function classifyCluster(href) {
  let pathname = "/";
  try { pathname = new URL(href).pathname; } catch { /* keep root */ }
  const segs = pathname.split("/").filter(Boolean);
  if (!segs.length) return { key: "__root__", label: "/", depth: 0 };
  return { key: segs[0], label: `/${segs[0]}`, depth: segs.length };
}

/** Round-robin across first-path-segment clusters so sampled pages reflect the whole site. */
export function roundRobin(urls, cap) {
  const groups = new Map();
  for (const href of urls) {
    const c = classifyCluster(href);
    if (!groups.has(c.key)) groups.set(c.key, []);
    groups.get(c.key).push(href);
  }
  const lists = [...groups.values()];
  const out = [];
  for (let i = 0; out.length < cap; i++) {
    let progressed = false;
    for (const list of lists) {
      if (i < list.length) {
        out.push(list[i]);
        progressed = true;
        if (out.length >= cap) break;
      }
    }
    if (!progressed) break;
  }
  return out;
}

function globToRegex(pattern) {
  let p = String(pattern || "");
  let anchored = false;
  if (p.endsWith("$")) { anchored = true; p = p.slice(0, -1); }
  const body = p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp("^" + body + (anchored ? "$" : ""));
}

/** Pick the robots.txt group that applies to our crawler token (longest specific match, else *). */
export function selectRobotsGroup(groups, token = UA_TOKEN) {
  const t = String(token || UA_TOKEN).toLowerCase();
  let best = null;
  let bestLen = 0;
  for (const g of groups || []) {
    for (const rawAgent of g.agents || []) {
      const a = String(rawAgent || "").toLowerCase();
      if (!a || a === "*") continue;
      if ((t === a || t.startsWith(a)) && a.length > bestLen) { best = g; bestLen = a.length; }
    }
  }
  if (best) return best;
  return (groups || []).find((g) => (g.agents || []).includes("*")) || null;
}

/** Longest-match robots rule for a path (Allow wins ties; wildcard * and $ supported). */
export function isPathAllowed(group, pathWithQuery) {
  if (!group) return true;
  const target = pathWithQuery || "/";
  let best = null;
  let bestLen = -1;
  for (const r of group.rules || []) {
    if (!r.path || !r.path.startsWith("/")) continue;
    if (!globToRegex(r.path).test(target)) continue;
    const len = r.path.replace(/[*$]/g, "").length;
    if (len > bestLen || (len === bestLen && r.allow)) { best = r; bestLen = len; }
  }
  if (!best) return true;
  return !!best.allow;
}

/** Fetch robots.txt and llms.txt once per origin (HTML soft-404s treated as missing). */
export async function fetchSiteAssets(origin) {
  const base = String(origin).replace(/\/+$/, "");
  const [robots, llms] = await Promise.all([
    getText(base + "/robots.txt", { timeoutMs: 8000, maxBytes: 300_000 }).catch(() => null),
    getText(base + "/llms.txt", { timeoutMs: 8000, maxBytes: 300_000 }).catch(() => null),
  ]);
  const accept = (res) => {
    if (!res || !res.ok || !res.text) return null;
    const type = (res.headers && (res.headers["content-type"] || res.headers["Content-Type"])) || "";
    if (/text\/html|application\/xhtml\+xml/i.test(type)) return null;
    return looksLikeHtml(res.text) ? null : res.text;
  };
  return { origin: base, robotsTxt: accept(robots), llmsTxt: accept(llms) };
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

export function canonicalMatches(canonical, pageUrl) {
  if (!canonical) return false;
  try {
    const c = new URL(canonical, pageUrl);
    const p = new URL(pageUrl);
    if (!/^https?:$/.test(c.protocol)) return false;
    if (hostKey(c.hostname) !== hostKey(p.hostname)) return false;
    const norm = (x) => x.replace(/\/+$/, "") || "/";
    return norm(c.pathname) === norm(p.pathname);
  } catch { return false; }
}

/** Normalize a finding message into a recurring-issue key (numbers and quoted values collapse). */
export function findingKey(msg) {
  return String(msg || "")
    .replace(/\d+(?:\.\d+)?/g, "N")
    .replace(/"[^"]*"/g, '"..."')
    .replace(/\s+/g, " ")
    .trim();
}

function topFixes(findings, n = 2) {
  const ranked = sortFindings(findings).filter((f) => f.severity === "high" || f.severity === "medium" || f.severity === "low");
  const pick = ranked.slice(0, n).map((f) => f.msg);
  if (!pick.length && findings.length) pick.push(findings[0].msg);
  return pick;
}

/** Compact per-page summary stored in the consolidated batch report. */
export function summarizeReport(report, requestedUrl) {
  const findings = sortFindings(collectFindings(report));
  const geo = report.geo || {};
  const jsonld = geo.jsonld || {};
  const pageUrl = report.finalUrl || report.url || requestedUrl;
  const canonical = (report.meta && report.meta.canonical) || null;
  const overall = report.scores && report.scores.overall != null ? report.scores.overall : 0;
  return {
    requestedUrl: requestedUrl || pageUrl,
    url: pageUrl,
    title: report.title || "",
    status: report.httpStatus || report.status || 200,
    score: overall,
    grade: grade(overall),
    scores: { overall, geo: report.scores.geo, scripts: report.scores.scripts, meta: report.scores.meta },
    words: (report.meta && report.meta.wordCount != null ? report.meta.wordCount : geo.rawWords) || 0,
    jsonLd: {
      present: !!jsonld.present,
      types: Array.isArray(jsonld.types) ? jsonld.types : [],
      valid: !!jsonld.valid,
      errors: (jsonld.errors || []).length,
    },
    canonical: canonical || null,
    canonicalOk: canonicalMatches(canonical, pageUrl),
    vendors: (report.scripts && report.scripts.vendors ? report.scripts.vendors : []).map((v) => v.vendor),
    findings,
    topFixes: topFixes(findings, 2),
  };
}

function collectIssueMap(entries) {
  const map = new Map();
  for (const p of entries) {
    if (p.error) continue;
    for (const f of p.findings) {
      const k = findingKey(f.msg);
      if (!map.has(k)) map.set(k, { key: k, severity: f.severity, pages: new Set(), sample: f.msg });
      const it = map.get(k);
      it.pages.add(p.url);
      if ((SEV_RANK[f.severity] ?? 9) < (SEV_RANK[it.severity] ?? 9)) it.severity = f.severity;
    }
  }
  return map;
}

function buildRecurring(entries, total) {
  return [...collectIssueMap(entries).values()]
    .map((it) => ({ key: it.key, severity: it.severity, sample: it.sample, pages: it.pages.size, of: total, pct: total ? Math.round((it.pages.size / total) * 100) : 0 }))
    .sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9) || b.pages - a.pages || a.sample.localeCompare(b.sample));
}

function buildClusters(entries) {
  const map = new Map();
  for (const e of entries) {
    if (e.error) continue;
    const c = classifyCluster(e.url);
    if (!map.has(c.key)) map.set(c.key, { key: c.key, pages: [], maxDepth: 0 });
    const g = map.get(c.key);
    g.pages.push(e);
    g.maxDepth = Math.max(g.maxDepth, c.depth);
  }
  const out = [];
  for (const g of map.values()) {
    const scores = g.pages.map((e) => e.score);
    const issues = [...collectIssueMap(g.pages).values()].sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9) || b.pages.size - a.pages.size);
    const top = issues[0];
    out.push({
      key: g.key,
      label: g.key === "__root__" ? "/" : (g.maxDepth > 1 ? `/${g.key}/*` : `/${g.key}`),
      pages: g.pages.length,
      avgScore: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
      worstScore: Math.min(...scores),
      topIssue: top ? { severity: top.severity, sample: top.sample, pages: top.pages.size } : null,
    });
  }
  return out.sort((a, b) => b.pages - a.pages || a.avgScore - b.avgScore);
}

function buildOrigins(assetsByOrigin) {
  const out = [];
  for (const [origin, assets] of assetsByOrigin.entries()) {
    const robots = analyzeRobots(assets.robotsTxt);
    const llms = assets.llmsTxt ? validateLlmsTxt(assets.llmsTxt) : { present: false, valid: false, title: "", links: 0, issues: ["No /llms.txt file found."] };
    out.push({
      origin,
      robots: {
        present: robots.present,
        url: origin + "/robots.txt",
        groups: robots.groups,
        sitemaps: robots.sitemaps,
        summary: robots.summary,
        bots: robots.bots.map((b) => ({ name: b.name, operator: b.operator, purpose: b.purpose, tier: b.tier, status: b.status, group: b.group })),
      },
      llms: {
        present: !!llms.present,
        valid: !!llms.valid,
        url: origin + "/llms.txt",
        title: llms.title || "",
        links: llms.links || 0,
        issues: llms.issues || [],
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Batch runner
// ---------------------------------------------------------------------------

/**
 * Run a polite batch audit. Options:
 * { rawUrls, sameHost, cap, delayMs, deep, shots, timeoutMs, source:{type,value}, sitemapMeta,
 *   license:{tier,label}, gateRequested, gateOpts, onProgress, log }
 * Returns { summary, reports, gates }.
 */
export async function runBatch(options = {}) {
  const {
    rawUrls = [], sameHost = null, cap = 3, deep = false, shots = true,
    timeoutMs = BATCH_DEFAULTS.timeoutMs, source = { type: "urls", value: "" }, sitemapMeta = null,
    license = { tier: "free", label: "Free" }, gateRequested = false, gateOpts = {},
    onProgress = null, onResult = null, log = () => {},
  } = options;
  const delayMs = Math.max(BATCH_DEFAULTS.minDelayMs, Number.isFinite(Number(options.delayMs)) ? Number(options.delayMs) : BATCH_DEFAULTS.delayMs);

  const skipped = [];
  const skip = (url, reason) => skipped.push({ url: String(url || "").slice(0, 300), reason });
  const expectedHost = sameHost ? hostKey(sameHost) : null;

  const eligible = [];
  const seen = new Set();
  for (const raw of rawUrls) {
    const h = hygieneUrl(raw);
    if (!h.ok) { skip(raw, h.reason); continue; }
    if (expectedHost) {
      const host = hostKey(new URL(h.url).hostname);
      if (host !== expectedHost) { skip(h.url, "different-host"); continue; }
    }
    const key = dedupeKey(h.url);
    if (seen.has(key)) { skip(h.url, "duplicate"); continue; }
    seen.add(key);
    eligible.push(h.url);
  }

  // robots.txt + llms.txt once per origin.
  const assetsByOrigin = new Map();
  for (const href of eligible) {
    const origin = new URL(href).origin;
    if (!assetsByOrigin.has(origin)) assetsByOrigin.set(origin, await fetchSiteAssets(origin));
  }

  const allowed = [];
  for (const href of eligible) {
    const origin = new URL(href).origin;
    const assets = assetsByOrigin.get(origin);
    const parsed = parseRobots((assets && assets.robotsTxt) || "");
    const group = selectRobotsGroup(parsed.groups, UA_TOKEN);
    const u = new URL(href);
    if (!isPathAllowed(group, u.pathname + u.search)) { skip(href, "robots-disallowed"); continue; }
    allowed.push(href);
  }

  const selected = roundRobin(allowed, Math.max(1, cap));
  const selectedSet = new Set(selected);
  for (const href of allowed) if (!selectedSet.has(href)) skip(href, "over-cap");

  const entries = [];
  const reports = [];
  const gates = [];
  for (let i = 0; i < selected.length; i++) {
    const url = selected[i];
    if (i > 0) await sleep(delayMs);
    if (onProgress) onProgress({ index: i, total: selected.length, url });
    const origin = new URL(url).origin;
    try {
      const report = await auditUrl(url, { deep, shots, outDir: null, timeoutMs, siteAssets: assetsByOrigin.get(origin) });
      const entry = summarizeReport(report, url);
      entries.push(entry);
      reports.push(report);
      if (gateRequested) gates.push({ url: entry.url, requestedUrl: url, ...evaluateGate(report, gateOpts) });
      if (onResult) onResult(entry, i, selected.length);
    } catch (e) {
      const msg = String((e && e.message) || e);
      const entry = {
        requestedUrl: url, url, title: "", status: 0, error: msg, score: null, grade: "-",
        scores: { overall: null, geo: null, scripts: null, meta: null }, words: 0,
        jsonLd: { present: false, types: [], valid: false, errors: 0 }, canonical: null, canonicalOk: false,
        vendors: [], findings: [], topFixes: [`Fetch failed: ${msg}`],
      };
      entries.push(entry);
      if (gateRequested) gates.push({ url, requestedUrl: url, passed: false, gated: true, score: null, grade: "-", counts: { high: 0, medium: 0, low: 0, info: 0 }, thresholds: [], reasons: [`fetch failed: ${msg}`], error: true });
      if (onResult) onResult(entry, i, selected.length);
      log(`FAILED ${url}: ${msg}`);
    }
  }

  const ok = entries.filter((e) => !e.error);
  const failed = entries.filter((e) => e.error);
  const scores = ok.map((e) => e.score);
  const avgScore = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const worstEntry = ok.slice().sort((a, b) => a.score - b.score)[0] || null;
  const bestEntry = ok.slice().sort((a, b) => b.score - a.score)[0] || null;
  const vendorSet = new Set();
  for (const e of ok) for (const v of e.vendors) vendorSet.add(v);
  const uniqueVendors = [...vendorSet].sort((a, b) => a.localeCompare(b));
  const skippedByReason = {};
  for (const s of skipped) skippedByReason[s.reason] = (skippedByReason[s.reason] || 0) + 1;

  let gate = null;
  if (gateRequested) {
    const failedGates = gates.filter((g) => !g.passed);
    gate = {
      passed: failedGates.length === 0 && failed.length === 0 && selected.length > 0,
      gated: gates.some((g) => g.gated),
      thresholds: (gates[0] && gates[0].thresholds) || [],
      pages: selected.length,
      passedPages: gates.filter((g) => g.passed).length,
      failedPages: failedGates.length,
      errorPages: failed.length,
      failures: failedGates.map((g) => ({ url: g.requestedUrl || g.url, reasons: g.reasons || [] })),
    };
  }

  const summary = {
    kind: "pagebench-batch",
    product: "PageBench",
    version: "0.1.0",
    generatedAt: new Date().toISOString(),
    source: { type: source.type, value: source.value, ...(sitemapMeta || {}) },
    mode: deep ? "raw+deep-cdp" : "raw-html",
    license: { tier: license.tier || "free", label: license.label || "Free" },
    caps: { requestedCap: cap, discovered: rawUrls.length, eligible: eligible.length, allowed: allowed.length, selected: selected.length },
    totals: {
      discovered: rawUrls.length,
      eligible: eligible.length,
      allowed: allowed.length,
      audited: ok.length,
      errors: failed.length,
      skipped: skipped.length,
      skippedByReason,
      overCap: skippedByReason["over-cap"] || 0,
      avgScore,
      worst: worstEntry ? { url: worstEntry.url, score: worstEntry.score, grade: worstEntry.grade } : null,
      best: bestEntry ? { url: bestEntry.url, score: bestEntry.score, grade: bestEntry.grade } : null,
      uniqueVendors,
      jsonLdPages: ok.filter((e) => e.jsonLd.present).length,
      jsonLdValidPages: ok.filter((e) => e.jsonLd.valid).length,
      canonicalPages: ok.filter((e) => e.canonical).length,
      canonicalOkPages: ok.filter((e) => e.canonicalOk).length,
      totalWords: ok.reduce((n, e) => n + (e.words || 0), 0),
    },
    origins: buildOrigins(assetsByOrigin),
    clusters: buildClusters(entries),
    recurring: buildRecurring(entries, ok.length),
    pages: entries,
    skipped: skipped.slice(0, 50),
    skippedTotal: skipped.length,
    gate,
  };
  return { summary, reports, gates };
}
