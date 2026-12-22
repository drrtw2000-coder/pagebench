/**
 * PageBench — AI-search readiness ("GEO") analyzers.
 * Pure functions, zero dependencies. Handles robots.txt AI-bot access, llms.txt,
 * JSON-LD validation, and SSR parity heuristics.
 */

export const AI_BOTS = [
  { name: "OAI-SearchBot", operator: "OpenAI", purpose: "ChatGPT search index", tier: "answer" },
  { name: "ChatGPT-User", operator: "OpenAI", purpose: "User-triggered browsing in ChatGPT", tier: "answer" },
  { name: "PerplexityBot", operator: "Perplexity", purpose: "Perplexity search index", tier: "answer" },
  { name: "Claude-User", operator: "Anthropic", purpose: "User-triggered browsing in Claude", tier: "answer" },
  { name: "DuckAssistBot", operator: "DuckDuckGo", purpose: "DuckDuckGo AI answers", tier: "answer" },
  { name: "GPTBot", operator: "OpenAI", purpose: "Model training crawl", tier: "training" },
  { name: "ClaudeBot", operator: "Anthropic", purpose: "Model training crawl", tier: "training" },
  { name: "Google-Extended", operator: "Google", purpose: "Gemini / Vertex training control", tier: "training" },
  { name: "Applebot-Extended", operator: "Apple", purpose: "Apple Intelligence training", tier: "training" },
  { name: "CCBot", operator: "Common Crawl", purpose: "Open crawl corpus", tier: "training" },
  { name: "Bytespider", operator: "ByteDance", purpose: "Crawl", tier: "training" },
  { name: "Amazonbot", operator: "Amazon", purpose: "Crawl / Alexa", tier: "training" },
  { name: "Meta-ExternalAgent", operator: "Meta", purpose: "AI crawl", tier: "training" },
  { name: "cohere-ai", operator: "Cohere", purpose: "Crawl", tier: "training" },
];

/** Parse robots.txt into groups: { agents:[lowercase], rules:[{allow, path}], crawlDelay? , sitemaps, rawLines } */
export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "sitemap") { sitemaps.push(value); lastWasAgent = false; continue; }
    if (!["user-agent", "allow", "disallow", "crawl-delay", "clean-param", "host"].includes(field)) continue;
    if (field === "user-agent") {
      if (!lastWasAgent || !current) { current = { agents: [], rules: [], crawlDelay: null }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue; // rule before any user-agent line: ignore
    if (field === "allow" || field === "disallow") current.rules.push({ allow: field === "allow", path: value });
    else if (field === "crawl-delay") { const n = Number(value); if (Number.isFinite(n)) current.crawlDelay = n; }
  }
  return { groups, sitemaps };
}

const rootMatches = (rulePath) => {
  if (rulePath === "") return false; // empty Disallow = allow all
  if (!rulePath.startsWith("/")) return false;
  // Treat wildcard suffixes conservatively: "/*" blocks root, "/admin" does not.
  if (rulePath === "/") return true;
  if (/^\/\*?$/.test(rulePath)) return true;
  return false;
};

function groupRootAccess(group) {
  // Longest matching rule for "/" wins; ties go to allow (Google semantics).
  let best = null;
  for (const r of group.rules) {
    if (!rootMatches(r.path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  if (best) return best.allow ? "allowed" : "blocked";
  return group.rules.some((r) => !r.allow && r.path) ? "partial" : "allowed";
}

/** Analyze AI crawler access from robots.txt text. */
export function analyzeRobots(robotsTxt) {
  const present = typeof robotsTxt === "string" && robotsTxt.trim().length > 0;
  const parsed = present ? parseRobots(robotsTxt) : { groups: [], sitemaps: [] };
  const wildcard = parsed.groups.find((g) => g.agents.includes("*")) || null;
  const bots = AI_BOTS.map((bot) => {
    const lower = bot.name.toLowerCase();
    const explicit = parsed.groups.find((g) => g.agents.includes(lower));
    const group = explicit || wildcard;
    if (!group) return { ...bot, status: "unspecified", directive: "none", group: "none", rules: [] };
    const status = groupRootAccess(group);
    return {
      ...bot, status,
      group: explicit ? "explicit" : "wildcard",
      directive: group.rules.filter((r) => r.allow !== !r.allow).length || 0,
      rules: group.rules.filter((r) => r.path).slice(0, 12),
    };
  });
  const answer = bots.filter((b) => b.tier === "answer");
  const training = bots.filter((b) => b.tier === "training");
  return {
    present, sitemaps: parsed.sitemaps, groups: parsed.groups.length, bots,
    summary: {
      answerBlocked: answer.filter((b) => b.status === "blocked").map((b) => b.name),
      answerPartial: answer.filter((b) => b.status === "partial").map((b) => b.name),
      trainingBlocked: training.filter((b) => b.status === "blocked").map((b) => b.name),
      aiBlockedTotal: bots.filter((b) => b.status === "blocked").length,
    },
  };
}

/** Validate an llms.txt file. Spec: https://llmstxt.org/ (Markdown, H1 + summary + H2 link lists). */
export function validateLlmsTxt(text) {
  const issues = [];
  if (typeof text !== "string" || !text.trim()) {
    return { present: false, valid: false, score: 0, title: "", summary: "", sections: [], links: 0, issues: ["No /llms.txt file found (optional emerging standard for LLM-friendly site summaries)."] };
  }
  if (text.length > 100000) issues.push(`File is ${(text.length / 1024).toFixed(0)} KB; keep llms.txt concise (< 50 KB recommended).`);
  const lines = text.split(/\r?\n/);
  const titleM = lines.find((l) => /^#\s+/.test(l));
  if (!titleM) issues.push("Missing H1 title (`# Site or project name`).");
  const summaryM = lines.find((l) => /^>\s*/.test(l));
  if (!summaryM) issues.push("Missing blockquote summary (`> One-paragraph description`).");
  const sections = [];
  let current = null;
  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)/);
    if (h2) { current = { heading: h2[1].trim(), links: [] }; sections.push(current); continue; }
    const link = line.match(/^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)(?:\s*:\s*(.*))?$/);
    if (link) {
      const item = { title: link[1].trim(), url: link[2].trim(), desc: (link[3] || "").trim() };
      if (!/^https?:\/\//i.test(item.url) && !item.url.startsWith("/")) issues.push(`Link URL is not absolute or root-relative: ${item.url}`);
      if (current) current.links.push(item);
      else issues.push(`Link "${item.title}" appears before any H2 section.`);
    }
  }
  if (!sections.length) issues.push("No H2 sections (e.g., `## Pages`, `## Products`, `## FAQ`).");
  const links = sections.reduce((n, s) => n + s.links.length, 0);
  if (sections.length && links === 0) issues.push("No optional-link entries (`- [Title](https://...) : description`).");
  if (/\b(TODO|TBD|PLACEHOLDER|REPLACE_ME)\b/i.test(text)) issues.push("Contains placeholder text (TODO/TBD/PLACEHOLDER).");
  const score = Math.max(0, 100 - issues.length * 18);
  return {
    present: true, valid: issues.length === 0, score,
    title: titleM ? titleM.replace(/^#\s+/, "").trim() : "",
    summary: summaryM ? summaryM.replace(/^>\s*/, "").trim() : "",
    sections, links, issues,
  };
}

const REQUIRED_FIELDS = {
  Organization: ["name", "url"],
  WebSite: ["name", "url"],
  LocalBusiness: ["name", "address"],
  Product: ["name", "offers"],
  Offer: ["price", "priceCurrency"],
  FAQPage: ["mainEntity"],
  Article: ["headline", "author", "datePublished"],
  BlogPosting: ["headline", "author", "datePublished"],
  BreadcrumbList: ["itemListElement"],
  Event: ["name", "startDate", "location"],
  Review: ["itemReviewed", "reviewRating", "author"],
  AggregateRating: ["ratingValue"],
  HowTo: ["name", "step"],
  VideoObject: ["name", "thumbnailUrl", "uploadDate"],
  Recipe: ["name", "image"],
};
const RECOMMENDED_FIELDS = {
  Organization: ["logo", "description", "sameAs"],
  WebSite: ["potentialAction"],
  LocalBusiness: ["telephone", "openingHours", "url", "geo", "priceRange"],
  Product: ["image", "description", "brand", "sku", "aggregateRating", "review"],
  Offer: ["availability", "url"],
  FAQPage: ["mainEntity"],
  Article: ["image", "publisher", "dateModified"],
  BlogPosting: ["image", "publisher"],
  BreadcrumbList: ["itemListElement"],
  Event: ["endDate", "image", "offers", "performer"],
  HowTo: ["step"],
  VideoObject: ["description", "contentUrl", "embedUrl"],
};
// Whole-token placeholders only: a substring match used to flag ordinary copy such as
// "replace the seal" or "replacement part" inside valid Product / FAQPage schema.
const PLACEHOLDER_RE = /\b(?:REPLACE_ME|REPLACEME|YOUR_[A-Z0-9_]+|TODO|TBD|PLACEHOLDER|CHANGEME)\b|example\.com/i;

const has = (v) => !(v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0));
const isPlaceholder = (v) => typeof v === "string" && PLACEHOLDER_RE.test(v);

function offerMissing(offers) {
  if (!has(offers)) return ["price", "priceCurrency"];
  const list = Array.isArray(offers) ? offers : [offers];
  const missing = new Set();
  for (const o of list) {
    if (typeof o === "number" || typeof o === "string") { missing.add("priceCurrency"); missing.add("availability (recommended)"); continue; }
    if (!has(o.price)) missing.add("price");
    if (!has(o.priceCurrency)) missing.add("priceCurrency");
    if (!has(o.availability)) missing.add("availability (recommended)");
    if (isPlaceholder(o.price) || String(o.price).includes("REPLACE")) missing.add("price (placeholder)");
  }
  return [...missing];
}

function addressMissing(addr) {
  if (!has(addr)) return ["address"];
  if (typeof addr === "string") return [];
  const need = ["streetAddress", "addressLocality", "addressRegion", "postalCode", "addressCountry"];
  return need.filter((k) => !has(addr[k]));
}

function questionMissing(q) {
  if (!has(q.name)) return ["name"];
  const ans = Array.isArray(q.acceptedAnswer) ? q.acceptedAnswer[0] : q.acceptedAnswer;
  if (!ans || !has(ans.text)) return ["acceptedAnswer.text"];
  return [];
}

export function analyzeJsonLd(input) {
  const blocks = [];
  const errors = [];
  const entities = [];
  // Accept either raw HTML or an array from extractJsonLd(): [{ ok, raw, data, error }]
  const parsedBlocks = [];
  if (Array.isArray(input)) {
    for (const b of input) {
      if (b && b.ok) parsedBlocks.push({ ok: true, data: b.data, raw: b.raw || "" });
      else parsedBlocks.push({ ok: false, raw: (b && b.raw) || "", error: (b && b.error) || "parse error" });
    }
  } else {
    const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(String(input || "")))) {
      const raw = m[1].trim();
      if (!raw) { parsedBlocks.push({ ok: false, raw, error: "empty script" }); continue; }
      try { parsedBlocks.push({ ok: true, raw, data: JSON.parse(raw) }); }
      catch (e) { parsedBlocks.push({ ok: false, raw, error: e.message }); }
    }
  }
  const seenIds = new Set();
  let idx = 0;
  for (const b of parsedBlocks) {
    idx++;
    if (!b.ok) { errors.push(`Block ${idx}: invalid JSON (${b.error})`); blocks.push(idx); continue; }
    const data = b.data;
    blocks.push(idx);
    const visit = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (node["@graph"]) visit(node["@graph"]);
      const t = node["@type"];
      const types = Array.isArray(t) ? t : t ? [String(t)] : [];
      for (const rawType of types) {
        const clean = String(rawType).replace(/^https?:\/\/schema\.org\//, "").replace(/^schema:/, "");
        if (!REQUIRED_FIELDS[clean] && !RECOMMENDED_FIELDS[clean]) continue;
        // Deduplicate repeated @graph nodes (same @id + type across blocks, e.g. Yoast + plugin output).
        if (node["@id"]) {
          const idKey = `${node["@id"]}::${clean}`;
          if (seenIds.has(idKey)) continue;
          seenIds.add(idKey);
        }
        const required = REQUIRED_FIELDS[clean] || [];
        const recommended = RECOMMENDED_FIELDS[clean] || [];
        const missing = [];
        const missingRecommended = [];
        for (const f of required) {
          if (!has(node[f])) missing.push(f);
          else if (isPlaceholder(JSON.stringify(node[f]))) missing.push(`${f} (placeholder)`);
        }
        for (const f of recommended) if (!has(node[f])) missingRecommended.push(f);
        if (clean === "Product" && has(node.offers)) { /* validated below via Offer expansion */ }
        if (clean === "Offer") for (const x of offerMissing(node)) missing.push(x);
        if (clean === "Product") for (const x of offerMissing(node.offers)) if (!missing.includes(x)) missing.push(`offers.${x}`);
        if (clean === "LocalBusiness" && has(node.address)) for (const x of addressMissing(node.address)) missing.push(`address.${x}`);
        if (clean === "FAQPage" && Array.isArray(node.mainEntity)) {
          node.mainEntity.forEach((q, i) => { for (const x of questionMissing(q)) missing.push(`mainEntity[${i}].${x}`); });
        }
        if (clean === "FAQPage" && has(node.mainEntity) && !Array.isArray(node.mainEntity)) missing.push("mainEntity (should be array)");
        entities.push({ block: idx, type: clean, valid: missing.length === 0, missing: [...new Set(missing)], missingRecommended: [...new Set(missingRecommended)], name: node.name || node.headline || "" });
        // nested Offer objects inside Product
        if (clean === "Product" && has(node.offers)) {
          const offers = Array.isArray(node.offers) ? node.offers : [node.offers];
          for (const o of offers) if (o && typeof o === "object") {
            const om = offerMissing(o);
            entities.push({ block: idx, type: "Offer", valid: om.length === 0, missing: om, missingRecommended: ["url"], name: "" });
          }
        }
      }
    };
    visit(data);
  }
  const types = [...new Set(entities.map((e) => e.type))];
  const invalid = entities.filter((e) => !e.valid);
  return {
    present: blocks.length > 0, blocks: blocks.length, errors, entities, types,
    valid: blocks.length > 0 && errors.length === 0 && invalid.length === 0,
    invalidCount: invalid.length,
  };
}

export function analyzeSsrParity(rawHtml, renderedText) {
  const rawWords = wordCount(stripForWords(rawHtml));
  const renderedWords = renderedText ? wordCount(renderedText) : 0;
  let parity = null;
  if (renderedWords > 0) parity = Math.min(1, rawWords / renderedWords);
  const html = String(rawHtml || "");
  const csrHints = [];
  if (/__NEXT_DATA__|__NUXT__|__remixContext|data-reactroot|id=["'](?:root|app|__next)["'][^>]*>\s*<\/(?:div|main)>|<ng-version\s*=/i.test(html)) csrHints.push("framework/root marker");
  if (/<noscript[^>]*>[^<]*(enable javascript|javascript is required|turn on javascript)/i.test(html)) csrHints.push("noscript JavaScript warning");
  let verdict = "unknown";
  if (renderedWords > 0) {
    // Judge parity only when the rendered page has enough copy to compare against
    // (short static pages are not SPAs just because they have few words).
    if (renderedWords < 120) verdict = "good";
    else if (parity < 0.25 && rawWords < 50) verdict = "spa-blind";
    else if (parity < 0.5) verdict = "partial";
    else verdict = "good";
  } else if (rawWords < 40 && csrHints.length) {
    // Edge/raw mode has no rendered word count: only flag a clear client-rendered shell.
    verdict = "likely-spa-blind";
  }
  return { rawWords, renderedWords, parity: parity === null ? null : Math.round(parity * 100), verdict, csrHints };
}

function stripForWords(html) {
  return String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|canvas)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#\d+|#x[0-9a-f]+);/gi, " ");
}

function wordCount(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return 0;
  // Count whitespace-separated tokens plus CJK characters.
  const cjk = (t.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
  const rest = t.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g, " ");
  const words = rest.match(/[A-Za-z0-9][A-Za-z0-9'._-]*/g) || [];
  return words.length + cjk;
}

/** Infer which schema types a page likely should have, from observable page cues (no guessing of facts). */
export function inferSchemaNeeds({ meta, faqs, pageText, hasPriceCues, hasLocalCues }) {
  const needs = [];
  const types = new Set();
  if (faqs && faqs.length >= 2) { types.add("FAQPage"); needs.push({ type: "FAQPage", evidence: `${faqs.length} Q&A blocks visible` }); }
  if (hasPriceCues) { types.add("Product"); needs.push({ type: "Product", evidence: "price/pricing cues in copy" }); }
  if (hasLocalCues) { types.add("LocalBusiness"); needs.push({ type: "LocalBusiness", evidence: "address/phone cues in copy" }); }
  return { needs, types: [...types], meta, faqs, pageText, hasPriceCues, hasLocalCues };
}

/** Suggested robots.txt additions for AI crawlers (never auto-applied; always review). */
export function robotsRecommendation(robots) {
  const bots = (robots && robots.bots) || [];
  const blockedAnswer = bots.filter((b) => b.tier === "answer" && b.status === "blocked");
  const lines = ["# PageBench recommendation — review before applying."];
  if (blockedAnswer.length) {
    lines.push(`# Currently blocked from the homepage: ${blockedAnswer.map((b) => b.name).join(", ")}`);
    lines.push("# If you want to be cited in AI answers, allow answer/retrieval crawlers (not necessarily training crawlers):");
    for (const b of blockedAnswer) lines.push(`User-agent: ${b.name}`, "Allow: /", "");
  } else if (!robots || !robots.present) {
    lines.push("# No robots.txt found; crawlers default to allowed. A permissive starter:", "User-agent: *", "Allow: /", "");
  } else {
    lines.push("# No AI answer crawlers are blocked from the homepage. Keep it that way unless you have a policy reason.");
  }
  lines.push("# Optional: publish an LLM-readable index at /llms.txt (draft included in this bundle)");
  return lines.join("\n");
}

const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 };

/**
 * Combined GEO (AI-search readiness) score 0-100 plus prioritized findings.
 * Weighting: robots access 20, llms.txt 12, JSON-LD 28, SSR/text 25, meta 15.
 */
export function analyzeGeo({ html, url, robotsTxt = null, llmsTxt = null, blocks = null, page = {}, renderedText = null }) {
  const robots = analyzeRobots(robotsTxt);
  const llms = validateLlmsTxt(llmsTxt);
  const jsonld = analyzeJsonLd(blocks != null ? blocks : html);
  const ssr = analyzeSsrParity(html, renderedText);
  const metaChecks = [];
  const meta = page.meta || {};
  if (!meta.description) metaChecks.push({ severity: "medium", msg: "Missing meta description (used in search snippets and AI summaries)." });
  if (!meta.ogTitle || !meta.ogImage) metaChecks.push({ severity: "low", msg: "Missing Open Graph title/image (affects link previews when pages are shared)." });
  const h1s = meta.h1s || [];
  if (h1s.length !== 1) metaChecks.push({ severity: "low", msg: `Found ${h1s.length} H1 headings; use one clear H1 for entity extraction.` });
  if (!meta.lang) metaChecks.push({ severity: "low", msg: "html lang attribute is missing." });

  const findings = [];
  if (!robots.present) findings.push({ severity: "low", msg: "No robots.txt found; AI crawlers default to allowed." });
  if (robots.summary.answerBlocked.length) findings.push({ severity: "high", msg: `AI search/answer crawlers blocked from the homepage: ${robots.summary.answerBlocked.join(", ")}. These pages cannot be cited in those assistants.` });
  if (robots.summary.answerPartial.length) findings.push({ severity: "low", msg: `AI answer crawlers see partial path rules: ${robots.summary.answerPartial.join(", ")}.` });
  if (robots.summary.trainingBlocked.length) findings.push({ severity: "info", msg: `AI training crawlers blocked: ${robots.summary.trainingBlocked.join(", ")} (policy choice; does not block search citations).` });
  if (robots.present && robots.sitemaps.length === 0) findings.push({ severity: "low", msg: "robots.txt lists no Sitemap directive." });
  for (const f of llms.issues) findings.push({ severity: llms.present ? "medium" : "medium", msg: f });
  if (jsonld.errors.length) for (const e of jsonld.errors) findings.push({ severity: "high", msg: `JSON-LD ${e}` });
  const seenMissing = new Set();
  for (const e of jsonld.entities) {
    if (e.valid) continue;
    const key = `${e.type}:${e.missing.join(",")}`;
    if (seenMissing.has(key)) continue;
    seenMissing.add(key);
    findings.push({ severity: ["Offer", "Product", "FAQPage", "LocalBusiness"].includes(e.type) ? "high" : "medium", msg: `${e.type} schema is missing: ${e.missing.join(", ")}${e.name ? ` ("${e.name}")` : ""}.` });
  }
  if (!jsonld.present) findings.push({ severity: "medium", msg: "No JSON-LD structured data found. Search engines and AI assistants cannot reliably extract products, FAQs, reviews or entities." });
  if (page.faqs && page.faqs.length >= 2 && !jsonld.types.includes("FAQPage")) findings.push({ severity: "medium", msg: `Page has ${page.faqs.length} visible Q&A blocks but no FAQPage schema.` });
  if (ssr.verdict === "spa-blind") findings.push({ severity: "high", msg: `Raw HTML exposes only ${ssr.rawWords} words vs ${ssr.renderedWords} rendered (${ssr.parity}% parity). Crawlers that do not execute JavaScript may miss most of the page.` });
  else if (ssr.verdict === "partial") findings.push({ severity: "medium", msg: `Raw HTML exposes ${ssr.parity}% of the rendered copy. Consider server-rendering key content.` });
  else if (ssr.verdict === "likely-spa-blind") findings.push({ severity: "high", msg: `Client-rendered shell: raw HTML exposes only ~${ssr.rawWords} words with client-rendering markers (${ssr.csrHints.join("; ")}). Crawlers that do not execute JavaScript may see nothing — server-render or pre-render key copy.` });
  else if (ssr.verdict === "unknown" && ssr.rawWords < 60) findings.push({ severity: "medium", msg: `Raw HTML exposes only ~${ssr.rawWords} words of body copy; AI crawlers may see almost nothing.` });
  // H1 count is reported by the analyzer's meta section; keep it in metaChecks for scoring only.
  findings.push(...metaChecks.filter((m) => !/H1 headings/.test(m.msg)));

  let score = 0;
  score += Math.max(0, 20 - robots.summary.answerBlocked.length * 8);
  score += llms.present ? Math.round((llms.score / 100) * 12) : 0;
  if (jsonld.present) {
    const invalidRatio = jsonld.entities.length ? jsonld.invalidCount / jsonld.entities.length : 0;
    score += Math.round((1 - invalidRatio) * 28) - (jsonld.errors.length ? 10 : 0);
  } else {
    score += 4;
  }
  const ssrScore = ssr.verdict === "spa-blind" || ssr.verdict === "likely-spa-blind" ? 50 : ssr.verdict === "partial" ? 70 : 95;
  score += Math.round((ssrScore / 100) * 25);
  let metaScore = 15;
  for (const m of metaChecks) metaScore -= m.severity === "medium" ? 6 : 2;
  score += Math.max(0, metaScore);
  score = Math.max(0, Math.min(100, Math.round(score)));

  findings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
  return {
    score, robots, llms, jsonld, ssr, findings,
    weights: { robots: 20, llms: 12, jsonld: 28, ssr: 25, meta: 15 },
    rawWords: ssr.rawWords, renderedWords: ssr.renderedWords,
  };
}
