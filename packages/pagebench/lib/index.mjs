/**
 * PageBench Agent-Readiness Index - hash-pinned ruleset, deterministic scoring, content-addressed
 * snapshots and certificate verification. Zero dependencies; Node >= 20.
 *
 * Formal mechanism (ADR-007 Architecture 1):
 *   h_R  = SHA256(canonicalJson(ruleset))                                (ruleset commitment)
 *   m_i  = dimension scores in [0,100] from the analyzer, w_i in [0,1], SUM(w_i) = 1
 *   S    = round(scale * SUM_i w_i * m_i / 100)  = round(0.42*geo + 0.33*scripts + 0.25*meta)
 *   cid  = contentId(snapshot)                                           (snapshot commitment)
 *   C    = Sign_Ed25519(payload{ subject, S, rank, epoch, h_R, snapshot.cid, issuedAt, expiresAt })
 *
 * Verification is arithmetic anyone can repeat: re-hash the snapshot, check h_R, recompute S,
 * then check the Ed25519 signature over the canonical payload. No server, account or API key.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  canonicalJson, sha256Hex, contentId, createCertificate, verifyCertificate,
  renderBadgeSvg, DEFAULT_CERT_TTL_DAYS,
} from "./certificate.mjs";

export const SNAPSHOT_SCHEMA = "pagebench-index/snapshot/v1";
export const RULESET_SCHEMA = "pagebench-index/ruleset/v1";
export const RULESET_ID = "pagebench-agent-readiness";
export const RULESET_VERSION = "1.0.0";

const ENGINE_SOURCE_FILES = ["analyzer.mjs", "geo.mjs", "html.mjs", "vendors.mjs", "bytes.mjs"];

/** Commitment to the exact scoring engine sources (CRLF-normalized), so h_R binds code + weights. */
export function computeEngineHash(libDir = fileURLToPath(new URL(".", import.meta.url))) {
  const parts = [];
  for (const name of [...ENGINE_SOURCE_FILES].sort()) {
    const text = fs.readFileSync(libDir + name, "utf8").replace(/\r\n/g, "\n");
    parts.push(`${name}\n${text}`);
  }
  return `sha256:${sha256Hex(Buffer.from(parts.join("\n"), "utf8"))}`;
}

/**
 * Build the ruleset descriptor. Weights match analyzer.analyzePage's overall score exactly:
 * geo 0.42, scripts 0.33, meta 0.25. Grade bands match report.mjs.
 */
export function createIndexRuleset(overrides = {}) {
  const base = {
    schema: RULESET_SCHEMA,
    id: RULESET_ID,
    version: RULESET_VERSION,
    name: "PageBench Agent-Readiness Index",
    scale: 100,
    weights: { geo: 0.42, scripts: 0.33, meta: 0.25 },
    dimensions: {
      geo: "AI-search readiness (analyzeGeo): robots.txt AI-crawler access 20, llms.txt 12, JSON-LD validity 28, raw-HTML SSR parity 25, meta 15.",
      scripts: "Script weight & vendor sprawl (analyzeScripts): render-blocking scripts, third-party hosts, external tag count, inline JS size, vendor overlap.",
      meta: "Metadata hygiene (analyzeMeta): title, description, single H1, viewport, lang, canonical, Open Graph, image dimensions/alt, noindex.",
    },
    gradeBands: { A: 85, B: 70, C: 55, D: 40 },
    certificateTtlDays: DEFAULT_CERT_TTL_DAYS,
    engine: { product: "PageBench", version: "0.1.0", sources: [...ENGINE_SOURCE_FILES].sort(), engineHash: computeEngineHash() },
    scoring: "S = round(scale * sum_i w_i * m_i / 100) with dimension scores m_i in [0,100]; ties broken by slug ascending.",
  };
  return { ...base, ...overrides };
}

export const INDEX_RULESET = Object.freeze(createIndexRuleset());

/** h_R: "sha256:<hex>" over canonicalJson(ruleset). */
export function rulesetHash(ruleset = INDEX_RULESET) {
  return `sha256:${sha256Hex(Buffer.from(canonicalJson(ruleset), "utf8"))}`;
}

const DIMENSION_KEYS = ["geo", "scripts", "meta"];

function validDimension(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
}

/** Deterministic index score from dimension scores (0-100 each). */
export function scoreFromDimensions(dimensions, ruleset = INDEX_RULESET) {
  if (!dimensions || typeof dimensions !== "object") throw new Error("dimensions object required");
  let sum = 0;
  for (const key of DIMENSION_KEYS) {
    const value = dimensions[key];
    if (!validDimension(value)) throw new Error(`dimension ${key} must be a number in [0,100]`);
    sum += Number(ruleset.weights[key]) * value;
  }
  const raw = Math.round((Number(ruleset.scale) || 100) * (sum / 100));
  return Math.max(0, Math.min(Number(ruleset.scale) || 100, raw));
}

/** Grade letter from the ruleset's frozen grade bands (A >= 85, B >= 70, C >= 55, D >= 40, else F). */
export function gradeForScore(score, ruleset = INDEX_RULESET) {
  const bands = Object.entries(ruleset.gradeBands || {}).sort((a, b) => b[1] - a[1]);
  for (const [letter, min] of bands) if (score >= Number(min)) return letter;
  return "F";
}

export function dimensionsFromReport(report) {
  return { geo: report.scores.geo, scripts: report.scores.scripts, meta: report.scores.meta };
}

function topFindings(list, limit = 8) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map((f) => ({ severity: String(f.severity || "info"), msg: String(f.msg || "") }));
}

/**
 * Extract the compact, deterministic measurement snapshot that a score is computed from.
 * `report` is an analyzer.analyzePage() object; `html` is the exact HTML text that was analyzed.
 */
export function snapshotFromReport({ report, html, seed, ruleset = INDEX_RULESET }) {
  if (!report || typeof report !== "object") throw new Error("report object required");
  if (typeof html !== "string") throw new Error("html string required");
  const dimensions = dimensionsFromReport(report);
  const score = scoreFromDimensions(dimensions, ruleset);
  const grade = gradeForScore(score, ruleset);
  const geo = report.geo || {};
  const scripts = report.scripts || {};
  const meta = report.meta || {};
  const robots = geo.robots || {};
  const llms = geo.llms || {};
  const jsonld = geo.jsonld || {};
  const ssr = geo.ssr || {};
  const counts = scripts.counts || {};
  const metaDetail = meta.detail || {};
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    subject: {
      slug: String(seed.slug),
      domain: String(seed.domain || new URL(seed.url).hostname),
      url: String(seed.url),
      finalUrl: String(report.finalUrl || report.url || seed.url),
      httpStatus: Number(report.httpStatus || report.status || 200),
    },
    capturedAt: String(report.fetchedAt || new Date().toISOString()),
    ruleset: { id: String(ruleset.id), version: String(ruleset.version), hash: rulesetHash(ruleset) },
    html: { sha256: `sha256:${sha256Hex(Buffer.from(html, "utf8"))}`, bytes: Buffer.byteLength(html, "utf8") },
    dimensions,
    score,
    grade,
    evidence: {
      title: String(report.title || meta.title || ""),
      geo: {
        robotsPresent: !!robots.present,
        robotsSitemaps: Array.isArray(robots.sitemaps) ? robots.sitemaps.length : 0,
        robotsSummary: {
          answerBlocked: (robots.summary && robots.summary.answerBlocked) || [],
          answerPartial: (robots.summary && robots.summary.answerPartial) || [],
          trainingBlockedCount: ((robots.summary && robots.summary.trainingBlocked) || []).length,
          aiBlockedTotal: Number((robots.summary && robots.summary.aiBlockedTotal) || 0),
        },
        llms: { present: !!llms.present, valid: !!llms.valid, score: Number(llms.score || 0), links: Number(llms.links || 0), issues: Array.isArray(llms.issues) ? llms.issues.length : 0 },
        jsonld: { present: !!jsonld.present, valid: !!jsonld.valid, blocks: Array.isArray(jsonld.blocks) ? jsonld.blocks.length : 0, types: Array.isArray(jsonld.types) ? jsonld.types.slice(0, 12) : [], invalidCount: Number(jsonld.invalidCount || 0), errors: Array.isArray(jsonld.errors) ? jsonld.errors.length : 0 },
        ssr: { rawWords: Number(ssr.rawWords || 0), renderedWords: Number(ssr.renderedWords || 0), parity: ssr.parity === null || ssr.parity === undefined ? null : Number(ssr.parity), verdict: String(ssr.verdict || "unknown"), csrHints: Array.isArray(ssr.csrHints) ? ssr.csrHints.slice(0, 3) : [] },
        findings: topFindings(geo.findings),
      },
      scripts: {
        counts: { total: Number(counts.total || 0), external: Number(counts.external || 0), inline: Number(counts.inline || 0), blocking: Number(counts.blocking || 0), inlineKB: Number(counts.inlineKB || 0), duplicateTags: Number(counts.duplicateTags || 0), module: Number(counts.module || 0), async: Number(counts.async || 0), defer: Number(counts.defer || 0) },
        thirdPartyHosts: Array.isArray(scripts.thirdPartyHosts) ? scripts.thirdPartyHosts.length : 0,
        thirdPartyTop: Array.isArray(scripts.thirdPartyHosts) ? scripts.thirdPartyHosts.slice(0, 6).map((h) => ({ host: String(h.host), scripts: Number(h.scripts || 0) })) : [],
        vendors: Array.isArray(scripts.vendors) ? scripts.vendors.slice(0, 20).map((v) => String(v.vendor)) : [],
        overlaps: Array.isArray(scripts.overlaps) ? scripts.overlaps.length : 0,
        findings: topFindings(scripts.findings),
      },
      meta: {
        titleLength: Number(metaDetail.titleLength || (meta.title || "").trim().length),
        descriptionPresent: !!(meta.description && String(meta.description).trim()),
        descriptionLength: Number(metaDetail.descriptionLength || (meta.description || "").trim().length),
        h1Count: Array.isArray(meta.h1s) ? meta.h1s.length : 0,
        wordCount: Number(meta.wordCount || 0),
        totalImages: Number(meta.totalImages || 0),
        missingDimensions: Number(meta.missingDimensions || 0),
        missingAlt: Number(meta.missingAlt || 0),
        lang: String(meta.lang || ""),
        canonicalPresent: !!meta.canonical,
        viewportPresent: !!meta.viewport,
        noindex: !!metaDetail.noindex,
        findings: topFindings(metaDetail.findings),
      },
    },
  };
  return { snapshot, cid: contentId(snapshot) };
}

/**
 * Offline verification of a snapshot: re-hash (cid), check ruleset commitment, recompute S and grade.
 * Returns { ok, reasons, cid, score, grade }.
 */
export function verifySnapshot(snapshot, options = {}) {
  const { ruleset = INDEX_RULESET, expectedCid = null } = options;
  const reasons = [];
  const cid = snapshot && typeof snapshot === "object" ? contentId(snapshot) : null;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { ok: false, reasons: ["snapshot is not a JSON object"], cid: null, score: null, grade: null };
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) reasons.push(`unsupported snapshot schema: ${String(snapshot.schema || "")}`);
  if (expectedCid && cid !== expectedCid) reasons.push("snapshot content id does not match expected cid");
  const expectedHr = rulesetHash(ruleset);
  if (!snapshot.ruleset || snapshot.ruleset.hash !== expectedHr) reasons.push("snapshot ruleset hash does not match ruleset");
  else if (snapshot.ruleset.id !== ruleset.id || snapshot.ruleset.version !== ruleset.version) reasons.push("snapshot ruleset id/version does not match ruleset");
  if (!snapshot.html || !/^sha256:[0-9a-f]{64}$/.test(String(snapshot.html.sha256 || ""))) reasons.push("snapshot.html.sha256 missing or malformed");
  let score = null;
  let grade = null;
  const dims = snapshot.dimensions;
  if (!dims || typeof dims !== "object" || !DIMENSION_KEYS.every((k) => validDimension(dims[k]))) {
    reasons.push("snapshot.dimensions must contain geo, scripts and meta in [0,100]");
  } else {
    score = scoreFromDimensions(dims, ruleset);
    grade = gradeForScore(score, ruleset);
    if (snapshot.score !== score) reasons.push(`snapshot.score ${String(snapshot.score)} does not equal recomputed score ${score}`);
    if (snapshot.grade !== grade) reasons.push(`snapshot.grade ${String(snapshot.grade)} does not equal recomputed grade ${grade}`);
  }
  return { ok: reasons.length === 0, reasons, cid, score, grade };
}

/** Deterministic ranking: score desc, slug asc; returns [{ slug, score, rank, rankedCount }]. */
export function rankScored(scored) {
  const clean = (Array.isArray(scored) ? scored : [])
    .filter((s) => s && typeof s.slug === "string" && Number.isFinite(s.score))
    .map((s) => ({ slug: s.slug, score: Math.round(s.score) }));
  clean.sort((a, b) => (b.score - a.score) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const rankedCount = clean.length;
  return clean.map((s, i) => ({ slug: s.slug, score: s.score, rank: i + 1, rankedCount }));
}

/** Build the signed-certificate payload for one ranked site at an epoch. */
export function buildCertificatePayload(options) {
  const {
    epoch, subject, score, grade, rank, rankedCount, ruleset = INDEX_RULESET,
    snapshotCid, htmlSha256, issuedAt = new Date().toISOString(), ttlDays = ruleset.certificateTtlDays || DEFAULT_CERT_TTL_DAYS, issuer = "PageBench",
  } = options || {};
  const issuedMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedMs)) throw new Error("issuedAt must be an ISO timestamp");
  const ttl = Number(ttlDays);
  if (!Number.isFinite(ttl) || ttl <= 0) throw new Error("ttlDays must be positive");
  return {
    issuer: String(issuer),
    claim: "Agent-Readiness Index certificate",
    epoch: Number(epoch),
    subject: { slug: String(subject.slug), domain: String(subject.domain), url: String(subject.url) },
    score: Number(score),
    grade: String(grade),
    rank: Number(rank),
    rankedCount: Number(rankedCount),
    ruleset: { id: String(ruleset.id), version: String(ruleset.version), hash: rulesetHash(ruleset) },
    snapshot: { cid: String(snapshotCid), htmlSha256: String(htmlSha256) },
    issuedAt: new Date(issuedMs).toISOString(),
    expiresAt: new Date(issuedMs + ttl * 86400000).toISOString(),
  };
}

/** Create the signed envelope for a payload (re-exported convenience). */
export function signIndexCertificate(payload, privateKeyPem) {
  return createCertificate({ payload, privateKeyPem });
}

/**
 * Full verification of an index certificate against its snapshot and issuer public key:
 * signature, expiry policy, snapshot cid, ruleset hash, recomputed score/grade and bindings.
 * Returns { ok, reasons, payload, expired, cid }.
 */
export function verifyIndexCertificate(options = {}) {
  const { certificate, snapshot, publicKeyPem, ruleset = INDEX_RULESET, now = new Date(), requireUnexpired = true } = options || {};
  const base = verifyCertificate(certificate, publicKeyPem, { now, requireUnexpired });
  const reasons = [...base.reasons];
  const payload = base.payload;
  let cid = null;
  if (payload) {
    if (!snapshot || typeof snapshot !== "object") {
      reasons.push("snapshot is required to verify an index certificate");
    } else {
      cid = contentId(snapshot);
      const expectedCid = payload.snapshot && payload.snapshot.cid;
      const snap = verifySnapshot(snapshot, { ruleset, expectedCid });
      for (const r of snap.reasons) reasons.push(`snapshot: ${r}`);
      if (snap.score !== null && payload.score !== snap.score) reasons.push(`payload.score ${String(payload.score)} does not equal snapshot score ${String(snap.score)}`);
      if (snap.grade !== null && payload.grade !== snap.grade) reasons.push(`payload.grade ${String(payload.grade)} does not equal snapshot grade ${String(snap.grade)}`);
      if (payload.ruleset) {
        if (rulesetHash(ruleset) !== payload.ruleset.hash) reasons.push("payload.ruleset.hash does not match the supplied ruleset");
        if (payload.ruleset.id !== ruleset.id || payload.ruleset.version !== ruleset.version) reasons.push("payload.ruleset id/version does not match the supplied ruleset");
      }
      if (snapshot.html && payload.snapshot && payload.snapshot.htmlSha256 !== snapshot.html.sha256) reasons.push("payload.snapshot.htmlSha256 does not match snapshot.html.sha256");
      if (snapshot.subject && payload.subject) {
        if (snapshot.subject.slug !== payload.subject.slug) reasons.push("payload.subject.slug does not match snapshot subject");
        if (snapshot.subject.domain !== payload.subject.domain) reasons.push("payload.subject.domain does not match snapshot subject");
        if (snapshot.subject.url !== payload.subject.url) reasons.push("payload.subject.url does not match snapshot subject");
      }
    }
  }
  return { ok: reasons.length === 0, reasons, payload, expired: base.expired, cid };
}

/**
 * Epoch hash chain link: H_t = SHA256(epoch, prev, seedsHash, rulesetHash, resultsHash, generatedAt).
 */
export function computeEpochHash({ epoch, prevEpochHash = null, seedsHash, rulesetHash: rh, resultsHash, generatedAt }) {
  const body = { epoch: Number(epoch), prevEpochHash: prevEpochHash || null, seedsHash: String(seedsHash), rulesetHash: String(rh), resultsHash: String(resultsHash), generatedAt: String(generatedAt) };
  return { body, hash: `sha256:${sha256Hex(Buffer.from(canonicalJson(body), "utf8"))}` };
}

export { renderBadgeSvg, badgeColor } from "./certificate.mjs";
export { contentId, canonicalJson, sha256Hex, createCertificate, verifyCertificate, generateIssuerKeyPair, publicKeyFromPrivate, publicKeyId, certificateToJson } from "./certificate.mjs";
