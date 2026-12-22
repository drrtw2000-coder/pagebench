/**
 * PageBench core analyzer — combines raw-HTML inspection, vendor attribution and GEO analysis
 * into one report object plus copy-ready patch artifacts.
 */
import { buildPageProfile, extractMeta, extractScripts, extractJsonLd, stripTags, parseAttrs, decodeEntities } from "./html.mjs";
import { analyzeGeo, robotsRecommendation } from "./geo.mjs";
import { attributeVendors, matchVendor } from "./vendors.mjs";
import { byteLength } from "./bytes.mjs";

const CATEGORY_LABELS = {
  platform: "Commerce platform", analytics: "Analytics", heatmaps: "Session replay / heatmaps", ads: "Ad & pixels",
  support: "Chat & support", marketing: "Email / SMS / marketing", forms: "Forms", reviews: "Reviews / UGC",
  loyalty: "Loyalty", subscriptions: "Subscriptions", returns: "Returns", shipping: "Shipping", payment: "Payments / BNPL",
  personalization: "Personalization", merchandising: "Search & merchandising", experimentation: "A/B testing",
  consent: "Cookie consent", observability: "Monitoring / RUM", media: "Video / media", scheduling: "Scheduling",
  cdn: "Third-party CDN", other: "Other",
};

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function analyzeScripts(profile, url, network = null) {
  const originHost = hostOf(url);
  const scripts = profile.scripts.filter((s) => !s.isJsonLd);
  const rawExternal = scripts.filter((s) => s.external);
  // The same external URL can appear twice (lazy-load + duplicate tag, GTM re-injection).
  // Count and attribute each origin+pathname once; surface duplicates as their own low finding.
  const seenSrc = new Set();
  const external = [];
  let duplicateExternal = 0;
  for (const s of rawExternal) {
    let key = s.src || "";
    try { const u = new URL(key); key = `${u.origin.toLowerCase()}${u.pathname.toLowerCase()}`; } catch {}
    if (key && seenSrc.has(key)) { duplicateExternal++; continue; }
    if (key) seenSrc.add(key);
    external.push(s);
  }
  const inline = scripts.filter((s) => !s.external);
  const hosts = new Map();
  for (const s of external) hosts.set(s.host, (hosts.get(s.host) || 0) + 1);
  const thirdPartyHosts = [...hosts.entries()].filter(([h]) => h && h !== originHost).sort((a, b) => b[1] - a[1]);
  const firstPartyHosts = [...hosts.entries()].filter(([h]) => h === originHost);
  const blocking = external.filter((s) => s.blocking);
  const inlineBytes = inline.reduce((n, s) => n + s.inlineBytes, 0);
  const requestUrls = (network && Array.isArray(network.requests)) ? network.requests : (network && Array.isArray(network.urls) ? network.urls : []);
  const vendors = attributeVendors({ scripts: external, requests: requestUrls });
  // include vendor evidence from meta generator + inline code
  const generator = (String(profile.meta.rawHtml || "") || "").match(/<meta\b[^>]*name=["']generator["'][^>]*content=["']([^"']+)["']/i);
  const vendorsByCategory = new Map();
  for (const v of vendors) {
    const list = vendorsByCategory.get(v.category) || [];
    list.push(v);
    vendorsByCategory.set(v.category, list);
  }
  const overlaps = [...vendorsByCategory.entries()].filter(([cat, list]) => list.length > 1 && !["platform", "cdn", "analytics"].includes(cat))
    .map(([cat, list]) => ({ category: cat, label: CATEGORY_LABELS[cat] || cat, vendors: list.map((x) => x.vendor), idea: overlapIdea(cat, list) }));

  const findings = [];
  if (blocking.length) findings.push({ severity: blocking.length > 2 ? "high" : "medium", msg: `${blocking.length} render-blocking external script(s) in <head>: ${blocking.slice(0, 5).map((s) => s.host || s.src).join(", ")}. Add defer/async or move to the end of <body>.` });
  if (thirdPartyHosts.length > 8) findings.push({ severity: "high", msg: `${thirdPartyHosts.length} third-party script hosts on first load — each adds DNS/TLS/JS cost and privacy surface. Start with the lowest-value tags.` });
  else if (thirdPartyHosts.length > 4) findings.push({ severity: "medium", msg: `${thirdPartyHosts.length} third-party script hosts on first load. Audit which ones actually influence revenue.` });
  if (external.length > 25) findings.push({ severity: "medium", msg: `${external.length} external scripts referenced in HTML — high tag sprawl.` });
  if (inlineBytes > 40 * 1024) findings.push({ severity: "low", msg: `${(inlineBytes / 1024).toFixed(1)} KB of inline JavaScript — hard to cache and can delay parse.` });
  if (duplicateExternal > 0) findings.push({ severity: "low", msg: `${duplicateExternal} duplicate external <script> tag(s) point at the same file — remove the repeats so the browser loads and runs them once.` });
  if (overlaps.length) for (const o of overlaps) findings.push({ severity: "medium", msg: `Overlapping ${o.label}: ${o.vendors.join(" + ")}. ${o.idea}` });
  if (!findings.length) findings.push({ severity: "info", msg: "No blocking scripts or obvious vendor overlap detected in raw HTML." });

  let score = 100;
  score -= Math.min(30, blocking.length * 9);
  score -= Math.min(28, Math.max(0, thirdPartyHosts.length - 4) * 4);
  score -= Math.min(12, Math.max(0, external.length - 15) * 1);
  score -= inlineBytes > 60 * 1024 ? 8 : inlineBytes > 30 * 1024 ? 4 : 0;
  score -= Math.min(12, overlaps.length * 6);
  score = Math.max(0, Math.min(100, Math.round(score)));

  return {
    score,
    counts: { total: scripts.length, external: external.length, inline: inline.length, duplicateTags: duplicateExternal, blocking: blocking.length, inlineKB: Math.round((inlineBytes / 1024) * 10) / 10, module: external.filter((s) => s.type === "module").length, async: external.filter((s) => s.async).length, defer: external.filter((s) => s.defer).length },
    externalScripts: external.slice(0, 80).map((s) => ({ src: s.src, host: s.host, firstParty: s.firstParty, blocking: s.blocking, async: s.async, defer: s.defer, vendor: (matchVendor(s.src) || {}).vendor || "", inHead: s.inHead })),
    thirdPartyHosts: thirdPartyHosts.map(([host, count]) => ({ host, scripts: count })),
    firstPartyHosts: firstPartyHosts.map(([host, count]) => ({ host, scripts: count })),
    vendors: vendors.map((v) => ({ ...v, categoryLabel: CATEGORY_LABELS[v.category] || v.category })),
    overlaps,
    findings,
  };
}

function overlapIdea(cat, list) {
  const names = list.map((v) => v.vendor).join(" and ");
  if (cat === "reviews") return `Two review widgets (${names}) usually means one was left installed after switching. Removing one cuts JS and avoids split review counts.`;
  if (cat === "support") return `Multiple chat widgets (${names}) compete for the same visitors. Keep one primary channel.`;
  if (cat === "marketing") return `Several marketing tags (${names}) can double-fire forms/popups. Decide which tool owns email/SMS capture.`;
  if (cat === "heatmaps") return `Multiple session-replay scripts (${names}) record the same sessions twice. Consolidate to one.`;
  if (cat === "ads") return `Ad pixels (${names}) are loaded on every page view — verify each platform still has active spend.`;
  if (cat === "loyalty") return `Multiple loyalty tools (${names}) split points/members. Pick one source of truth.`;
  return `Multiple ${CATEGORY_LABELS[cat] || cat} vendors (${names}) may overlap in function — confirm each is still needed.`;
}

function analyzeMeta(html, meta, profile) {
  const findings = [];
  const titleLen = (meta.title || "").trim().length;
  if (titleLen < 15) findings.push({ severity: "medium", msg: titleLen ? `Title is short (${titleLen} chars): "${meta.title}".` : "Missing <title>." });
  else if (titleLen > 65) findings.push({ severity: "low", msg: `Title is ${titleLen} chars; search snippets usually truncate around 60-65.` });
  const descLen = (meta.description || "").trim().length;
  if (!descLen) findings.push({ severity: "medium", msg: "Missing meta description." });
  else if (descLen < 50) findings.push({ severity: "low", msg: `Meta description is short (${descLen} chars).` });
  else if (descLen > 170) findings.push({ severity: "low", msg: `Meta description is ${descLen} chars; aim for ~150-160.` });
  if (meta.h1s.length !== 1) findings.push({ severity: meta.h1s.length ? "medium" : "high", msg: meta.h1s.length ? `${meta.h1s.length} H1 headings — use a single clear H1.` : "No H1 heading found." });
  if (!meta.viewport || !/width\s*=\s*device-width/i.test(meta.viewport)) findings.push({ severity: "high", msg: "Missing or invalid mobile viewport meta (width=device-width, initial-scale=1)." });
  if (!meta.lang) findings.push({ severity: "low", msg: "Missing <html lang> attribute." });
  if (!meta.canonical) findings.push({ severity: "low", msg: "No canonical link — duplicates can dilute search signals." });
  if (!meta.ogTitle || !meta.ogImage) findings.push({ severity: "medium", msg: "Missing Open Graph title and/or image." });
  if (meta.missingDimensions > 0) findings.push({ severity: meta.missingDimensions > 5 ? "high" : "medium", msg: `${meta.missingDimensions} of ${meta.totalImages} <img> tags lack width/height (CLS risk).` });
  if (meta.missingAlt > 0) findings.push({ severity: meta.missingAlt > 5 ? "medium" : "low", msg: `${meta.missingAlt} image(s) missing alt text.` });
  const noindex = /noindex/i.test(meta.robots || "");
  if (noindex) findings.push({ severity: "high", msg: `Meta robots says "${meta.robots}" — page is excluded from search indexes.` });

  let score = 100;
  for (const f of findings) score -= f.severity === "high" ? 16 : f.severity === "medium" ? 9 : 4;
  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, titleLength: titleLen, descriptionLength: descLen, noindex, findings };
}

function buildLlmsDraft({ url, profile, geo }) {
  const origin = (() => { try { return new URL(url).origin; } catch { return ""; } })();
  const name = (profile.meta.ogTitle || profile.meta.title || hostOf(url) || "Site").split(/\s[-|—]\s/)[0].trim();
  const summary = profile.meta.description || profile.meta.ogDescription || "";
  const links = [];
  const seen = new Set();
  for (const l of profile.links) {
    try {
      const u = new URL(l.href);
      if (u.origin !== origin) continue;
      if (/\.(png|jpe?g|webp|svg|pdf|zip|mp4|css|js)$/i.test(u.pathname)) continue;
      u.hash = "";
      const href = u.pathname === "/" ? "/" : u.pathname.replace(/\/$/, "");
      if (seen.has(href)) continue;
      seen.add(href);
      links.push({ title: (l.text || href).replace(/[\[\]]/g, "").slice(0, 80), href });
      if (links.length >= 12) break;
    } catch {}
  }
  const lines = [`# ${name}`, "", summary ? `> ${summary}` : `> ${name} — public site at ${origin}`, ""];
  const keyPages = links.filter((l) => l.href !== "/").slice(0, 8);
  if (keyPages.length) {
    lines.push("## Key pages", "");
    for (const l of keyPages) lines.push(`- [${l.title}](${l.href})`);
    lines.push("");
  }
  if (profile.faqs && profile.faqs.length) {
    lines.push("## Questions customers ask", "");
    for (const f of profile.faqs.slice(0, 6)) lines.push(`- ${f.q}`);
    lines.push("");
  }
  lines.push("## Notes", "", "- Draft generated by PageBench from visible page content. Review before publishing at /llms.txt.");
  return lines.join("\n");
}

function buildJsonLdDraft({ url, profile, geo }) {
  const blocks = [];
  const origin = (() => { try { return new URL(url).origin; } catch { return ""; } })();
  const existing = new Set(geo.jsonld.types);
  const title = profile.meta.title || hostOf(url);
  const desc = profile.meta.description || "";
  if (!existing.has("Organization")) {
    const org = { "@context": "https://schema.org", "@type": "Organization", name: (profile.meta.ogTitle || title).split(/\s[-|—]\s/)[0].trim(), url: origin || url };
    if (desc) org.description = desc;
    if (profile.meta.ogImage) org.logo = profile.meta.ogImage;
    blocks.push({ kind: "Organization", note: "Starter entity block using only observed title/description/OG image. Add legal name, logo, and sameAs profiles before publishing.", json: org });
  }
  if (!existing.has("WebSite")) {
    blocks.push({ kind: "WebSite", note: "Site-level entity with the observed site name and URL.", json: { "@context": "https://schema.org", "@type": "WebSite", name: (profile.meta.ogTitle || title).split(/\s[-|—]\s/)[0].trim(), url: origin || url, inLanguage: profile.meta.lang || undefined } });
  }
  if (profile.faqs && profile.faqs.length >= 2 && !existing.has("FAQPage")) {
    const faq = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: profile.faqs.slice(0, 12).map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };
    blocks.push({ kind: "FAQPage", note: `Generated from ${Math.min(profile.faqs.length, 12)} visible FAQ blocks — no invented Q&A.`, json: faq });
  }
  return blocks;
}

export function analyzePage({ url, html, headers = {}, robotsTxt = null, llmsTxt = null, network = null, renderedText = null, fetchedAt = new Date().toISOString(), status = 200, latencyMs = null }) {
  const profile = buildPageProfile(html, url);
  profile.meta.rawHtml = html;
  const scripts = analyzeScripts(profile, url, network);
  const meta = analyzeMeta(html, profile.meta, profile);
  const geo = analyzeGeo({ html, url, robotsTxt, llmsTxt, blocks: profile.jsonLd, page: profile, renderedText });
  const overall = Math.round(geo.score * 0.42 + scripts.score * 0.33 + meta.score * 0.25);
  const patches = {
    llmsDraft: buildLlmsDraft({ url, profile, geo }),
    jsonLdDraft: buildJsonLdDraft({ url, profile, geo }),
    robotsRecommendation: robotsRecommendation(geo.robots),
    imageChecklist: profile.meta.images.filter((i) => i.src && (!i.width || !i.height)).slice(0, 30).map((i) => ({ src: i.src, alt: i.alt, issue: !i.width && !i.height ? "missing width + height" : (!i.width ? "missing width" : "missing height") })),
    imageAltChecklist: profile.meta.images.filter((i) => i.src && !String(i.alt || "").trim()).slice(0, 30).map((i) => ({ src: i.src, issue: "missing alt" })),
  };
  const finalUrl = url;
  const origin = (() => { try { return new URL(finalUrl).origin; } catch { return ""; } })();
  return {
    product: "PageBench",
    version: "0.1.0",
    mode: renderedText != null ? "cdp" : "raw-html",
    fetchedAt,
    url: finalUrl, origin, status, latencyMs,
    headers: { contentType: headers["content-type"] || headers["Content-Type"] || "", cacheControl: headers["cache-control"] || headers["Cache-Control"] || "", server: headers["server"] || headers["Server"] || "" },
    htmlBytes: byteLength(html),
    title: profile.meta.title,
    scores: { overall, geo: geo.score, scripts: scripts.score, meta: meta.score },
    meta: {
      title: profile.meta.title, description: profile.meta.description, canonical: profile.meta.canonical, robots: profile.meta.robots,
      viewport: profile.meta.viewport, lang: profile.meta.lang, h1s: profile.meta.h1s, ogTitle: profile.meta.ogTitle, ogImage: profile.meta.ogImage,
      twitterCard: profile.meta.twitterCard, totalImages: profile.meta.totalImages, missingDimensions: profile.meta.missingDimensions, missingAlt: profile.meta.missingAlt,
      wordCount: profile.words, headings: profile.meta.headings.slice(0, 24),
      detail: meta,
    },
    scripts, geo: { ...geo, robots: { ...geo.robots, rawBytes: geo.robots.bytes }, llms: { ...geo.llms } },
    patches,
    profile: { links: profile.links.slice(0, 40), faqs: profile.faqs.slice(0, 12) },
  };
}

export { CATEGORY_LABELS };
