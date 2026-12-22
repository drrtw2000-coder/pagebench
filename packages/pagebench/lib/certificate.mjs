/**
 * PageBench index certificates - zero-dependency Ed25519 attestations, Node >= 20.
 *
 * A certificate is an envelope:
 *   { schema, payload, signature: { alg: "Ed25519", keyId, value } }
 * where `value` is the base64url Ed25519 signature over canonicalJson({ schema, payload }).
 *
 * The payload binds a public claim (a site's Agent-Readiness score and rank at an epoch) to
 * hash-pinned evidence: the ruleset hash h_R and a content-addressed snapshot cid. Certificates
 * carry an expiry (issuedAt + TTL) so a badge is always a *renewable* claim, never a lifetime title.
 *
 * Nothing here performs I/O or network calls; scripts and tests pass keys in explicitly.
 */
import crypto from "node:crypto";

export const CERTIFICATE_SCHEMA = "pagebench-index/certificate/v1";
export const CERTIFICATE_ALG = "Ed25519";
export const DEFAULT_CERT_TTL_DAYS = 30;
export const MAX_CERT_TTL_DAYS = 90;
const DAY_MS = 86400 * 1000;

/** SHA-256 hex digest of a string or Buffer (UTF-8 for strings). */
export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sortForCanonical(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortForCanonical);
  // Null-prototype object: a JSON key literally named "__proto__" must stay an own
  // enumerable property instead of mutating the prototype and vanishing from the digest.
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v === undefined || typeof v === "function") continue;
    out[key] = sortForCanonical(v);
  }
  return out;
}

/** Deterministic JSON: object keys sorted recursively, no incidental whitespace. */
export function canonicalJson(value) {
  return JSON.stringify(sortForCanonical(value));
}

/** Content address of a JSON value: "sha256:<hex>" over canonicalJson(value). */
export function contentId(value) {
  return `sha256:${sha256Hex(Buffer.from(canonicalJson(value), "utf8"))}`;
}

/** Stable identifier for an Ed25519 public key PEM: "sha256:<hex>" over its normalized text. */
export function publicKeyId(publicKeyPem) {
  const normalized = String(publicKeyPem || "").replace(/\r\n/g, "\n").trim() + "\n";
  return `sha256:${sha256Hex(Buffer.from(normalized, "utf8"))}`;
}

export function publicKeyFromPrivate(privateKeyPem) {
  const priv = crypto.createPrivateKey(privateKeyPem);
  const pub = crypto.createPublicKey(priv);
  return pub.export({ type: "spki", format: "pem" }).toString();
}

export function generateIssuerKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { publicKeyPem, privateKeyPem, keyId: publicKeyId(publicKeyPem) };
}

function signingInput(schema, payload) {
  return Buffer.from(canonicalJson({ schema, payload }), "utf8");
}

/** Sign a payload and return the certificate envelope. Throws on invalid keys/arguments. */
export function createCertificate({ payload, privateKeyPem, schema = CERTIFICATE_SCHEMA }) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("certificate payload must be a JSON object");
  if (!privateKeyPem) throw new Error("privateKeyPem is required");
  let keyObj;
  try { keyObj = crypto.createPrivateKey(privateKeyPem); } catch (e) { throw new Error(`Invalid private key PEM: ${e.message}`); }
  if (keyObj.asymmetricKeyType !== "ed25519") throw new Error(`private key must be Ed25519 (got ${String(keyObj.asymmetricKeyType || "unknown")})`);
  const pubPem = crypto.createPublicKey(keyObj).export({ type: "spki", format: "pem" }).toString();
  const sig = crypto.sign(null, signingInput(schema, payload), keyObj);
  return {
    schema,
    payload,
    signature: { alg: CERTIFICATE_ALG, keyId: publicKeyId(pubPem), value: Buffer.from(sig).toString("base64url") },
  };
}

function parseTime(value) {
  const ms = Date.parse(String(value || ""));
  return Number.isFinite(ms) ? ms : NaN;
}

function isSha256Ref(value) {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

/**
 * Verify a certificate envelope against an Ed25519 public key PEM.
 * Never throws. Returns { ok, reasons, payload, expired, keyId, expiresAt }.
 * `requireUnexpired` defaults to true (a stale certificate is not ok); pass false only to
 * audit a historical certificate, which still reports `expired: true`.
 */
export function verifyCertificate(cert, publicKeyPem, options = {}) {
  const { now = new Date(), requireUnexpired = true, maxTtlDays = MAX_CERT_TTL_DAYS } = options;
  const reasons = [];
  const fail = () => ({ ok: false, reasons, payload: cert && typeof cert === "object" ? cert.payload || null : null, expired: null, keyId: null, expiresAt: null });
  if (!cert || typeof cert !== "object" || Array.isArray(cert)) { reasons.push("certificate is not a JSON object"); return fail(); }
  if (cert.schema !== CERTIFICATE_SCHEMA) reasons.push(`unsupported schema: ${String(cert.schema || "")}`);
  const payload = cert.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) { reasons.push("missing payload"); return fail(); }
  const sig = cert.signature;
  if (!sig || typeof sig !== "object") { reasons.push("missing signature"); return fail(); }
  if (sig.alg !== CERTIFICATE_ALG) reasons.push(`unsupported signature algorithm: ${String(sig.alg || "")}`);
  const sigFormatOk = typeof sig.value === "string" && /^[A-Za-z0-9_-]{86}$/.test(sig.value);
  if (!sigFormatOk) reasons.push("missing or malformed signature value (expected 64-byte base64url)");

  let pubKey = null;
  let expectedKeyId = null;
  try {
    const pub = crypto.createPublicKey(publicKeyPem);
    if (pub.asymmetricKeyType !== "ed25519") {
      reasons.push(`public key must be Ed25519 (got ${String(pub.asymmetricKeyType || "unknown")})`);
    } else {
      pubKey = pub;
      expectedKeyId = publicKeyId(pub.export({ type: "spki", format: "pem" }).toString());
    }
  } catch (e) {
    reasons.push("invalid public key PEM");
  }
  if (expectedKeyId && sig.keyId !== expectedKeyId) reasons.push("signature keyId missing or does not match public key");
  if (sigFormatOk && pubKey) {
    let sigOk = false;
    try {
      const raw = Buffer.from(sig.value, "base64url");
      sigOk = raw.length === 64 && raw.toString("base64url") === sig.value && crypto.verify(null, signingInput(cert.schema, payload), pubKey, raw);
    } catch { sigOk = false; }
    if (!sigOk) reasons.push("signature verification failed");
  }

  // Structural payload checks.
  if (typeof payload.issuer !== "string" || !payload.issuer.trim()) reasons.push("payload.issuer missing");
  if (!Number.isInteger(payload.epoch) || payload.epoch < 0) reasons.push("payload.epoch must be a non-negative integer");
  const subject = payload.subject;
  if (!subject || typeof subject !== "object" || typeof subject.slug !== "string" || !subject.slug || typeof subject.domain !== "string" || !subject.domain || typeof subject.url !== "string" || !subject.url) {
    reasons.push("payload.subject requires slug, domain and url");
  }
  if (!Number.isInteger(payload.score) || payload.score < 0 || payload.score > 100) reasons.push("payload.score must be an integer 0-100");
  if (typeof payload.grade !== "string" || !payload.grade) reasons.push("payload.grade missing");
  if (!Number.isInteger(payload.rank) || payload.rank < 1) reasons.push("payload.rank must be a positive integer");
  if (!Number.isInteger(payload.rankedCount) || payload.rankedCount < 1 || (Number.isInteger(payload.rank) && payload.rank > payload.rankedCount)) reasons.push("payload.rankedCount is inconsistent");
  if (!payload.ruleset || typeof payload.ruleset !== "object" || typeof payload.ruleset.id !== "string" || typeof payload.ruleset.version !== "string" || !payload.ruleset.id || !payload.ruleset.version || !isSha256Ref(payload.ruleset.hash)) {
    reasons.push("payload.ruleset requires id, version and sha256 hash");
  }
  if (!payload.snapshot || typeof payload.snapshot !== "object" || !isSha256Ref(payload.snapshot.cid) || !isSha256Ref(payload.snapshot.htmlSha256)) {
    reasons.push("payload.snapshot requires cid and htmlSha256 content references");
  }
  const issuedMs = parseTime(payload.issuedAt);
  const expiresMs = parseTime(payload.expiresAt);
  if (!Number.isFinite(issuedMs)) reasons.push("payload.issuedAt is not a valid timestamp");
  if (!Number.isFinite(expiresMs)) reasons.push("payload.expiresAt is not a valid timestamp");
  let expired = null;
  if (Number.isFinite(issuedMs) && Number.isFinite(expiresMs)) {
    const ttlDays = (expiresMs - issuedMs) / DAY_MS;
    if (expiresMs <= issuedMs) reasons.push("expiresAt must be after issuedAt");
    if (ttlDays > maxTtlDays + 1e-6) reasons.push(`certificate TTL ${ttlDays.toFixed(2)}d exceeds maximum ${maxTtlDays}d`);
    const nowMs = now instanceof Date ? now.getTime() : typeof now === "number" ? now : typeof now === "string" ? Date.parse(now) : NaN;
    if (!Number.isFinite(nowMs)) {
      reasons.push("verification time (options.now) is not a valid timestamp");
    } else {
      if (issuedMs > nowMs + 5 * 60 * 1000) reasons.push("certificate issuedAt is in the future");
      expired = expiresMs <= nowMs;
      if (requireUnexpired && expired) reasons.push(`certificate expired at ${new Date(expiresMs).toISOString()}`);
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    payload,
    expired,
    keyId: expectedKeyId,
    expiresAt: Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null,
  };
}

/** Pretty, deterministic JSON for a certificate file (trailing newline). */
export function certificateToJson(cert) {
  return JSON.stringify(cert, null, 2) + "\n";
}

const GRADE_COLORS = { A: "#16a34a", B: "#65a30d", C: "#d97706", D: "#ea580c", F: "#dc2626" };
const xmlEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));

export function badgeColor(grade) {
  return GRADE_COLORS[String(grade || "").toUpperCase()] || "#475569";
}

/**
 * Embeddable, self-contained SVG badge for a certified site. No external fonts or images.
 * Every badge prints the epoch and expiry so an expired claim is visibly stale.
 */
export function renderBadgeSvg(options = {}) {
  const {
    label = "AGENT-READY INDEX",
    site = "",
    score = 0,
    grade = "F",
    epoch = 0,
    expires = "",
    verifyUrl = "",
  } = options;
  const s = Math.max(0, Math.min(100, Math.round(Number(score) || 0)));
  const g = String(grade || "F").toUpperCase().slice(0, 1);
  const accent = badgeColor(g);
  const exp = String(expires || "").slice(0, 10);
  // Only http(s) or relative links may be emitted; reject javascript:/data: etc. and control chars.
  const rawVerifyUrl = String(verifyUrl || "").trim();
  const safeVerifyUrl = rawVerifyUrl && !/[\u0000-\u001f\u007f\s]/.test(rawVerifyUrl) && /^(https?:\/\/|\/|\.\.?\/|#)/i.test(rawVerifyUrl) ? rawVerifyUrl : "";
  const width = 320;
  const height = 68;
  const inner = [
    `<rect x="0" y="0" width="${width}" height="${height}" rx="10" fill="#0f172a"/>`,
    `<rect x="0" y="0" width="6" height="${height}" rx="3" fill="${accent}"/>`,
    `<text x="20" y="26" font-family="ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif" font-size="10" font-weight="700" letter-spacing="1.4" fill="#94a3b8">${xmlEsc(label)}</text>`,
    `<text x="20" y="50" font-family="ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif" font-size="14" font-weight="600" fill="#e2e8f0">${xmlEsc(site)}</text>`,
    `<rect x="236" y="14" width="68" height="40" rx="8" fill="${accent}"/>`,
    `<text x="270" y="41" text-anchor="middle" font-family="ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif" font-size="22" font-weight="800" fill="#ffffff">${s}</text>`,
    `<text x="20" y="61" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="9" fill="#64748b">grade ${xmlEsc(g)} &middot; epoch ${xmlEsc(epoch)}${exp ? ` &middot; expires ${xmlEsc(exp)}` : ""}</text>`,
  ].join("");
  const innerHtml = safeVerifyUrl ? `<a href="${xmlEsc(safeVerifyUrl)}" target="_blank" rel="noopener">${inner}</a>` : inner;
  const title = `Agent-Readiness Index: ${site} scored ${s} (grade ${g}), epoch ${epoch}${exp ? `, expires ${exp}` : ""}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${xmlEsc(title)}"><title>${xmlEsc(title)}</title>${innerHtml}</svg>\n`;
}
