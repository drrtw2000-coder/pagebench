/**
 * PageBench zero-dependency fetcher: raw HTML, robots.txt, llms.txt and response headers.
 * Read-only, public pages only. Never executes site JS — this is the "what an AI crawler sees" path.
 */
const UA = "PageBenchBot/0.1 (+https://github.com/pagebench; read-only audit)";

function withTimeout(ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return { signal: ctl.signal, done: () => clearTimeout(t) };
}

async function getText(url, { timeoutMs = 15000, maxBytes = 3_000_000, headers = {} } = {}) {
  const { signal, done } = withTimeout(timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal,
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,text/plain,*/*;q=0.8", ...headers },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.ok, status: res.status, finalUrl: res.url || url, headers: Object.fromEntries(res.headers.entries()),
      text: buf.subarray(0, maxBytes).toString("utf8"), bytes: buf.length, latencyMs: Date.now() - started, error: null,
    };
  } catch (e) {
    return { ok: false, status: 0, finalUrl: url, headers: {}, text: "", bytes: 0, latencyMs: Date.now() - started, error: e.name === "AbortError" ? "timeout" : String(e.message || e) };
  } finally {
    done();
  }
}

function normalizeUrl(input) {
  let u = String(input || "").trim();
  if (!u) throw new Error("URL is required");
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  const parsed = new URL(u);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error("Only http/https URLs are supported");
  return parsed.href;
}

// Soft-404s: many SPAs/hosts answer /robots.txt or /llms.txt with HTTP 200 + the site's HTML
// 404 page (with or without a doctype, sometimes served as text/plain). Treat HTML as "missing".
function looksLikeHtml(text) {
  return /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html|head|body)\b/i.test(String(text || ""));
}

function acceptTextAsset(res) {
  if (!res || !res.ok || !res.text) return null;
  const type = (res.headers && (res.headers["content-type"] || res.headers["Content-Type"])) || "";
  if (/text\/html|application\/xhtml\+xml/i.test(type)) return null;
  return looksLikeHtml(res.text) ? null : res.text;
}

/**
 * Fetch the main document plus robots.txt and llms.txt from the same origin.
 * Options: { timeoutMs, maxBytes, siteAssets } — pass siteAssets { robotsTxt, llmsTxt }
 * to reuse an already-fetched pair (batch mode fetches robots/llms once per origin).
 */
export async function fetchPage(inputUrl, options = {}) {
  const url = normalizeUrl(inputUrl);
  const origin = new URL(url).origin;
  const page = await getText(url, options);
  if (!page.ok && !page.text) {
    throw new Error(`Fetch failed for ${url}: ${page.error || "HTTP " + page.status}`);
  }
  let robotsTxt;
  let llmsTxt;
  if (options.siteAssets && typeof options.siteAssets === "object") {
    robotsTxt = options.siteAssets.robotsTxt || null;
    llmsTxt = options.siteAssets.llmsTxt || null;
  } else {
    const [robots, llms] = await Promise.all([
      getText(origin + "/robots.txt", { timeoutMs: 8000, maxBytes: 300_000 }).catch(() => null),
      getText(origin + "/llms.txt", { timeoutMs: 8000, maxBytes: 300_000 }).catch(() => null),
    ]);
    robotsTxt = acceptTextAsset(robots);
    llmsTxt = acceptTextAsset(llms);
  }
  return {
    url,
    finalUrl: page.finalUrl,
    status: page.status,
    headers: page.headers,
    html: page.text,
    htmlBytes: page.bytes,
    latencyMs: page.latencyMs,
    robotsTxt,
    llmsTxt,
    fetchedAt: new Date().toISOString(),
    error: page.error,
  };
}

export { normalizeUrl, getText, looksLikeHtml };
