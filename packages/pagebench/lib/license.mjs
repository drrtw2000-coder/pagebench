/**
 * PageBench Pro license validation — zero-dependency, Node >= 20.
 *
 * Two key formats are accepted:
 *
 *  1. Offline signed key:  PB1.<base64url(payload JSON)>.<base64url(Ed25519 signature)>
 *     Verified locally with the embedded Ed25519 public key (PAGEBENCH_LICENSE_PUBLIC_KEY overrides).
 *     The private signing key NEVER ships in this repo. The owner generates a keypair once with
 *     `pagebench license keygen`, pastes the public key below, and signs buyer keys with
 *     `pagebench license sign --tier=founder --sub=<buyer>` using the private key kept offline.
 *
 *  2. Merchant-of-record key (Polar.sh / Dodo Payments): any other key string. It is validated
 *     online against the public license-validation endpoint (defaults to PageBench's Polar org;
 *     POST { key, organization_id? } -> { valid, tier?, expiresAt? } or Polar's
 *     { status: "granted", key, display_key, benefit_id, expires_at, ... }) and cached locally
 *     for 7 days so short offline runs keep working. Polar's response does not carry the product
 *     or tier, so the tier is inferred from benefit_id, then the key prefix (PBA -> agency,
 *     PBF -> founder), then an explicit tier field, defaulting to founder with a warning.
 *
 * Honest limits: this is a compliance check, not DRM. The engine library is MIT open source; the
 * Pro license pays for white-label client reports, the multi-site compare matrix and patch-bundle
 * export. The local cache is user-editable; we do not pretend to prevent that.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LICENSE_PREFIX = "PB1";
export const CACHE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Ed25519 public key for offline license verification (SPKI PEM).
 * To configure: run `pagebench license keygen`, paste the PUBLIC KEY block here,
 * and keep the PRIVATE KEY offline (never commit it).
 * Runtime override: PAGEBENCH_LICENSE_PUBLIC_KEY (PEM; literal \n escapes are accepted).
 */
export const EMBEDDED_PUBLIC_KEY = "";

/**
 * Public validation endpoint config. See `validateOnlineKey` for the request/response contract.
 * These are public identifiers (no secret): Polar's customer-portal validate endpoint is explicitly
 * designed for unauthenticated clients, so buyers running `npx pagebench` need no env setup.
 * Env overrides: PAGEBENCH_LICENSE_VALIDATE_URL / PAGEBENCH_POLAR_ORG_ID (an explicit empty string
 * disables online validation), PAGEBENCH_BENEFIT_TIER_MAP (JSON object of benefit_id -> tier).
 */
export const DEFAULT_POLAR_ORG_ID = "fd9ab5e4-a20b-447d-b57a-ce93c5f1de87";
export const DEFAULT_VALIDATE_URL = "https://api.polar.sh/v1/customer-portal/license-keys/validate";

/** PageBench's Polar license-key benefits (prefixes PBF = Founder, PBA = Agency). */
export const POLAR_BENEFIT_TIERS = {
  "861db61f-f64c-4f18-8ca5-ac85b104a398": "founder",
  "71c7e0d4-713d-47f4-b2df-83b2b8e9b460": "agency",
};

export const ONLINE_VALIDATION = {
  timeoutMs: 8000,
};

export const ENTITLEMENTS = {
  free: { tier: "free", label: "Free", whiteLabel: false, compareMax: 2, batchMax: 3, exportPatches: false },
  founder: { tier: "founder", label: "Founder", whiteLabel: true, compareMax: 5, batchMax: 10, exportPatches: true },
  agency: { tier: "agency", label: "Agency", whiteLabel: true, compareMax: 20, batchMax: 20, exportPatches: true },
};

const TIER_NAMES = ["founder", "agency"];

const REASONS = {
  "no-public-key": "Offline license verification is not configured (no public key).",
  "bad-format": "Not a PageBench signed license key.",
  "bad-payload": "License payload is not valid JSON.",
  "bad-tier": "License tier must be founder or agency.",
  "bad-signature": "License signature does not match.",
  expired: "License has expired.",
  "online-unconfigured": "Online license validation is not configured (set PAGEBENCH_LICENSE_VALIDATE_URL).",
  network: "Could not reach the license validation endpoint.",
  rejected: "License key was rejected by the validation endpoint.",
};

function reasonMessage(reason, detail) {
  const base = REASONS[reason] || `License check failed (${reason}).`;
  return detail ? `${base} ${detail}` : base;
}

export function normalizePem(value) {
  if (!value) return "";
  return String(value).replace(/\\n/g, "\n").trim() + "\n";
}

export function publicKeyFromEnv(env = process.env) {
  return normalizePem(env.PAGEBENCH_LICENSE_PUBLIC_KEY) || normalizePem(EMBEDDED_PUBLIC_KEY);
}

export function licenseCachePath(env = process.env) {
  return env.PAGEBENCH_LICENSE_CACHE || path.join(os.homedir(), ".pagebench", "license.json");
}

export function maskKey(key) {
  const k = String(key || "");
  if (!k) return "";
  if (k.startsWith(`${LICENSE_PREFIX}.`)) {
    const body = k.split(".")[1] || "";
    return `${LICENSE_PREFIX}.${body.slice(0, 6)}…`;
  }
  if (k.length <= 12) return `${k.slice(0, 2)}…${k.slice(-2)}`;
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

/** Generate an Ed25519 keypair (PEM). Keep the private key secret and offline. */
export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/**
 * Sign a license payload into a `PB1.<payload>.<sig>` key.
 * payload: { tier: "founder"|"agency", sub?: string, exp?: number (unix seconds, 0 = lifetime), iat?: number }
 */
export function signLicense(payload, privateKeyPem) {
  const tier = String(payload && payload.tier || "").toLowerCase();
  if (!TIER_NAMES.includes(tier)) throw new Error(`tier must be one of: ${TIER_NAMES.join(", ")}`);
  const iat = Number.isFinite(payload.iat) ? Math.floor(payload.iat) : Math.floor(Date.now() / 1000);
  const exp = Number.isFinite(payload.exp) ? Math.floor(payload.exp) : 0;
  if (exp < 0) throw new Error("exp must be 0 (lifetime) or a unix timestamp in seconds");
  const obj = { v: 1, tier, sub: String(payload.sub || ""), iat, exp };
  const json = JSON.stringify(obj);
  const keyPem = normalizePem(privateKeyPem);
  if (!keyPem) throw new Error("A private signing key (PEM) is required");
  let keyObj;
  try { keyObj = crypto.createPrivateKey(keyPem); } catch (e) { throw new Error(`Invalid private key PEM: ${e.message}`); }
  const sig = crypto.sign(null, Buffer.from(json, "utf8"), keyObj);
  return `${LICENSE_PREFIX}.${Buffer.from(json, "utf8").toString("base64url")}.${Buffer.from(sig).toString("base64url")}`;
}

/**
 * Verify a signed offline key. Never throws; returns { ok, tier, sub, iat, exp, payload, reason, message }.
 */
export function verifyOfflineKey(key, { publicKeyPem = publicKeyFromEnv(), now = Date.now() } = {}) {
  const fail = (reason, detail) => ({ ok: false, tier: "free", reason, message: reasonMessage(reason, detail) });
  const parts = String(key || "").trim().split(".");
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX || !parts[1] || !parts[2]) return fail("bad-format");
  let payloadBytes;
  let payload;
  try {
    payloadBytes = Buffer.from(parts[1], "base64url");
    payload = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return fail("bad-payload");
  }
  if (!payload || typeof payload !== "object") return fail("bad-payload");
  const tier = String(payload.tier || "").toLowerCase();
  if (!TIER_NAMES.includes(tier)) return fail("bad-tier");
  const pem = normalizePem(publicKeyPem);
  if (!pem) return fail("no-public-key");
  let keyObj;
  let sig;
  try {
    keyObj = crypto.createPublicKey(pem);
    sig = Buffer.from(parts[2], "base64url");
  } catch (e) {
    return fail("no-public-key", e && e.message ? e.message : "");
  }
  let sigOk = false;
  try { sigOk = crypto.verify(null, payloadBytes, keyObj, sig); } catch { sigOk = false; }
  if (!sigOk) return fail("bad-signature");
  const exp = Number.isFinite(payload.exp) ? Math.floor(payload.exp) : 0;
  if (exp > 0 && exp * 1000 <= now) return fail("expired", `Expired ${new Date(exp * 1000).toISOString()}.`);
  const iat = Number.isFinite(payload.iat) ? Math.floor(payload.iat) : 0;
  return { ok: true, tier, sub: payload.sub || "", iat, exp, payload };
}

function normalizeTier(value) {
  const t = String(value || "").toLowerCase();
  return TIER_NAMES.includes(t) ? t : "founder";
}

/** Infer the license tier from a merchant key's prefix (Polar benefits PBA = Agency, PBF = Founder). */
export function tierFromKey(key) {
  const k = String(key || "").trim();
  if (/^PBA/i.test(k)) return "agency";
  if (/^PBF/i.test(k)) return "founder";
  return null;
}

function benefitTierMap(env) {
  const map = { ...POLAR_BENEFIT_TIERS };
  const raw = env && env.PAGEBENCH_BENEFIT_TIER_MAP;
  if (raw) {
    try {
      const extra = JSON.parse(String(raw));
      if (extra && typeof extra === "object") for (const [id, tier] of Object.entries(extra)) map[String(id)] = normalizeTier(tier);
    } catch {}
  }
  return map;
}

/**
 * Validate a merchant-of-record key online.
 * Contract: POST the validation URL with JSON { key, organization_id } (no Authorization header).
 * Defaults to PageBench's public Polar endpoint + organization; override with
 * PAGEBENCH_LICENSE_VALIDATE_URL and PAGEBENCH_POLAR_ORG_ID / PAGEBENCH_LICENSE_ORG_ID
 * (an explicit empty PAGEBENCH_LICENSE_VALIDATE_URL disables online validation).
 *
 * Compatible responses:
 *  - Polar customer-portal validate: 200 with { status: "granted", key, display_key, benefit_id,
 *    organization_id, expires_at, ... }. There is NO `valid` field. Any non-2xx (404/422 for an
 *    unknown key or wrong org) is a rejection. `status` revoked/disabled is a rejection.
 *  - Generic / Dodo-style: { valid: true, tier?, expiresAt? } or { status: "active"|"valid" }.
 *
 * Tier priority: explicit tier field -> benefit_id map -> key prefix (PBA/PBF) on the raw key
 * (never display_key, which Polar masks) -> founder with a non-blocking warning.
 */
export async function validateOnlineKey(key, { env = process.env, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const envUrl = env.PAGEBENCH_LICENSE_VALIDATE_URL;
  const url = String(envUrl === undefined ? DEFAULT_VALIDATE_URL : envUrl).trim();
  if (!url) return { ok: false, reason: "online-unconfigured", message: reasonMessage("online-unconfigured") };
  if (typeof fetchImpl !== "function") return { ok: false, reason: "network", message: reasonMessage("network", "fetch is unavailable in this Node runtime.") };
  const body = { key };
  const envOrg = env.PAGEBENCH_POLAR_ORG_ID !== undefined ? env.PAGEBENCH_POLAR_ORG_ID : env.PAGEBENCH_LICENSE_ORG_ID;
  const org = String(envOrg === undefined ? DEFAULT_POLAR_ORG_ID : envOrg || "").trim();
  if (org) body.organization_id = org;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ONLINE_VALIDATION.timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: "POST", signal: ctl.signal,
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": "PageBenchCLI/0.1" },
      body: JSON.stringify(body),
    });
    text = await res.text();
  } catch (e) {
    return { ok: false, reason: "network", message: reasonMessage("network", e && e.name === "AbortError" ? "Timed out." : String(e && e.message || e)) };
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const statusVal = String((json && json.status) || "").toLowerCase();
  const invalidStatus = ["revoked", "disabled", "expired"].includes(statusVal);
  const explicitValid = json && typeof json.valid === "boolean" ? json.valid : null;
  const statusOk = !!(json && !invalidStatus && explicitValid !== false &&
    (explicitValid === true || ["active", "granted", "valid"].includes(statusVal)));
  if (!res.ok || !statusOk) {
    const detail = json && json.status ? `status=${json.status}` : `HTTP ${res.status}`;
    return { ok: false, reason: "rejected", message: reasonMessage("rejected", `(${detail})`) };
  }
  if (json.organization_id && org && String(json.organization_id) !== org) {
    return { ok: false, reason: "rejected", message: reasonMessage("rejected", "(organization mismatch)") };
  }
  const explicitTier = json.tier || (json.product && json.product.tier) || (json.metadata && json.metadata.tier) || null;
  const keyForTier = json.key || (json.license_key && json.license_key.key) || key;
  const benefits = benefitTierMap(env);
  const warnings = [];
  let tier;
  if (explicitTier) tier = normalizeTier(explicitTier);
  else if (json.benefit_id && benefits[String(json.benefit_id)]) tier = benefits[String(json.benefit_id)];
  else if (tierFromKey(keyForTier)) tier = tierFromKey(keyForTier);
  else {
    tier = "founder";
    warnings.push("Unknown license key prefix; defaulting to founder tier.");
  }
  let expiresAt = null;
  const rawExp = json.expiresAt || json.expires_at || (json.license_key && json.license_key.expires_at) || null;
  if (rawExp) {
    const ms = typeof rawExp === "number" ? (rawExp < 1e12 ? rawExp * 1000 : rawExp) : Date.parse(rawExp);
    if (Number.isFinite(ms)) {
      if (ms <= now) return { ok: false, reason: "expired", message: reasonMessage("expired", `Expired ${new Date(ms).toISOString()}.`) };
      expiresAt = new Date(ms).toISOString();
    }
  }
  const result = { ok: true, tier, expiresAt };
  if (warnings.length) result.warnings = warnings;
  return result;
}

export function readCache(cachePath = licenseCachePath()) {
  try {
    const raw = fs.readFileSync(cachePath, "utf8");
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object" || !obj.key) return null;
    return obj;
  } catch { return null; }
}

export function writeCache(entry, cachePath = licenseCachePath()) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(entry, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    return true;
  } catch { return false; }
}

export function clearCache(cachePath = licenseCachePath()) {
  try {
    if (fs.existsSync(cachePath)) { fs.unlinkSync(cachePath); return true; }
  } catch {}
  return false;
}

function entitlementsFor(tier) {
  return { ...(ENTITLEMENTS[tier] || ENTITLEMENTS.free) };
}

function resultFor(tier, { source, key, expiresAtMs = null, payload = null } = {}) {
  const t = ENTITLEMENTS[tier] ? tier : "free";
  return {
    tier: t,
    label: ENTITLEMENTS[t].label,
    pro: t !== "free",
    source: source || (t === "free" ? "none" : "unknown"),
    keyMasked: key ? maskKey(key) : "",
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
    sub: payload && payload.sub ? payload.sub : null,
    entitlements: entitlementsFor(t),
    warnings: [],
  };
}

function freeResult(extra = {}) {
  return { ...resultFor("free", {}), ...extra };
}

function okFromVerify(v, source, key) {
  return resultFor(v.tier, { source, key, expiresAtMs: v.exp ? v.exp * 1000 : null, payload: v.payload });
}

async function evaluateKey(key, { source, env, now, publicKeyPem, fetchImpl, cachePath, persist = true, skipOnline = false }) {
  if (key.startsWith(`${LICENSE_PREFIX}.`)) {
    const v = verifyOfflineKey(key, { publicKeyPem, now });
    if (!v.ok) return { ok: false, reason: v.reason, message: v.message };
    if (persist) {
      writeCache({
        key, tier: v.tier, source: "offline",
        validatedAt: new Date(now).toISOString(),
        expiresAt: v.exp ? new Date(v.exp * 1000).toISOString() : null,
        graceUntil: null,
      }, cachePath);
    }
    const src = source === "none" ? "offline" : `${source}-offline`;
    return { ok: true, ...okFromVerify(v, src, key) };
  }
  if (skipOnline) return { ok: false, reason: "online-unconfigured", message: "Online license validation skipped." };
  const r = await validateOnlineKey(key, { env, fetchImpl, now });
  if (!r.ok) return r;
  if (persist) {
    writeCache({
      key, tier: r.tier, source: "online",
      validatedAt: new Date(now).toISOString(),
      expiresAt: r.expiresAt || null,
      graceUntil: new Date(now + CACHE_GRACE_MS).toISOString(),
    }, cachePath);
  }
  const src = source === "none" ? "online" : `${source}-online`;
  const res = { ok: true, ...resultFor(r.tier, { source: src, key, expiresAtMs: r.expiresAt ? Date.parse(r.expiresAt) : null }) };
  if (r.warnings && r.warnings.length) res.warnings = [...r.warnings];
  return res;
}

/**
 * Resolve the active license from flag -> PAGEBENCH_LICENSE -> local cache.
 * Never throws. Always returns an entitlements-bearing result with `.warnings`.
 */
export async function resolveLicense(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now ?? Date.now();
  const cachePath = opts.cachePath || licenseCachePath(env);
  const publicKeyPem = opts.publicKeyPem ?? publicKeyFromEnv(env);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const warnings = [];

  const flagKey = String(opts.flagKey || "").trim();
  const envKey = String(env.PAGEBENCH_LICENSE || "").trim();
  const directKey = flagKey || envKey;
  const source = flagKey ? "flag" : envKey ? "env" : "none";

  if (directKey) {
    const r = await evaluateKey(directKey, { source, env, now, publicKeyPem, fetchImpl, cachePath, persist: false, skipOnline: opts.skipOnline });
    if (r.ok) { const { ok: _ok, ...rest } = r; return rest; }
    const res = freeResult({ source, keyMasked: maskKey(directKey), warnings: [r.message] });
    return res;
  }

  const cache = readCache(cachePath);
  if (cache && cache.key) {
    const cachedKey = String(cache.key);
    if (cachedKey.startsWith(`${LICENSE_PREFIX}.`)) {
      const v = verifyOfflineKey(cachedKey, { publicKeyPem, now });
      if (v.ok) { warnings.push(...[]); return { ...okFromVerify(v, "cache-offline", cachedKey), warnings }; }
      warnings.push(`Cached license rejected: ${v.message}`);
    } else {
      const graceOk = cache.graceUntil && now <= Date.parse(cache.graceUntil) &&
        (!cache.expiresAt || now <= Date.parse(cache.expiresAt)) &&
        ENTITLEMENTS[cache.tier] && cache.tier !== "free";
      if (graceOk) {
        return { ...resultFor(cache.tier, { source: "cache-online", key: cachedKey, expiresAtMs: cache.expiresAt ? Date.parse(cache.expiresAt) : null }), warnings };
      }
      // Grace expired (or bad cache): try to revalidate online if an endpoint is configured.
      const r = await evaluateKey(cachedKey, { source: "cache", env, now, publicKeyPem, fetchImpl, cachePath, persist: true, skipOnline: opts.skipOnline });
      if (r.ok) { const { ok: _ok, ...rest } = r; return { ...rest, warnings }; }
      warnings.push(`Stored license is no longer valid: ${r.message}`);
    }
  }
  return freeResult({ source: "none", keyMasked: "", warnings });
}

/**
 * Validate a key and persist it to the local cache. Used by `pagebench license activate`.
 * Returns { ok, tier, label, pro, source, keyMasked, expiresAt, entitlements, reason, message }.
 */
export async function activateLicense(key, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now ?? Date.now();
  const cachePath = opts.cachePath || licenseCachePath(env);
  const publicKeyPem = opts.publicKeyPem ?? publicKeyFromEnv(env);
  const k = String(key || "").trim();
  if (!k) return { ok: false, reason: "bad-format", message: "No license key provided." };
  const r = await evaluateKey(k, { source: "none", env, now, publicKeyPem, fetchImpl: opts.fetchImpl || globalThis.fetch, cachePath, persist: true, skipOnline: opts.skipOnline });
  if (!r.ok) return r;
  const { ok: _ok, ...rest } = r;
  return { ok: true, ...rest };
}
