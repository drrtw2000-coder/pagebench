/**
 * SSRF guard + URL normalizer for the hosted PageBench edge scanner.
 * Runtime-neutral (no node:* imports) — used by Cloudflare Worker, the local dev server and tests.
 *
 * Policy for scanned targets:
 *  - http/https only, no embedded credentials, only default web ports, max 2048 chars
 *  - block localhost / loopback, private + reserved IPv4 ranges, link-local, IPv6 loopback/ULA/link-local,
 *    cloud metadata hostnames, single-label intranet hostnames
 *  - `allowLocal: true` (ALLOW_LOCAL_TEST=1, local smoke tests only) permits loopback targets but still blocks
 *    private/metadata ranges such as 169.254.169.254 or 10.0.0.1
 */

const BLOCKED_HOSTS = new Set([
  "localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback",
  "metadata", "metadata.google.internal", "metadata.google", "instance-data",
]);

const BLOCKED_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".intranet", ".lan", ".home.arpa"];

// [base, prefixBits]
const BLOCKED_V4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function ipv4ToInt(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function inV4Range(n, base, bits) {
  const b = ipv4ToInt(base);
  if (b == null) return false;
  const mask = bits === 0 ? 0 : (~((1 << (32 - bits)) - 1) >>> 0);
  return ((n & mask) >>> 0) === ((b & mask) >>> 0);
}

/** True when the string is a loopback address (127.0.0.0/8, ::1, localhost). */
export function isLoopbackIp(input) {
  const s = String(input || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!s) return false;
  if (s === "localhost" || s.endsWith(".localhost")) return true;
  if (s.includes(":")) return /^(0*:){7}0*1$/.test(s) || s === "::1";
  const n = ipv4ToInt(s);
  return n != null && ((n >>> 24) === 127);
}

/** True when the IP literal is private, loopback, link-local, reserved or metadata. */
export function isPrivateIp(input) {
  const s = String(input || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!s) return true;
  if (s.includes(":")) {
    if (s === "::" || s === "::1") return true;
    if (/^(0*:){7}0*1$/.test(s) || /^(0*:){7}0*$/.test(s)) return true;
    if (s.startsWith("fe80") || s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb")) return true;
    if (s.startsWith("fc") || s.startsWith("fd")) return true; // fc00::/7 unique local
    if (s.startsWith("ff")) return true; // multicast
    if (s.startsWith("::ffff:")) {
      const v4 = s.slice(7);
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return isPrivateIp(v4);
      const hex = s.slice(7);
      const m = hex.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (m) {
        const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
        return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
      return true;
    }
    return false;
  }
  const n = ipv4ToInt(s);
  if (n == null) return false;
  return BLOCKED_V4.some(([base, bits]) => inV4Range(n, base, bits));
}

function isIpLiteral(host) {
  if (!host) return false;
  if (host.includes(":")) return true;
  return ipv4ToInt(host) != null;
}

function fail(code, error) {
  return { ok: false, code, error };
}

/**
 * Validate and normalize user input into a safe public URL.
 * Returns { ok: true, url, hostname, origin } or { ok: false, code, error }.
 */
export function validateTargetUrl(input, { allowLocal = false } = {}) {
  if (typeof input !== "string") return fail("INVALID_URL", "URL must be a string.");
  let raw = input.trim();
  if (!raw) return fail("INVALID_URL", "URL is required.");
  if (raw.length > 2048) return fail("INVALID_URL", "URL is too long (max 2048 characters).");
  if (/[\u0000-\u001f\u007f]/.test(raw)) return fail("INVALID_URL", "URL contains control characters.");
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = "https://" + raw;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return fail("INVALID_URL", "Could not parse that URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fail("INVALID_URL", "Only http:// and https:// URLs are supported.");
  }
  if (parsed.username || parsed.password) {
    return fail("INVALID_URL", "URLs with embedded credentials are not allowed.");
  }
  let host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) return fail("INVALID_URL", "URL has no hostname.");

  const loopback = isLoopbackIp(host);
  if (loopback) {
    if (!allowLocal) return fail("SSRF_BLOCKED", "Localhost and loopback targets are not allowed.");
    // Local smoke fixtures run on ephemeral loopback ports; any port is fine there.
    return { ok: true, url: parsed.href, hostname: host, origin: parsed.origin };
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    return fail("SSRF_BLOCKED", "Only default web ports (80/443) are allowed.");
  }
  {
    if (BLOCKED_HOSTS.has(host)) return fail("SSRF_BLOCKED", "That host is not a public website.");
    if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return fail("SSRF_BLOCKED", "Local and internal hostnames are not allowed.");
    if (isIpLiteral(host)) {
      if (isPrivateIp(host)) return fail("SSRF_BLOCKED", "Private, reserved or metadata IP ranges are not allowed.");
    } else if (!host.includes(".")) {
      return fail("SSRF_BLOCKED", "Single-label internal hostnames are not allowed.");
    }
  }

  return { ok: true, url: parsed.href, hostname: host, origin: parsed.origin };
}

export class ScanError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.name = "ScanError";
    this.code = code;
    this.status = status;
    this.details = details || {};
    this.blocked = this.details.blocked === true;
    this.provider = this.details.provider || "";
    this.upstreamStatus = this.details.upstreamStatus ?? null;
  }
}

// Alias used by edge-fetch (address = IPv4 or IPv6 literal).
const isPrivateAddress = isPrivateIp;

export { isIpLiteral, isPrivateAddress, BLOCKED_HOSTS, BLOCKED_SUFFIXES };
