/**
 * Runtime-neutral edge fetcher for PageBench: global fetch only, manual redirect validation,
 * hard byte caps, timeouts, and same-origin robots.txt + llms.txt lookups.
 * Runs in Cloudflare Workers and Node >= 20 (global fetch/TextDecoder/AbortController).
 */
import { validateTargetUrl, isPrivateAddress, ScanError } from "./ssrf.mjs";
import { byteLength } from "./bytes.mjs";

export const EDGE_UA = "PageBenchBot/0.1 (+https://github.com/pagebench; read-only audit)";

const CHALLENGE_SCAN_LIMIT = 32768;

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  if (!key) return "";
  const value = headers[key];
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

function visibleChars(html) {
  return String(html || "")
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

function detectProviderFromHeaders(headers, { nonOk = true } = {}) {
  if (headerValue(headers, "cf-mitigated").toLowerCase().includes("challenge")) return "Cloudflare";
  if (nonOk) {
    const aws = headerValue(headers, "x-amzn-waf-action").toLowerCase();
    if (aws === "captcha" || aws === "challenge" || aws === "block") return "AWS WAF";
    if (headerValue(headers, "x-datadome") || headerValue(headers, "x-dd-b") || /(?:^|[;,]\s*)datadome=/.test(headerValue(headers, "set-cookie").toLowerCase())) return "DataDome";
    if (headerValue(headers, "x-px") || headerValue(headers, "x-perimeterx") || /(?:^|[;,]\s*)_px/.test(headerValue(headers, "set-cookie").toLowerCase())) return "PerimeterX";
  }
  return "";
}

// Body markers are matched against the first 32 KB, lowercased.
function detectProviderFromBody(text) {
  if (!text) return "";
  if (/just a moment(?:\.\.\.|…)|attention required!\s*\|\s*cloudflare|\/cdn-cgi\/challenge-platform\/|enable javascript and cookies to continue|checking your browser before accessing|cf-browser-verification/.test(text)) return "Cloudflare";
  if (/geo\.captcha-delivery\.com|dd-captcha|captcha-delivery|captcha\.datadome/.test(text)) return "DataDome";
  if (/px-captcha|perimeterx|human\.com\/captcha/.test(text)) return "PerimeterX";
  if (/captcha\.awswaf\.com|awswaf|aws[- ]waf/.test(text)) return "AWS WAF";
  if (/request blocked/.test(text) && /\bwaf\b/.test(text)) return "AWS WAF";
  if (/access denied/.test(text) && /(reference #|edgesuite\.net|akamai)/.test(text)) return "Akamai";
  if (/incapsula incident|request unsuccessful\.\s*incapsula/.test(text)) return "Imperva";
  return "";
}

/**
 * Classify a response as a real page, a WAF/bot challenge, an HTTP error, or a 404.
 * Never let a challenge/error page be scored as the site itself.
 * Returns { blocked, notFound, provider, reason }.
 */
export function detectWafChallenge({ status = 200, headers = {}, html = "" } = {}) {
  if (status === 404 || status === 410) {
    return { blocked: false, notFound: true, provider: "", reason: `http_${status}` };
  }
  const body = String(html || "");
  const bodyText = body.slice(0, CHALLENGE_SCAN_LIMIT).toLowerCase();
  const small = body.length < CHALLENGE_SCAN_LIMIT;
  const nonOk = status < 200 || status >= 300;

  if (nonOk) {
    const provider = detectProviderFromHeaders(headers, { nonOk: true }) || detectProviderFromBody(bodyText);
    return { blocked: true, notFound: false, provider: provider || `http_${status}`, reason: provider ? `${provider} block` : `HTTP ${status}` };
  }

  // 2xx: only a small interstitial with no real page content counts as a challenge.
  if (small && !/<(main|article)\b/i.test(body) && visibleChars(body) < 1500) {
    const provider = detectProviderFromBody(bodyText) || detectProviderFromHeaders(headers, { nonOk: false });
    if (provider) return { blocked: true, notFound: false, provider, reason: `${provider} bot challenge` };
  }
  return { blocked: false, notFound: false, provider: "", reason: "" };
}

function scanErrorFor(det, status) {
  if (det.notFound) {
    return new ScanError("TARGET_NOT_FOUND", `The site returned HTTP ${status} — the page was not found. Check the URL.`, 422, { blocked: false, upstreamStatus: status });
  }
  const provider = det.provider || "";
  const isChallenge = !!provider && !provider.startsWith("http_");
  if (isChallenge) {
    return new ScanError("WAF_CHALLENGE", `Blocked by ${provider} bot protection. Run PageBench locally with Chrome (npx pagebench audit <url>) for a full scan.`, 422, { blocked: true, provider, upstreamStatus: status });
  }
  return new ScanError("TARGET_BLOCKED", `The site answered the scanner with HTTP ${status}. Run PageBench locally with Chrome (npx pagebench audit <url>) to scan it.`, 422, { blocked: true, provider, upstreamStatus: status });
}

async function readCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      if (total + value.byteLength > maxBytes) {
        const take = value.subarray(0, Math.max(0, maxBytes - total));
        if (take.byteLength) chunks.push(take);
        total += take.byteLength;
        try { await reader.cancel(); } catch {}
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function fetchWithBudget(url, { timeoutMs, totalSignal, headers }) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onTotalAbort = () => { try { ctrl.abort(); } catch {} };
  if (totalSignal) {
    if (totalSignal.aborted) ctrl.abort();
    else totalSignal.addEventListener("abort", onTotalAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch {} }, Math.max(1, timeoutMs));
  return fetch(url, {
    method: "GET",
    redirect: "manual",
    signal: ctrl.signal,
    headers: { "user-agent": EDGE_UA, accept: "text/html,application/xhtml+xml,text/plain,*/*;q=0.8", ...headers },
  }).catch((e) => {
    if (timedOut || (totalSignal && totalSignal.aborted)) throw new ScanError("TIMEOUT", "The site took too long to respond.", 504);
    throw new ScanError("FETCH_FAILED", `Could not fetch ${url}: ${(e && e.message) || e}`, 502);
  }).finally(() => {
    clearTimeout(timer);
    if (totalSignal) totalSignal.removeEventListener("abort", onTotalAbort);
  });
}

async function assertDnsSafe(hostname, dnsCheck, allowLocal) {
  if (typeof dnsCheck !== "function") return;
  const isLiteral = hostname.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
  if (isLiteral) return;
  let addrs;
  try {
    addrs = await dnsCheck(hostname);
  } catch {
    throw new ScanError("DNS_FAILED", `Could not resolve ${hostname}.`, 502);
  }
  for (const raw of addrs || []) {
    const addr = typeof raw === "string" ? raw : raw && raw.address;
    if (!addr) continue;
    if (allowLocal && (addr === "127.0.0.1" || addr === "::1")) continue;
    if (isPrivateAddress(addr)) {
      throw new ScanError("SSRF_BLOCKED", "Target resolves to a private or loopback address.", 400);
    }
  }
}

async function fetchText(url, { maxBytes, timeoutMs, totalSignal, dnsCheck, allowLocal }) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    await assertDnsSafe(host, dnsCheck, allowLocal);
    const res = await fetchWithBudget(url, { timeoutMs, totalSignal, headers: { accept: "text/plain,text/markdown,*/*;q=0.8" } });
    const text = res.ok ? await readCapped(res, maxBytes) : "";
    return { ok: res.ok, status: res.status, text, contentType: res.headers.get("content-type") || "" };
  } catch (e) {
    if (e instanceof ScanError && e.code === "SSRF_BLOCKED") throw e;
    return { ok: false, status: 0, text: "", contentType: "" };
  }
}

// Soft-404s: many SPAs/hosts answer /robots.txt or /llms.txt with HTTP 200 + the site's HTML
// 404 page (with or without a doctype, sometimes as text/plain). Treat HTML as "missing".
function looksLikeHtml(text) {
  return /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html|head|body)\b/i.test(String(text || ""));
}

function isTextAsset(res) {
  if (!res.ok || !res.text) return false;
  if (/text\/html|application\/xhtml\+xml/i.test(res.contentType || "")) return false;
  return !looksLikeHtml(res.text);
}

/**
 * Fetch a public page plus same-origin robots.txt and llms.txt, for raw analysis.
 * Options: { allowLocal, dnsCheck, timeoutMs=7000, totalMs=10000, maxBytes=2_000_000 }
 */
export async function fetchEdgePage(inputUrl, options = {}) {
  const allowLocal = options.allowLocal === true;
  const timeoutMs = Number(options.timeoutMs) || 7000;
  const totalMs = Number(options.totalMs) || 10000;
  const maxBytes = Number(options.maxBytes) || 2_000_000;
  const dnsCheck = options.dnsCheck || null;

  const validated = validateTargetUrl(inputUrl, { allowLocal });
  if (!validated.ok) throw new ScanError(validated.code, validated.error, 400);

  const totalCtrl = new AbortController();
  const totalTimer = setTimeout(() => { try { totalCtrl.abort(); } catch {} }, totalMs);
  const started = Date.now();

  try {
    let current = validated.url;
    let res = null;
    for (let hop = 0; hop <= 3; hop++) {
      const host = new URL(current).hostname.replace(/^\[|\]$/g, "");
      await assertDnsSafe(host, dnsCheck, allowLocal);
      res = await fetchWithBudget(current, { timeoutMs, totalSignal: totalCtrl.signal, headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
      const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
      if (!isRedirect) break;
      const loc = res.headers.get("location");
      if (!loc) break;
      if (hop === 3) throw new ScanError("TOO_MANY_REDIRECTS", "Too many redirects (max 3).", 502);
      let nextHref;
      try { nextHref = new URL(loc, current).href; } catch { throw new ScanError("FETCH_FAILED", "Invalid redirect location.", 502); }
      const next = validateTargetUrl(nextHref, { allowLocal });
      if (!next.ok) throw new ScanError(next.code === "SSRF_BLOCKED" ? "SSRF_BLOCKED" : "FETCH_FAILED", `Redirect blocked: ${next.error}`, 400);
      current = next.url;
      try { await res.body?.cancel(); } catch {}
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const isHtmlType = !contentType || /text\/html|application\/xhtml\+xml/.test(contentType);
    if (!isHtmlType) {
      if (!res.ok) {
        // WAF/proxy error pages sometimes arrive as JSON or text. Sample a little to classify honestly.
        let sample = "";
        try { sample = await readCapped(res, 8192); } catch {}
        const det = detectWafChallenge({ status: res.status, headers: res.headers, html: sample });
        if (det.blocked || det.notFound) throw scanErrorFor(det, res.status);
      }
      throw new ScanError("NOT_HTML", `That URL returned ${contentType.split(";")[0]} instead of an HTML page.`, 422);
    }
    const html = await readCapped(res, maxBytes);
    const det = detectWafChallenge({ status: res.status, headers: res.headers, html });
    if (det.blocked || det.notFound) throw scanErrorFor(det, res.status);
    if (!html.trim() && !res.ok) {
      throw new ScanError("TARGET_BLOCKED", `The site returned HTTP ${res.status} with an empty body.`, 422, { blocked: true, provider: `http_${res.status}`, upstreamStatus: res.status });
    }
    const latencyMs = Date.now() - started;
    const finalUrl = current;
    const origin = new URL(finalUrl).origin;
    const remaining = () => Math.max(1200, Math.min(4000, totalMs - (Date.now() - started)));

    const [robots, llms] = await Promise.all([
      fetchText(origin + "/robots.txt", { maxBytes: 300_000, timeoutMs: remaining(), totalSignal: totalCtrl.signal, dnsCheck, allowLocal }),
      fetchText(origin + "/llms.txt", { maxBytes: 300_000, timeoutMs: remaining(), totalSignal: totalCtrl.signal, dnsCheck, allowLocal }),
    ]);

    return {
      url: validated.url,
      requestedUrl: validated.url,
      finalUrl,
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      html,
      htmlBytes: byteLength(html),
      latencyMs,
      robotsTxt: isTextAsset(robots) ? robots.text : null,
      llmsTxt: isTextAsset(llms) ? llms.text : null,
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(totalTimer);
  }
}

export { readCapped };
