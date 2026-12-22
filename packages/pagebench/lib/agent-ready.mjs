/**
 * PageBench agent-ready intent kernel - pure ESM, ZERO node:* imports.
 *
 * One page, one commercial intent, at most three highest-leverage blockers and a surgical
 * < 1 KB patch (paid tiers). Runs identically in the hosted Cloudflare Worker
 * (`POST /api/agent-ready`) and the local MCP server (`diagnose_intent`).
 *
 * Honest limits:
 *  - confidence is always "static_html": no JavaScript execution, no layout/occlusion checks.
 *    `unverifiedChecks: ["js_hydration", "layout_occlusion"]` is always emitted so callers
 *    know what a raw-HTML pass cannot prove.
 *  - Free tier returns { ready, intent, confidence, blockers[] } and never receives the patch
 *    or receipt. Existing PageBench licenses ($49 Founder / $79 Agency, PB1 or Polar key)
 *    unlock minimalPatch + sha256 receipt; the receipt is a content digest, not a signature.
 *  - Nothing here fetches the network or applies a patch. Fetching stays in the caller so the
 *    Worker keeps its SSRF/WAF/cache path and MCP keeps its local fetch path.
 */
import { analyzeRobots, validateLlmsTxt, analyzeJsonLd, analyzeSsrParity } from "./geo.mjs";
import { extractMeta, extractJsonLd, flattenJsonLd, stripTags, parseAttrs } from "./html.mjs";
import { byteLength } from "./bytes.mjs";

export const SCHEMA = "pagebench/agent-ready/v1";
export const RECEIPT_SCHEMA = "pagebench/receipt/v1";
export const INTENTS = ["checkout", "lead_capture", "booking", "pricing", "ai_citation"];
export const UNVERIFIED_CHECKS = ["js_hydration", "layout_occlusion"];
export const MAX_PATCH_BYTES = 1024;

/** Public Polar checkout links for the existing PageBench SKUs (no new SKUs). */
export const PAGEBENCH_CHECKOUT = {
  founder: "https://buy.polar.sh/polar_cl_yHvlMg60EBaYBWEKf00Y3P2HCdrFsiZ9u3R8C0LO7b4",
  agency: "https://buy.polar.sh/polar_cl_Vz5QstlOY6XbtfSMQ1NRP5Bd5FNmEsk9SUsj808SmzP",
  remediation: "https://buy.polar.sh/polar_cl_J5mJ6GAFmdc6OOFDYUgmKsCW5jKf6gMFdDzmy2NZ7qj",
};

/** Blocker codes only unfixable by an HTML snippet -> $149 remediation CTA. */
export const REMEDIATION_CODES = ["CSR_EMPTY_SHELL", "WAF_CHALLENGE"];

/** Intent-specific blocker codes documented for consumers/tests. */
export const INTENT_BLOCKER_CODES = {
  shared: ["WAF_CHALLENGE", "HTTP_ERROR", "CSR_EMPTY_SHELL", "NOINDEX"],
  checkout: ["NO_CHECKOUT_ACTION", "NO_OFFER_SCHEMA", "MISSING_AVAILABILITY"],
  lead_capture: ["NO_FORM_ACTION", "NO_EMAIL_FIELD", "NO_SUBMIT_CONTROL"],
  booking: ["NO_BOOKING_ACTION", "PHONE_NOT_TAPPABLE"],
  pricing: ["NO_PRICE_SIGNAL", "NO_OFFER_SCHEMA", "NO_PRICING_LINK"],
  ai_citation: ["ROBOTS_AI_BLOCKED", "NO_JSONLD", "INVALID_JSONLD", "JSONLD_INCOMPLETE", "MISSING_LLMS_TXT", "LLMS_TXT_ISSUES", "MISSING_META_DESCRIPTION", "MISSING_H1", "THIN_STATIC_CONTENT"],
};

const TIERS = ["free", "founder", "agency"];
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

const WAF_BODY_RE = /just a moment(?:\.\.\.|…)|attention required!\s*\|\s*cloudflare|\/cdn-cgi\/challenge-platform\/|enable javascript and cookies to continue|checking your browser before accessing|cf-browser-verification|geo\.captcha-delivery\.com|dd-captcha|captcha-delivery|captcha\.datadome|px-captcha|perimeterx|human\.com\/captcha|captcha\.awswaf\.com|awswaf|incapsula incident|request unsuccessful\.\s*incapsula/i;

export function isIntent(value) {
  return INTENTS.includes(String(value || ""));
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  if (!key) return "";
  const value = headers[key];
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

function normalizeTypes(t) {
  const arr = Array.isArray(t) ? t : t ? [t] : [];
  return arr.map((x) => String(x).replace(/^https?:\/\/schema\.org\//, "").replace(/^schema:/, ""));
}

function compact(value, max) {
  const s = String(value || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, Math.max(0, max - 1)).trimEnd() + "…" : s;
}

function escapeHtml(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function jsonLdSnippet(obj) {
  const json = JSON.stringify(obj).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">${json}</script>`;
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return ""; }
}

function pathOf(url) {
  try { return new URL(url).pathname || "/"; } catch { return "/"; }
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function pickName(meta, url) {
  const raw = meta.ogTitle || meta.title || (meta.h1s && meta.h1s[0]) || hostOf(url) || "Site";
  const first = String(raw).split(/\s[-|–—]\s/)[0].trim();
  return compact(first || raw, 80);
}

function firstSentence(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const m = clean.match(/^(.{20,200}?[.!?])(?:\s|$)/);
  return compact(m ? m[1] : clean, 160);
}

function firstPrice(text) {
  const t = String(text || "");
  const patterns = [
    [/(?:US\$|\$|€|£)\s?(\d[\d,]*(?:\.\d{1,2})?)/, null],
    [/\b(USD|EUR|GBP)\s?(\d[\d,]*(?:\.\d{1,2})?)/i, "pre"],
    [/(\d[\d,]*(?:\.\d{1,2})?)\s?(USD|EUR|GBP)\b/i, "post"],
  ];
  for (const [re, mode] of patterns) {
    const m = t.match(re);
    if (!m) continue;
    if (mode === "pre") return { price: m[2].replace(/,/g, ""), currency: m[1].toUpperCase() };
    if (mode === "post") return { price: m[1].replace(/,/g, ""), currency: m[2].toUpperCase() };
    const sym = m[0].trim().charAt(0);
    const currency = sym === "€" ? "EUR" : sym === "£" ? "GBP" : "USD";
    return { price: m[1].replace(/,/g, ""), currency };
  }
  return null;
}

function extractPhone(text) {
  const re = /(?:\+?\d[\d\s().-]{7,}\d)/g;
  for (const m of String(text || "").matchAll(re)) {
    const raw = m[0].trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 9 && digits.length <= 15) return { raw, tel: `${raw.startsWith("+") ? "+" : ""}${digits}` };
  }
  return null;
}

function collectForms(html) {
  const forms = [];
  for (const m of String(html || "").matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)) {
    const attrs = parseAttrs(`<form ${m[1] || ""}>`);
    const inner = m[2] || "";
    const inputs = [...inner.matchAll(/<input\b[^>]*>/gi)].map((x) => parseAttrs(x[0]));
    const hasSubmit = /<button\b[^>]*>/i.test(inner) || /<input\b[^>]*type\s*=\s*["']submit["'][^>]*>/i.test(inner);
    const hasEmail = inputs.some((a) => String(a.type || "").toLowerCase() === "email" || /email|e-mail/i.test(`${a.name || ""} ${a.id || ""} ${a.autocomplete || ""} ${a.placeholder || ""}`));
    forms.push({ action: String(attrs.action || "").trim(), method: String(attrs.method || "get").toLowerCase(), inputs, hasSubmit, hasEmail });
  }
  return forms;
}

function collectActions(html, url) {
  const actions = [];
  for (const m of String(html || "").matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
    const attrs = parseAttrs(`<${m[1]} ${m[2] || ""}>`);
    let href = String(attrs.href || "").trim();
    const rawHref = href;
    if (href && !/^(?:javascript|mailto|tel|data|blob):/i.test(href) && !href.startsWith("#")) {
      try { href = new URL(href, url).href; } catch {}
    }
    actions.push({ tag: m[1].toLowerCase(), href, rawHref, text: compact(stripTags(m[3]), 120) });
  }
  return actions;
}

function validEndpoint(value) {
  const v = String(value || "").trim();
  if (!v || v.startsWith("#")) return false;
  if (/^(?:javascript|mailto|tel|data|blob):/i.test(v)) return false;
  return true;
}

function urlLooksCheckout(href) {
  try {
    const u = new URL(href);
    if (/(?:^|\.)(?:buy\.stripe\.com|checkout\.stripe\.com|checkout\.shopify\.com|paypal\.com|gumroad\.com|lemonsqueezy\.com|polar\.sh|square\.link|shop\.app)$/i.test(u.hostname)) return true;
    if (/myshopify\.com$/i.test(u.hostname) && /\/(?:cart|checkout|products?)\b/i.test(u.pathname)) return true;
    if (/(?:^|\/)(?:cart|checkout|basket|orders?|pay|payment|purchase|buy)(?:\/|$)/i.test(u.pathname)) return true;
  } catch {}
  return false;
}

function urlLooksBooking(href) {
  try {
    const u = new URL(href);
    if (/(?:^|\.)(?:calendly\.com|cal\.com|zocdoc\.com|acuityscheduling\.com|setmore\.com|booksy\.com|squareup\.com|savvycal\.com|tidycal\.com|youcanbook\.me|reserve\.google\.com|opentable\.com|resy\.com|mindbodyonline\.com)$/i.test(u.hostname)) return true;
    if (/hubspot\.com$/i.test(u.hostname) && /\/meetings?\b/i.test(u.pathname)) return true;
    if (/(?:^|\/)(?:book(?:ing)?|schedule|appointments?|reserve|reservations?|calendar|meetings?)(?:\/|$)/i.test(u.pathname)) return true;
  } catch {}
  return false;
}

function urlLooksPricing(href) {
  try {
    return /(?:^|\/)(?:pricing|plans?|packages?)(?:\/|$)/i.test(new URL(href).pathname);
  } catch {
    return false;
  }
}

const CHECKOUT_TEXT_RE = /\b(?:check\s?out|add to cart|buy now|purchase(?: now)?|order now|place order|pay now|complete (?:order|purchase)|proceed to (?:checkout|payment))\b/i;
const BOOKING_TEXT_RE = /\b(?:book(?: now| online| a| an| your)?|schedule(?: a| an| now| online)?|make an appointment|request an appointment|reserve|reservations?)\b/i;
const PRICING_TEXT_RE = /\b(?:pricing|plans|packages|price list)\b/i;
const PRICE_CUE_RE = /(?:US\$|\$|€|£)\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s?(?:USD|EUR|GBP)\b|\b(?:USD|EUR|GBP)\s?\d/i;

function offerFacts(jsonLdBlocks) {
  let hasOffer = false;
  let hasAvailability = false;
  let first = null;
  for (const b of jsonLdBlocks) {
    if (!b || !b.ok) continue;
    for (const node of flattenJsonLd(b.data)) {
      if (!node || typeof node !== "object" || Array.isArray(node)) continue;
      const types = normalizeTypes(node["@type"]);
      const isProduct = types.includes("Product");
      const isOfferish = types.includes("Offer") || types.includes("AggregateOffer");
      if (!isProduct && !isOfferish) continue;
      const rawOffers = node.offers !== undefined ? (Array.isArray(node.offers) ? node.offers : [node.offers]) : (isOfferish ? [node] : []);
      for (const o of rawOffers) {
        if (!o || typeof o !== "object") continue;
        const rawPrice = o.price !== undefined && o.price !== null && String(o.price).trim() !== "" ? String(o.price).trim() : (o.lowPrice !== undefined && o.lowPrice !== null ? String(o.lowPrice).trim() : "");
        const currency = o.priceCurrency ? String(o.priceCurrency).trim() : "";
        const badPrice = /REPLACE|PLACEHOLDER|TODO|TBD/i.test(rawPrice);
        if (rawPrice && currency && !badPrice) {
          if (!hasOffer) first = { price: rawPrice, currency, type: isProduct ? "Product" : "Offer" };
          hasOffer = true;
        }
        if (o.availability || node.availability) hasAvailability = true;
      }
    }
  }
  return { hasOffer, hasAvailability, first };
}

function wafBlocked(html, status, headers) {
  const body = String(html || "");
  const nonOk = status < 200 || status >= 300;
  const cfMitigated = headerValue(headers, "cf-mitigated").toLowerCase();
  const awsWaf = headerValue(headers, "x-amzn-waf-action").toLowerCase();
  if (nonOk) {
    if (cfMitigated.includes("challenge") || ["captcha", "challenge", "block"].includes(awsWaf)) return true;
    return WAF_BODY_RE.test(body.slice(0, 32768));
  }
  const small = body.length < 32768;
  if (!small || /<(?:main|article)\b/i.test(body)) return false;
  const visible = body.replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (visible.length >= 1500) return false;
  return WAF_BODY_RE.test(body.slice(0, 32768));
}

// ---------------------------------------------------------------------------
// Minimal patch builders (each capped well under 1 KB)
// ---------------------------------------------------------------------------

function buildLlmsPatch(ctx) {
  const { url, meta, text, actions } = ctx;
  const origin = originOf(url) || url;
  const name = pickName(meta, url);
  const summary = compact(meta.description || meta.ogDescription || firstSentence(text) || `${name} - public site at ${origin}`, 160);
  const lines = [`# ${name}`, "", `> ${summary}`, "", "## Pages", "", `- [Home](${origin}/)`];
  const seen = new Set([`${origin}/`]);
  for (const a of actions) {
    if (lines.length >= 11) break;
    if (!a.href || !a.href.startsWith(origin + "/")) continue;
    if (/\.(?:png|jpe?g|webp|svg|pdf|zip|mp4|css|js)$/i.test(a.href)) continue;
    const href = a.href.split("#")[0];
    if (seen.has(href)) continue;
    seen.add(href);
    const title = compact((a.text || pathOf(href) || "Page").replace(/[\[\]]/g, ""), 50);
    lines.push(`- [${title}](${href})`);
  }
  let snippet = lines.join("\n") + "\n";
  while (byteLength(snippet) > MAX_PATCH_BYTES && lines.length > 4) {
    lines.pop();
    snippet = lines.join("\n") + "\n";
  }
  return { type: "llms_txt", language: "markdown", snippet };
}

function buildRobotsPatch(ctx) {
  const blocked = (ctx.robots && ctx.robots.summary && ctx.robots.summary.answerBlocked) || [];
  const lines = ["# PageBench patch: allow AI answer crawlers in robots.txt", ""];
  for (const name of blocked.slice(0, 8)) {
    lines.push(`User-agent: ${name}`, "Allow: /", "");
  }
  if (!lines[lines.length - 1]) lines.pop();
  return { type: "robots_allow", language: "text", snippet: lines.join("\n") + "\n" };
}

function buildJsonLdOrganizationPatch(ctx) {
  const { url, meta, text } = ctx;
  const obj = { "@context": "https://schema.org", "@type": "Organization", name: pickName(meta, url), url: originOf(url) || url };
  const desc = compact(meta.description || meta.ogDescription || firstSentence(text), 160);
  if (desc) obj.description = desc;
  return { type: "jsonld_organization", language: "html", snippet: jsonLdSnippet(obj) };
}

function buildOfferPatch(ctx, { price, currency, availability = false, note = "" } = {}) {
  const { url, meta, text } = ctx;
  const p = price ? { price, currency } : (firstPrice(text) || { price: "0.00", currency: "USD" });
  const obj = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: pickName(meta, url),
    offers: {
      "@type": "Offer",
      price: p.price,
      priceCurrency: p.currency,
      url,
    },
  };
  if (availability) obj.offers.availability = "https://schema.org/InStock";
  const comment = note || (price ? "" : "PageBench patch: replace price with your real price before publishing");
  const snippet = `${comment ? `<!-- ${comment} -->\n` : ""}${jsonLdSnippet(obj)}`;
  return { type: "jsonld_offer", language: "html", snippet };
}

function buildLeadFormPatch(ctx, { includeForm = true } = {}) {
  const action = ctx.contactAction || "/contact";
  if (!includeForm) {
    return { type: "email_field", language: "html", snippet: `<label>Email <input type="email" name="email" required></label>` };
  }
  const snippet = [
    "<!-- PageBench patch: point action at your real form handler -->",
    `<form action="${escapeHtml(action)}" method="post">`,
    `  <label>Email <input type="email" name="email" required></label>`,
    `  <button type="submit">Send</button>`,
    "</form>",
  ].join("\n");
  return { type: "lead_form_html", language: "html", snippet };
}

function buildPatchForCode(code, ctx) {
  switch (code) {
    case "ROBOTS_AI_BLOCKED":
      return buildRobotsPatch(ctx);
    case "MISSING_LLMS_TXT":
    case "LLMS_TXT_ISSUES":
      return buildLlmsPatch(ctx);
    case "NO_JSONLD":
      return buildJsonLdOrganizationPatch(ctx);
    case "MISSING_META_DESCRIPTION": {
      const summary = compact(ctx.meta.description || ctx.meta.ogDescription || firstSentence(ctx.text) || ctx.meta.title || pickName(ctx.meta, ctx.url), 155);
      return { type: "meta_description", language: "html", snippet: `<meta name="description" content="${escapeHtml(summary)}">` };
    }
    case "MISSING_H1":
      return { type: "h1", language: "html", snippet: `<h1>${escapeHtml(pickName(ctx.meta, ctx.url))}</h1>` };
    case "NO_CHECKOUT_ACTION":
      return {
        type: "checkout_form",
        language: "html",
        snippet: ["<!-- PageBench patch: wire action to your real checkout endpoint -->", `<form action="/checkout" method="post">`, `  <button type="submit">Buy now</button>`, "</form>"].join("\n"),
      };
    case "NO_OFFER_SCHEMA": {
      const p = firstPrice(ctx.text);
      return buildOfferPatch(ctx, p ? { price: p.price, currency: p.currency } : { note: "PageBench patch: replace 0.00 with your real price before publishing" });
    }
    case "MISSING_AVAILABILITY": {
      const first = ctx.offers && ctx.offers.first;
      return buildOfferPatch(ctx, { price: first ? first.price : undefined, currency: first ? first.currency : undefined, availability: true, note: "PageBench patch: set availability to InStock, OutOfStock or PreOrder" });
    }
    case "NO_PRICE_SIGNAL":
      return {
        type: "price_line",
        language: "html",
        snippet: ["<!-- PageBench patch: replace 0 with your real starting price -->", `<p class="price">From <strong>$0</strong>/mo - <a href="/pricing">see all plans</a></p>`].join("\n"),
      };
    case "NO_PRICING_LINK":
      return { type: "pricing_link", language: "html", snippet: `<a href="/pricing">Pricing</a>` };
    case "NO_FORM_ACTION":
      return buildLeadFormPatch(ctx, { includeForm: true });
    case "NO_EMAIL_FIELD":
      return buildLeadFormPatch(ctx, { includeForm: ctx.forms.length === 0 });
    case "NO_SUBMIT_CONTROL":
      return { type: "submit_button", language: "html", snippet: `<button type="submit">Send</button>` };
    case "NO_BOOKING_ACTION":
      return {
        type: "booking_link",
        language: "html",
        snippet: ["<!-- PageBench patch: point href at your booking page or use tel:+... -->", `<a href="/book">Book an appointment</a>`].join("\n"),
      };
    case "PHONE_NOT_TAPPABLE":
      return ctx.phone
        ? { type: "tel_link", language: "html", snippet: `<a href="tel:${escapeHtml(ctx.phone.tel)}">${escapeHtml(ctx.phone.raw)}</a>` }
        : null;
    case "NOINDEX":
      if (ctx.metaNoindex && !ctx.headerNoindex) {
        return { type: "meta_robots", language: "html", snippet: `<meta name="robots" content="index,follow,max-image-preview:large">` };
      }
      return null;
    default:
      return null;
  }
}

function buildMinimalPatch(blockers, ctx) {
  for (const b of blockers) {
    const patch = buildPatchForCode(b.code, ctx);
    if (!patch) continue;
    const bytes = byteLength(patch.snippet);
    if (!bytes || bytes > MAX_PATCH_BYTES) continue;
    return { type: patch.type, language: patch.language, snippet: patch.snippet, bytes };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Canonical JSON + sha256 (WebCrypto, Worker-safe)
// ---------------------------------------------------------------------------

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function receiptPayload({ url, intent, ready, blockers, htmlSha256, generatedAt }) {
  return { schema: SCHEMA, url, intent, ready, blockerCodes: blockers.map((b) => b.code), htmlSha256, generatedAt };
}

export async function computeReceiptDigest(input) {
  return sha256Hex(canonicalJson(receiptPayload(input)));
}

// ---------------------------------------------------------------------------
// Main kernel
// ---------------------------------------------------------------------------

/**
 * Diagnose one page for one commercial intent from static HTML.
 *
 * @param {object} input
 * @param {string} input.url           Page URL (http/https).
 * @param {string} input.intent        One of INTENTS.
 * @param {string} [input.html]        Raw HTML response.
 * @param {string|null} [input.robotsTxt]
 * @param {string|null} [input.llmsTxt]
 * @param {number} [input.status]      HTTP status (default 200).
 * @param {object|Headers} [input.headers]
 * @param {"free"|"founder"|"agency"} [input.tier]  Existing PageBench license tier.
 * @param {string} [input.now]         ISO timestamp override for deterministic tests.
 */
export async function diagnoseIntent({
  url,
  intent,
  html = "",
  robotsTxt = null,
  llmsTxt = null,
  status = 200,
  headers = {},
  tier = "free",
  now = null,
} = {}) {
  const urlStr = String(url || "").trim();
  let parsedUrl;
  try { parsedUrl = new URL(urlStr); } catch { throw new TypeError("url must be a valid http(s) URL"); }
  if (!/^https?:$/.test(parsedUrl.protocol)) throw new TypeError("url must be an http(s) URL");
  const intentStr = String(intent || "").trim();
  if (!isIntent(intentStr)) throw new RangeError(`intent must be one of: ${INTENTS.join(", ")}`);
  const tierStr = TIERS.includes(tier) ? tier : "free";
  const src = String(html || "");
  const statusNum = Number.isFinite(Number(status)) ? Number(status) : 200;
  const generatedAt = now ? new Date(now).toISOString() : new Date().toISOString();

  const meta = extractMeta(src);
  const jsonLdBlocks = extractJsonLd(src);
  const jsonld = analyzeJsonLd(jsonLdBlocks);
  const robots = analyzeRobots(robotsTxt);
  const llms = validateLlmsTxt(llmsTxt);
  const ssr = analyzeSsrParity(src, null);
  const text = stripTags(src);
  const actions = collectActions(src, urlStr);
  const forms = collectForms(src);
  const offers = offerFacts(jsonLdBlocks);
  const headerNoindex = /(?:^|[\s,;])(?:noindex|none)(?:$|[\s,;])/i.test(headerValue(headers, "x-robots-tag"));
  const metaNoindex = /(?:^|[\s,;])(?:noindex|none)(?:$|[\s,;])/i.test(String(meta.robots || ""));
  const noindex = metaNoindex || headerNoindex;
  const rawWords = ssr.rawWords;
  const csrShell = ssr.verdict === "likely-spa-blind" || (rawWords < 15 && /__NEXT_DATA__|__NUXT__|data-reactroot|id\s*=\s*["'](?:root|app|__next)["']/i.test(src));

  const blockers = [];
  const add = (code, severity, detail, fix) => blockers.push({ code, severity, detail, fix });

  if (wafBlocked(src, statusNum, headers)) {
    add("WAF_CHALLENGE", "high", "The response is a WAF/bot challenge interstitial, not the real page.", "Allow PageBenchBot and AI answer crawlers through the WAF for GET requests, or run the local browser pass.");
  } else if (statusNum < 200 || statusNum >= 300) {
    add("HTTP_ERROR", "high", `The page answered with HTTP ${statusNum}.`, "Serve the page with HTTP 200 to crawlers and agents.");
  } else if (csrShell) {
    add("CSR_EMPTY_SHELL", "high", `Client-rendered shell: raw HTML exposes only ~${rawWords} words${ssr.csrHints.length ? ` (${ssr.csrHints.join("; ")})` : ""}. Agents that do not execute JavaScript see almost nothing.`, "Server-render or pre-render the core copy, prices and forms into the HTML response.");
    if (noindex) add("NOINDEX", "high", "Page is marked noindex (meta robots or X-Robots-Tag header); search and AI engines will not cite it.", "Remove noindex from the meta robots tag or X-Robots-Tag header.");
  } else {
    if (noindex) {
      add("NOINDEX", "high", `Page is marked noindex via ${headerNoindex ? "X-Robots-Tag header" : "meta robots tag"}; search and AI engines will not cite it.`, "Remove noindex from the meta robots tag or X-Robots-Tag response header.");
    }
    const verifiedOffer = offers.hasOffer;

    if (intentStr === "checkout") {
      const hasFormAction = forms.some((f) => validEndpoint(f.action));
      const hasCheckoutAction = actions.some((a) => (a.href && urlLooksCheckout(a.href)) || (a.href && CHECKOUT_TEXT_RE.test(a.text)) || (a.tag === "button" && CHECKOUT_TEXT_RE.test(a.text))) || hasFormAction;
      if (!hasCheckoutAction) {
        add("NO_CHECKOUT_ACTION", "high", "No <form action> checkout endpoint and no cart/checkout/Stripe/Shopify link found in the static HTML.", "Expose a real checkout path: a <form action=\"...\"> posting to your checkout endpoint, or a visible link to your cart/checkout.");
      }
      if (!verifiedOffer) {
        add("NO_OFFER_SCHEMA", "high", "No Product/Offer JSON-LD with price and priceCurrency found; agents cannot read the item and price reliably.", "Add Product/Offer JSON-LD with name, price, priceCurrency and availability.");
      } else if (!offers.hasAvailability) {
        add("MISSING_AVAILABILITY", "medium", "Product/Offer JSON-LD has price but no availability (e.g. InStock).", "Add \"availability\": \"https://schema.org/InStock\" (or the real stock state) to the Offer.");
      }
    } else if (intentStr === "lead_capture") {
      const hasFormAction = forms.some((f) => validEndpoint(f.action));
      const hasEmail = forms.some((f) => f.hasEmail);
      if (!hasFormAction) {
        add("NO_FORM_ACTION", "high", forms.length === 0 ? "No <form> found in the static HTML." : "A <form> exists but has no usable action endpoint.", "Add a <form action=\"/contact\" method=\"post\"> (or your CRM endpoint) so agents can submit a lead.");
      }
      if (!hasEmail) {
        add("NO_EMAIL_FIELD", "high", "No email input found in the static HTML form.", "Add <input type=\"email\" name=\"email\" required> inside the form.");
      }
      if (forms.length > 0 && !forms.some((f) => f.hasSubmit)) {
        add("NO_SUBMIT_CONTROL", "medium", "The form has no submit button.", "Add <button type=\"submit\">Send</button> to the form.");
      }
    } else if (intentStr === "booking") {
      const hasTel = actions.some((a) => /^tel:/i.test(a.rawHref || a.href || ""));
      const hasBooking = actions.some((a) => (a.href && urlLooksBooking(a.href)) || ((a.href || a.tag === "button") && BOOKING_TEXT_RE.test(a.text))) || forms.some((f) => /book|appointment|reserve|schedule/i.test(f.action));
      if (!hasTel && !hasBooking) {
        add("NO_BOOKING_ACTION", "high", "No tel: link, scheduler link (Calendly/Cal.com/etc.) or booking/schedule link found in the static HTML.", "Add a tel: link and a visible link to your booking page (e.g. /book or your scheduler).");
      }
      const phone = extractPhone(text);
      if (phone && !hasTel) {
        add("PHONE_NOT_TAPPABLE", "medium", `Phone number "${phone.raw}" appears in the copy but is not a tel: link.`, "Wrap the phone number in <a href=\"tel:...\"> so mobile agents and users can call directly.");
      }
    } else if (intentStr === "pricing") {
      const hasPriceCue = PRICE_CUE_RE.test(text);
      const hasPricingLink = actions.some((a) => (a.href && urlLooksPricing(a.href)) || (a.href && PRICING_TEXT_RE.test(a.text))) || /(?:^|\/)(?:pricing|plans?|packages?)(?:\/|$)/i.test(pathOf(urlStr));
      if (!verifiedOffer && !hasPriceCue) {
        add("NO_PRICE_SIGNAL", "high", "No prices or currency cues in static HTML and no Offer/Product JSON-LD with price and priceCurrency.", "Show starting prices in static HTML and add Offer/Product JSON-LD with price and priceCurrency.");
      } else if (hasPriceCue && !verifiedOffer) {
        add("NO_OFFER_SCHEMA", "medium", "Prices are visible in copy but not exposed as Offer/Product JSON-LD.", "Add Offer/Product JSON-LD with price and priceCurrency extracted from the visible prices.");
      }
      if (!hasPricingLink) {
        add("NO_PRICING_LINK", "medium", "No dedicated pricing/plans link found in the static HTML.", "Add a crawlable <a href=\"/pricing\">Pricing</a> link.");
      }
    } else if (intentStr === "ai_citation") {
      const blockedAnswer = robots.summary.answerBlocked || [];
      if (blockedAnswer.length) {
        add("ROBOTS_AI_BLOCKED", "high", `AI answer crawlers are blocked from the homepage by robots.txt: ${blockedAnswer.join(", ")}.`, "Allow answer/retrieval crawlers in robots.txt (see minimal patch) while keeping any training-crawler policy separate.");
      }
      if (!llms.present) {
        add("MISSING_LLMS_TXT", "medium", "No /llms.txt file found.", "Publish /llms.txt with an H1 title, a blockquote summary and H2 sections linking key pages.");
      } else if (!llms.valid) {
        add("LLMS_TXT_ISSUES", "medium", `llms.txt has ${llms.issues.length} issue(s): ${compact(llms.issues[0], 140)}`, "Fix the llms.txt structure errors so it passes validation.");
      }
      if (jsonld.errors.length) {
        add("INVALID_JSONLD", "medium", `JSON-LD parse error(s): ${compact(jsonld.errors[0], 140)}`, "Fix the JSON-LD syntax so parsers can read your entities.");
      } else if (!jsonld.present) {
        add("NO_JSONLD", "medium", "No JSON-LD structured data found.", "Add Organization/WebSite JSON-LD using only observed title, description and URL.");
      } else if (jsonld.invalidCount > 0) {
        const firstInvalid = jsonld.entities.find((e) => !e.valid);
        add("JSONLD_INCOMPLETE", "medium", `${jsonld.invalidCount} JSON-LD entit${jsonld.invalidCount === 1 ? "y is" : "ies are"} missing required fields${firstInvalid ? ` (${firstInvalid.type}: ${firstInvalid.missing.slice(0, 3).join(", ")})` : ""}.`, "Complete the missing required JSON-LD fields reported above.");
      }
      if (!meta.description) {
        add("MISSING_META_DESCRIPTION", "medium", "Missing meta description.", "Add <meta name=\"description\" content=\"...\"> summarising the page.");
      }
      if (!meta.h1s || meta.h1s.length === 0) {
        add("MISSING_H1", "low", "No H1 heading found in the raw HTML.", "Add one clear <h1> matching the page topic.");
      }
      if (rawWords < 40) {
        add("THIN_STATIC_CONTENT", "medium", `Raw HTML exposes only ~${rawWords} words of body copy.`, "Server-render enough body copy for non-JS crawlers to understand and cite the page.");
      }
    }
  }

  blockers.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const ready = !blockers.some((b) => b.severity === "high");
  const top = blockers.slice(0, 3);

  const paid = tierStr === "founder" || tierStr === "agency";
  const patchCtx = {
    url: urlStr, meta, text, actions, forms, offers, robots, phone: extractPhone(text),
    contactAction: (() => {
      const hit = actions.find((a) => a.href && /(?:contact|demo|signup|get-started|quote|inquiry|enquire)/i.test(a.href));
      if (!hit) return "/contact";
      try { return new URL(hit.href).pathname || "/contact"; } catch { return "/contact"; }
    })(),
    metaNoindex, headerNoindex,
  };

  const result = {
    schema: SCHEMA,
    ok: true,
    url: urlStr,
    intent: intentStr,
    ready,
    tier: tierStr,
    licenseValid: paid,
    confidence: "static_html",
    unverifiedChecks: [...UNVERIFIED_CHECKS],
    blockers: top,
  };

  if (paid) {
    result.minimalPatch = buildMinimalPatch(top, patchCtx);
    const htmlSha256 = await sha256Hex(src);
    const digest = await computeReceiptDigest({ url: urlStr, intent: intentStr, ready, blockers: top, htmlSha256, generatedAt });
    result.receipt = { schema: RECEIPT_SCHEMA, algorithm: "sha256", digest };
  }

  const unfixable = blockers.some((b) => REMEDIATION_CODES.includes(b.code));
  if (unfixable) {
    result.cta = { type: "remediation_pack", priceUsd: 149, url: PAGEBENCH_CHECKOUT.remediation };
  } else if (tierStr === "free") {
    result.cta = { type: "founder_unlock", priceUsd: 49, url: PAGEBENCH_CHECKOUT.founder };
  }

  result.generatedAt = generatedAt;
  return result;
}

export { byteLength };
