/**
 * Runtime-neutral license tier resolver for PageBench edge endpoints.
 *
 * Pure ESM with ZERO node:* imports: runs identically in Node >= 22, Cloudflare Workers
 * and browsers with WebCrypto. It reuses the same Polar org / validate endpoint / benefit
 * ids as lib/license.mjs (the Node CLI module, which owns local caching and filesystem IO).
 *
 *  1. Offline signed keys: PB1.<base64url(payload)>.<base64url(Ed25519 sig)>
 *     verified with WebCrypto against PAGEBENCH_LICENSE_PUBLIC_KEY (the private key never
 *     leaves the owner's offline machine).
 *  2. Merchant-of-record keys (Polar): POST { key, organization_id } to the public
 *     customer-portal license validate endpoint; tier inferred from explicit tier,
 *     benefit_id map, then key prefix (PBA = agency, PBF = founder).
 *
 * Honest limits: same as lib/license.mjs - this is a compliance check, not DRM.
 */

export const EDGE_LICENSE_PREFIX = "PB1";
export const EDGE_POLAR_ORG_ID = "fd9ab5e4-a20b-447d-b57a-ce93c5f1de87";
export const EDGE_VALIDATE_URL = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
export const EDGE_BENEFIT_TIERS = {
  "861db61f-f64c-4f18-8ca5-ac85b104a398": "founder",
  "71c7e0d4-713d-47f4-b2df-83b2b8e9b460": "agency",
};
const TIERS = ["founder", "agency"];
const EDGE_ONLINE_TIMEOUT_MS = 8000;

function normalizePem(value) {
  if (!value) return "";
  return String(value).replace(/\\n/g, "\n").trim() + "\n";
}

function b64ToBytes(b64) {
  const bin = atob(String(b64));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToBytes(input) {
  const s = String(input || "");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return b64ToBytes(b64);
}

export function pemToSpkiBytes(pem) {
  const m = normalizePem(pem).match(/-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/);
  if (!m) return null;
  try {
    return b64ToBytes(m[1].replace(/\s+/g, ""));
  } catch {
    return null;
  }
}

export function tierFromEdgeKey(key) {
  const k = String(key || "").trim();
  if (/^PBA/i.test(k)) return "agency";
  if (/^PBF/i.test(k)) return "founder";
  return null;
}

function normalizeTier(value) {
  const t = String(value || "").toLowerCase();
  return TIERS.includes(t) ? t : "founder";
}

/**
 * Verify a PB1 offline key with WebCrypto Ed25519. Never throws.
 * Returns { ok, tier, sub, iat, exp, reason? }.
 */
export async function verifyOfflineKeyEdge(key, { publicKeyPem = "", now = Date.now() } = {}) {
  const fail = (reason) => ({ ok: false, tier: "free", reason });
  const parts = String(key || "").trim().split(".");
  if (parts.length !== 3 || parts[0] !== EDGE_LICENSE_PREFIX || !parts[1] || !parts[2]) return fail("bad-format");
  let payloadBytes;
  let payload;
  try {
    payloadBytes = b64urlToBytes(parts[1]);
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(payloadBytes));
  } catch {
    return fail("bad-payload");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail("bad-payload");
  const tier = String(payload.tier || "").toLowerCase();
  if (!TIERS.includes(tier)) return fail("bad-tier");
  const pem = normalizePem(publicKeyPem);
  const der = pemToSpkiBytes(pem);
  if (!der) return fail("no-public-key");
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return fail("no-webcrypto");
  let signatureOk = false;
  try {
    const keyObj = await subtle.importKey("spki", der, { name: "Ed25519" }, false, ["verify"]);
    const sigBytes = b64urlToBytes(parts[2]);
    signatureOk = await subtle.verify("Ed25519", keyObj, sigBytes, payloadBytes);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return fail("bad-signature");
  const exp = Number.isFinite(payload.exp) ? Math.floor(payload.exp) : 0;
  if (exp > 0 && exp * 1000 <= now) return fail("expired");
  const iat = Number.isFinite(payload.iat) ? Math.floor(payload.iat) : 0;
  return { ok: true, tier, sub: String(payload.sub || ""), iat, exp };
}

function benefitTierMap(env) {
  const map = { ...EDGE_BENEFIT_TIERS };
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
 * Validate a merchant-of-record key online via the public license validate endpoint.
 * Same response contract as lib/license.mjs validateOnlineKey. Never throws.
 */
export async function validateOnlineKeyEdge(key, { env = {}, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const envUrl = env && env.PAGEBENCH_LICENSE_VALIDATE_URL;
  const url = String(envUrl === undefined ? EDGE_VALIDATE_URL : envUrl || "").trim();
  if (!url) return { ok: false, tier: "free", reason: "online-unconfigured" };
  if (typeof fetchImpl !== "function") return { ok: false, tier: "free", reason: "no-fetch" };
  const envOrg = env && env.PAGEBENCH_POLAR_ORG_ID !== undefined ? env.PAGEBENCH_POLAR_ORG_ID : env && env.PAGEBENCH_LICENSE_ORG_ID;
  const org = String(envOrg === undefined ? EDGE_POLAR_ORG_ID : envOrg || "").trim();
  const body = { key };
  if (org) body.organization_id = org;
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, EDGE_ONLINE_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      signal: ctl.signal,
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": "PageBenchEdge/0.1" },
      body: JSON.stringify(body),
    });
    text = await res.text();
  } catch {
    return { ok: false, tier: "free", reason: "network" };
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
  if (!res.ok || !statusOk) return { ok: false, tier: "free", reason: "rejected" };
  if (json.organization_id && org && String(json.organization_id) !== org) return { ok: false, tier: "free", reason: "rejected" };
  const explicitTier = json.tier || (json.product && json.product.tier) || (json.metadata && json.metadata.tier) || null;
  const keyForTier = json.key || (json.license_key && json.license_key.key) || key;
  const benefits = benefitTierMap(env);
  let tier;
  if (explicitTier) tier = normalizeTier(explicitTier);
  else if (json.benefit_id && benefits[String(json.benefit_id)]) tier = benefits[String(json.benefit_id)];
  else if (tierFromEdgeKey(keyForTier)) tier = tierFromEdgeKey(keyForTier);
  else tier = "founder";
  let expiresAt = null;
  const rawExp = json.expiresAt || json.expires_at || (json.license_key && json.license_key.expires_at) || null;
  if (rawExp) {
    const ms = typeof rawExp === "number" ? (rawExp < 1e12 ? rawExp * 1000 : rawExp) : Date.parse(rawExp);
    if (Number.isFinite(ms)) {
      if (ms <= now) return { ok: false, tier: "free", reason: "expired" };
      expiresAt = new Date(ms).toISOString();
    }
  }
  return { ok: true, tier, expiresAt };
}

/**
 * Resolve a presented key to a PageBench tier. Never throws; invalid/missing keys fall back to free.
 * Returns { tier: "free"|"founder"|"agency", valid, source, reason? }.
 */
export async function resolveEdgeTier(key, { env = {}, fetchImpl = globalThis.fetch, now = Date.now(), publicKeyPem = "" } = {}) {
  const k = String(key || "").trim();
  if (!k) return { tier: "free", valid: false, source: "none" };
  if (k.startsWith(`${EDGE_LICENSE_PREFIX}.`)) {
    const pem = publicKeyPem || normalizePem(env && env.PAGEBENCH_LICENSE_PUBLIC_KEY);
    const r = await verifyOfflineKeyEdge(k, { publicKeyPem: pem, now });
    if (!r.ok) return { tier: "free", valid: false, source: "offline", reason: r.reason };
    return { tier: r.tier, valid: true, source: "offline" };
  }
  const r = await validateOnlineKeyEdge(k, { env: env || {}, fetchImpl, now });
  if (!r.ok) return { tier: "free", valid: false, source: "online", reason: r.reason };
  return { tier: r.tier, valid: true, source: "online", expiresAt: r.expiresAt || null };
}
