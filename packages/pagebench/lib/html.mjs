/** Lightweight, dependency-free HTML inspection helpers for PageBench (edge/raw-HTML mode). */
import { byteLength } from "./bytes.mjs";

const ENTITY_MAP = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', hellip: "...", copy: "(c)", reg: "(R)", trade: "(TM)" };

export function decodeEntities(input) {
  return String(input || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code) => {
    if (code[0] === "#") {
      const n = code[1] && code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITY_MAP[code.toLowerCase()] ?? m;
  });
}

export function stripTags(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|section|article|li|tr|h[1-6]|br|header|footer|main|nav|details|summary)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  ).replace(/[ \t\r\f\v]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

export function wordCount(text) {
  const t = String(text || "").trim();
  if (!t) return 0;
  // Works for space-delimited scripts; CJK characters count individually.
  const cjk = (t.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
  const latin = t.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g, " ").match(/[A-Za-z0-9][A-Za-z0-9'’._-]*/g) || [];
  return latin.length + cjk;
}

export function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const body = String(tag || "").replace(/^<\s*[a-zA-Z0-9-]+/, "").replace(/\/?>$/, "");
  let m;
  while ((m = re.exec(body))) {
    const name = m[1].toLowerCase();
    if (name === "/") continue;
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

export function extractMeta(html) {
  const src = String(html || "");
  const titleM = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const meta = (key) => {
    const re = new RegExp(`<meta\\b[^>]*(?:name|property|itemprop)\\s*=\\s*["']${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`, "i");
    const m = src.match(re);
    if (!m) return "";
    const a = parseAttrs(m[0]);
    return a.content || "";
  };
  const canonicalM = src.match(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i);
  const h1Matches = [...src.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const headings = [];
  for (const m of src.matchAll(/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (text) headings.push({ level: Number(m[1][1]), text: text.slice(0, 180) });
  }
  const imgTags = [...src.matchAll(/<img\b[^>]*>/gi)];
  const images = imgTags.map((m) => {
    const a = parseAttrs(m[0]);
    return { src: a.src || a["data-src"] || "", alt: a.alt ?? "", width: a.width || "", height: a.height || "", loading: a.loading || "" };
  });
  const lang = (src.match(/<html\b[^>]*\blang\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
  const dir = (src.match(/<html\b[^>]*\bdir\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
  return {
    title: decodeEntities((titleM ? titleM[1] : "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim(),
    description: meta("description"),
    robots: meta("robots"),
    viewport: meta("viewport"),
    ogTitle: meta("og:title"),
    ogDescription: meta("og:description"),
    ogImage: meta("og:image"),
    twitterCard: meta("twitter:card"),
    canonical: canonicalM ? parseAttrs(canonicalM[0]).href || "" : "",
    lang, dir,
    h1s: h1Matches.map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()).filter(Boolean),
    headings: headings.slice(0, 60),
    images,
    totalImages: images.length,
    missingDimensions: images.filter((i) => i.src && (!i.width || !i.height)).length,
    missingAlt: images.filter((i) => i.src && !String(i.alt || "").trim()).length,
    lazyImages: images.filter((i) => /lazy/i.test(i.loading)).length,
  };
}

/** Resolve the document's first <base href> against the page URL ("" when absent/invalid/non-http). */
export function resolveBaseHref(html, pageUrl) {
  const m = String(html || "").match(/<base\b[^>]*>/i);
  if (!m) return "";
  const href = (parseAttrs(m[0]).href || "").trim();
  if (!href) return "";
  try {
    const resolved = new URL(href, pageUrl);
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.href : "";
  } catch {
    return "";
  }
}

export function extractScripts(html, baseUrl) {
  const src = String(html || "");
  const base = (() => { try { return new URL(baseUrl); } catch { return null; } })();
  // <base href> governs how relative and protocol-relative asset URLs resolve (first <base> wins).
  const resolveBase = resolveBaseHref(src, baseUrl) || baseUrl;
  const headClose = src.search(/<\/head\s*>/i);
  const headEnd = headClose > -1 ? headClose : Math.min(src.length, 12000);
  const scripts = [];
  for (const m of src.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = parseAttrs(m[1] || "");
    const index = m.index || 0;
    const rawSrc = attrs.src || "";
    let resolved = "";
    let host = "";
    let firstParty = true;
    if (rawSrc) {
      try {
        const u = new URL(rawSrc, resolveBase);
        resolved = u.href;
        host = u.hostname.replace(/^www\./, "");
        firstParty = base ? (u.hostname.replace(/^www\./, "") === base.hostname.replace(/^www\./, "")) : false;
      } catch { resolved = rawSrc; host = "(invalid)"; firstParty = false; }
    }
    const type = (attrs.type || "").toLowerCase();
    const isJsonLd = type === "application/ld+json";
    const inline = m[2] || "";
    const inHead = index < headEnd;
    const async = "async" in attrs;
    const defer = "defer" in attrs;
    const blocking = !!rawSrc && inHead && !async && !defer && type !== "module";
    scripts.push({
      index, inHead, external: !!rawSrc, src: resolved, host, firstParty,
      async, defer, blocking, type: attrs.type || "",
      id: attrs.id || "",
      inlineBytes: isJsonLd || rawSrc ? 0 : byteLength(inline),
      totalInlineBytes: byteLength(inline),
      isJsonLd,
      inlineSample: !rawSrc && !isJsonLd ? inline : "",
      rawAttrs: m[1] || "",
    });
  }
  return scripts;
}

export function extractJsonLd(html) {
  const blocks = [];
  for (const m of String(html || "").matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const raw = m[1].trim();
    try {
      blocks.push({ ok: true, raw, data: JSON.parse(raw), error: "" });
    } catch (e) {
      blocks.push({ ok: false, raw, data: null, error: e.message });
    }
  }
  return blocks;
}

export function flattenJsonLd(data) {
  const out = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node !== "object") return;
    if (node["@graph"]) visit(node["@graph"]);
    out.push(node);
    for (const key of ["mainEntity", "itemListElement", "hasPart", "offers", "review", "aggregateRating", "publisher", "author", "address"]) {
      if (node[key]) visit(node[key]);
    }
  };
  visit(data);
  return out;
}

export function looksLikeFaqQuestion(q) {
  const text = String(q || "").trim();
  if (!text) return false;
  if (/[?]\s*$/.test(text)) return true;
  if (!/^(?:how|what|why|when|where|which|who|whom|whose|can|could|do|does|did|is|are|was|were|should|shall|will|would|may|might|must|have|has|am)\b/i.test(text)) return false;
  return text.split(/\s+/).length >= 3;
}

export function extractFaqFromDetails(html) {
  const faqs = [];
  for (const m of String(html || "").matchAll(/<details\b[^>]*>([\s\S]*?)<\/details>/gi)) {
    const inner = m[1];
    const qM = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
    if (!qM) continue;
    const q = decodeEntities(qM[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    const a = decodeEntities(inner.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/i, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    // `<details>` is also how mobile nav menus and code disclosures are built. A FAQPage whose
    // entries are nav labels is invalid structured data, so only question-shaped summaries count.
    if (q && a && looksLikeFaqQuestion(q)) faqs.push({ q, a });
  }
  return faqs;
}

export function extractVisibleLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();
  const src = String(html || "");
  const resolveBase = resolveBaseHref(src, baseUrl) || baseUrl;
  for (const m of src.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const a = parseAttrs(m[1] || "");
    const href = (a.href || "").trim();
    if (!href || href.startsWith("#") || /^(?:javascript|mailto|tel|data|blob):/i.test(href)) continue;
    let resolved = href;
    try { resolved = new URL(href, resolveBase).href; } catch {}
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    links.push({ href: resolved, text: text.slice(0, 100) });
  }
  return links;
}

/** Read text from head/meta/OG; returns a compact summary object used by patches + reports. */
export function buildPageProfile(html, url) {
  const meta = extractMeta(html);
  const scripts = extractScripts(html, url);
  const jsonLd = extractJsonLd(html);
  const text = stripTags(html);
  const words = wordCount(text);
  return { meta, scripts, jsonLd, words, faqs: extractFaqFromDetails(html), links: extractVisibleLinks(html, url) };
}
