import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePage } from "../lib/analyzer.mjs";
import { parseRobots, analyzeRobots, validateLlmsTxt, analyzeJsonLd, analyzeSsrParity, robotsRecommendation } from "../lib/geo.mjs";
import { matchVendor, attributeVendors, VENDORS, isPlatformCoreAsset } from "../lib/vendors.mjs";
import { extractMeta, parseAttrs, stripTags, extractScripts, extractVisibleLinks, resolveBaseHref } from "../lib/html.mjs";
import { renderReportHtml, renderReportMarkdown } from "../lib/report.mjs";

const RICH_HTML = `<!doctype html><html lang="en"><head>
<title>Acme Widgets - Durable Widgets for Workshops</title>
<meta name="description" content="Acme Widgets sells durable widgets with free shipping and a 30 day guarantee for homes and workshops.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:title" content="Acme Widgets"><meta property="og:image" content="https://acme.example/og.png">
<link rel="canonical" href="https://acme.example/">
<script src="https://static.klaviyo.com/onsite/js/klaviyo.js"></script>
<script src="https://connect.facebook.net/en_US/fbevents.js" async></script>
<script src="https://cdn.judge.me/widget.js"></script>
<script src="https://staticw2.yotpo.com/widget.js"></script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"19.00"}}</script>
</head><body><h1>Acme Widgets</h1>
<p>Buy widgets online today. We ship fast and stand behind every order with a real warranty.</p>
<details><summary>How fast is shipping?</summary><p>Two days.</p></details>
<details><summary>What is the warranty?</summary><p>One year.</p></details>
<img src="/a.png"><a href="/pricing">Pricing</a></body></html>`;

test("parseAttrs handles quoted and boolean attributes", () => {
  const a = parseAttrs(`<script src="https://x.test/a.js" async defer data-id='7'>`);
  assert.equal(a.src, "https://x.test/a.js");
  assert.equal(a["data-id"], "7");
  assert.ok("async" in a);
});

test("extractMeta gets headings and h1s", () => {
  const m = extractMeta(RICH_HTML);
  assert.equal(m.title, "Acme Widgets - Durable Widgets for Workshops");
  assert.equal(m.h1s.length, 1);
  assert.ok(m.headings.some((h) => h.level === 1 && h.text === "Acme Widgets"));
  assert.equal(m.missingAlt, 1);
  assert.equal(m.totalImages, 1);
});

test("robots.txt: explicit bot block vs wildcard allow", () => {
  const robotsTxt = "User-agent: *\nAllow: /\n\nUser-agent: PerplexityBot\nDisallow: /\n";
  const r = analyzeRobots(robotsTxt);
  assert.equal(r.present, true);
  assert.deepEqual(r.summary.answerBlocked, ["PerplexityBot"]);
  const perplexity = r.bots.find((b) => b.name === "PerplexityBot");
  assert.equal(perplexity.status, "blocked");
  const gpt = r.bots.find((b) => b.name === "GPTBot");
  assert.equal(gpt.status, "allowed");
  const rec = robotsRecommendation(r);
  assert.match(rec, /PerplexityBot/);
  assert.match(rec, /Allow: \//);
});

test("robots.txt: empty rules allow all; missing robots defaults to allowed", () => {
  const r = analyzeRobots("");
  assert.equal(r.present, false);
  assert.equal(r.summary.answerBlocked.length, 0);
  assert.ok(r.bots.every((b) => b.status === "unspecified"));
});

test("llms.txt validation: missing, valid, placeholder", () => {
  assert.equal(validateLlmsTxt("").present, false);
  const valid = "# Acme\n\n> Acme makes durable widgets.\n\n## Pages\n- [Home](https://acme.example/)\n- [Pricing](https://acme.example/pricing)\n- [FAQ](https://acme.example/faq)\n";
  const v = validateLlmsTxt(valid);
  assert.equal(v.present, true);
  assert.equal(v.valid, true);
  assert.equal(v.links, 3);
  assert.equal(v.score, 100);
  const bad = validateLlmsTxt("# Acme\n\n- [Home](https://acme.example/)\n");
  assert.equal(bad.valid, false);
  assert.ok(bad.issues.some((i) => /summary/i.test(i)));
});

test("JSON-LD validation: missing priceCurrency is flagged, complete Product passes", () => {
  const incomplete = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"19.00"}}</script>`;
  const j = analyzeJsonLd(incomplete);
  assert.equal(j.present, true);
  assert.equal(j.valid, false);
  assert.ok(j.entities.some((e) => e.type === "Offer" && e.missing.includes("priceCurrency")));

  const complete = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"19.00","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script>`;
  const ok = analyzeJsonLd(complete);
  assert.equal(ok.valid, true);
});

test("JSON-LD placeholders: ordinary prose like replace/replacement is not a placeholder, tokens are", () => {
  const faq = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: [
    { "@type": "Question", name: "Can I replace the seal myself?", acceptedAnswer: { "@type": "Answer", text: "Yes, a replacement gasket is included and easy to fit." } },
  ] };
  const ok = analyzeJsonLd(`<script type="application/ld+json">${JSON.stringify(faq)}</script>`);
  assert.equal(ok.valid, true, JSON.stringify(ok.entities));
  const product = { "@context": "https://schema.org", "@type": "Product", name: "Widget", offers: { "@type": "Offer", price: "19.00", priceCurrency: "USD", availability: "https://schema.org/InStock" } };
  const prose = analyzeJsonLd(`<script type="application/ld+json">${JSON.stringify({ ...product, description: "Replacement parts ship free; replace the seal in two steps." })}</script>`);
  assert.equal(prose.valid, true, JSON.stringify(prose.entities));
  const token = analyzeJsonLd(`<script type="application/ld+json">${JSON.stringify({ ...product, name: "YOUR_PRODUCT_NAME" })}</script>`);
  assert.equal(token.valid, false);
  assert.ok(token.entities.find((e) => e.type === "Product").missing.includes("name (placeholder)"));
  const todo = analyzeJsonLd(`<script type="application/ld+json">${JSON.stringify({ ...product, name: "TODO" })}</script>`);
  assert.equal(todo.valid, false);
});

test("JSON-LD validation: invalid JSON produces a syntax error", () => {
  const j = analyzeJsonLd(`<script type="application/ld+json">{ not json }</script>`);
  assert.equal(j.present, true);
  assert.equal(j.errors.length, 1);
  assert.equal(j.valid, false);
});

test("JSON-LD @graph: flattens nested graphs, multi-type nodes and dedupes repeated @id entities", () => {
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "@id": "https://acme.example/#website", name: "Acme", url: "https://acme.example/" },
      { "@type": ["Organization", "LocalBusiness"], "@id": "https://acme.example/#org", name: "Acme", url: "https://acme.example/", address: { "@type": "PostalAddress", streetAddress: "1 Main St", addressLocality: "Austin", addressRegion: "TX", postalCode: "78701", addressCountry: "US" } },
      { "@type": "WebPage", "@id": "https://acme.example/#webpage", name: "Home" },
      { "@type": "FAQPage", "@id": "https://acme.example/#faq", mainEntity: [
        { "@type": "Question", name: "Do you ship?", acceptedAnswer: { "@type": "Answer", text: "Yes, worldwide." } },
        { "@type": "Question", name: "Is there a warranty?", acceptedAnswer: { "@type": "Answer", text: "Two years." } },
      ] },
    ],
  };
  const repeatGraph = { "@context": "https://schema.org", "@graph": [{ "@type": "Organization", "@id": "https://acme.example/#org", name: "Acme", url: "https://acme.example/" }] };
  const html = `<script type="application/ld+json">${JSON.stringify(graph)}</script><script type="application/ld+json">${JSON.stringify(repeatGraph)}</script>`;
  const j = analyzeJsonLd(html);
  assert.equal(j.errors.length, 0);
  assert.equal(j.valid, true);
  assert.equal(j.blocks, 2);
  for (const t of ["WebSite", "Organization", "LocalBusiness", "FAQPage"]) assert.ok(j.types.includes(t), `missing type ${t}: ${j.types.join(",")}`);
  assert.equal(j.entities.filter((e) => e.type === "Organization").length, 1, "duplicate @id Organization should collapse to one entity");
  assert.equal(j.entities.filter((e) => e.type === "FAQPage").length, 1);
  // A standalone top-level array of nodes is handled too.
  const arr = analyzeJsonLd(`<script type="application/ld+json">${JSON.stringify([{ "@type": "WebSite", name: "A", url: "https://a.example/" }, { "@type": "FAQPage", mainEntity: [] }])}</script>`);
  assert.ok(arr.types.includes("WebSite"));
  assert.equal(arr.entities.find((e) => e.type === "FAQPage").valid, false);
});

test("JSON-LD: one malformed block does not drop valid sibling blocks", () => {
  const html = `<script type="application/ld+json">{ broken</script><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme","url":"https://acme.example/"}</script>`;
  const j = analyzeJsonLd(html);
  assert.equal(j.errors.length, 1);
  assert.match(j.errors[0], /invalid JSON/i);
  assert.equal(j.valid, false);
  assert.ok(j.entities.some((e) => e.type === "Organization" && e.valid));
});

test("SSR parity: raw mode only flags a real client-rendered shell; short rendered pages are not penalized", () => {
  // Edge/raw mode (no rendered text): a root marker with almost no copy is a shell.
  const shell = analyzeSsrParity(`<html><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`);
  assert.equal(shell.verdict, "likely-spa-blind");
  // A small static page with a root marker but real copy is not flagged as an SPA shell.
  const copy = "<p>" + "We repair bicycles and tune suspension forks for local riders. ".repeat(8) + "</p>";
  const staticPage = analyzeSsrParity(`<html><body><div id="app"></div>${copy}</body></html>`);
  assert.notEqual(staticPage.verdict, "likely-spa-blind");
  // CDP mode: short rendered pages (<120 words) are treated as good regardless of parity.
  const tiny = analyzeSsrParity(`<html><body><p>Hello there</p></body></html>`, "Hello there welcome to our small studio");
  assert.equal(tiny.verdict, "good");
  // CDP mode: real copy rendered but hidden from raw HTML → spa-blind; half hidden → partial.
  const words = (n) => new Array(n).fill("renderedword").join(" ");
  const blind = analyzeSsrParity(`<html><body><div id="root"></div></body></html>`, words(200));
  assert.equal(blind.verdict, "spa-blind");
  const partial = analyzeSsrParity(`<html><body><p>${new Array(80).fill("apple").join(" ")}</p></body></html>`, words(200));
  assert.equal(partial.verdict, "partial");
});

test("SSR parity: counts raw words and flags spa-blind when rendered text exists", () => {
  const html = `<html><body><div id="root"></div><script>window.__DATA__=1;</script></body></html>`;
  const r = analyzeSsrParity(html, new Array(200).fill("renderedword").join(" "));
  assert.equal(r.rawWords, 0);
  assert.equal(r.verdict, "spa-blind");
  const good = analyzeSsrParity(html.replace('<div id="root"></div>', '<p>' + "hello world ".repeat(60) + '</p>'), "hello world ".repeat(60));
  assert.equal(good.verdict, "good");
});

test("vendor attribution identifies scripts and overlap categories", () => {
  const scripts = [
    { src: "https://static.klaviyo.com/onsite/js/klaviyo.js", external: true },
    { src: "https://cdn.judge.me/widget.js", external: true },
    { src: "https://staticw2.yotpo.com/widget.js", external: true },
    { src: "https://example.com/app.js", external: true },
  ];
  const vendors = attributeVendors({ scripts });
  const names = vendors.map((v) => v.vendor);
  assert.ok(names.includes("Klaviyo"));
  assert.ok(names.includes("Judge.me"));
  assert.ok(names.includes("Yotpo"));
  assert.equal(names.includes("Example"), false);
  assert.ok(VENDORS.length >= 60);
  const m = matchVendor("https://connect.facebook.net/en_US/fbevents.js");
  assert.equal(m.vendor, "Meta Pixel");
});

test("analyzePage combines scores, findings, and copy-ready patches", () => {
  const r = analyzePage({
    url: "https://acme.example/", html: RICH_HTML,
    robotsTxt: "User-agent: *\nAllow: /\nUser-agent: PerplexityBot\nDisallow: /\n",
    llmsTxt: "",
  });
  assert.equal(r.httpStatus ?? 200, 200);
  assert.ok(r.scores.overall > 0 && r.scores.overall <= 100);
  assert.ok(r.scores.geo < 100);
  assert.ok(r.scripts.vendors.some((v) => v.vendor === "Klaviyo"));
  assert.ok(r.scripts.overlaps.some((o) => o.category === "reviews"));
  assert.ok(r.geo.findings.some((f) => /PerplexityBot/.test(f.msg)));
  assert.ok(r.geo.findings.some((f) => /offers\.priceCurrency/.test(f.msg)));
  assert.match(r.patches.llmsDraft, /^# Acme/);
  assert.ok(r.patches.jsonLdDraft.some((p) => p.kind === "FAQPage"));
  assert.match(r.patches.robotsRecommendation, /PerplexityBot/);
  assert.ok(r.patches.imageChecklist.length === 1);
});

test("analyzePage: renderedText improves SSR parity section", () => {
  const spa = `<html lang="en"><head><title>App</title><meta name="description" content="A single page app description that is long enough to pass the minimum length check."><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>`;
  const raw = analyzePage({ url: "https://app.example/", html: spa });
  const rendered = analyzePage({ url: "https://app.example/", html: spa, renderedText: new Array(180).fill("content").join(" ") });
  assert.ok(raw.scores.geo < rendered.scores.geo + 10);
  assert.ok(rendered.geo.findings.some((f) => /do not execute JavaScript|Raw HTML/i.test(f.msg)));
});

test("protocol-relative script URLs and <base href> resolve correctly without corrupting canonical", () => {
  const html = `<!doctype html><html lang="en"><head>
    <base href="https://cdn.example.net/storefront/">
    <link rel="canonical" href="/products/widget">
    <script src="//static.klaviyo.com/onsite/js/klaviyo.js"></script>
    <script src="assets/app.js" defer></script>
    <script src="/root.js" defer></script>
  </head><body><a href="pages/about">About</a><a href="//partner.example/ref">Partner</a></body></html>`;
  const pageUrl = "https://shop.example/products/widget";
  assert.equal(resolveBaseHref(html, pageUrl), "https://cdn.example.net/storefront/");
  assert.equal(resolveBaseHref(html.replace(/<base[^>]*>/, ""), pageUrl), "");
  const scripts = extractScripts(html, pageUrl);
  const srcs = scripts.map((s) => s.src);
  assert.ok(srcs.includes("https://static.klaviyo.com/onsite/js/klaviyo.js"), `protocol-relative src not resolved: ${srcs.join(" | ")}`);
  assert.ok(srcs.includes("https://cdn.example.net/storefront/assets/app.js"), `relative src should honor <base>: ${srcs.join(" | ")}`);
  assert.ok(srcs.includes("https://cdn.example.net/root.js"), `root-relative src should resolve against the base origin: ${srcs.join(" | ")}`);
  const links = extractVisibleLinks(html, pageUrl);
  assert.ok(links.some((l) => l.href === "https://cdn.example.net/storefront/pages/about"));
  assert.ok(links.some((l) => l.href === "https://partner.example/ref"));
  // Canonical is reported as authored (never rewritten by a CDN <base> tag).
  assert.equal(extractMeta(html).canonical, "/products/widget");
  const report = analyzePage({ url: pageUrl, html });
  assert.ok(report.scripts.vendors.some((v) => v.vendor === "Klaviyo"));
});

test("Shopify core theme/runtime files are not flagged as third-party vendors; duplicate script tags collapse", () => {
  assert.equal(isPlatformCoreAsset("https://cdn.shopify.com/shopifycloud/storefront/assets/storefront.js"), true);
  assert.equal(isPlatformCoreAsset("https://cdn.shopify.com/services/trekkie.storefront.123.js"), true);
  assert.equal(isPlatformCoreAsset("https://cdn.shopify.com/s/files/1/0001/0001/t/1/assets/theme.js"), true);
  // Same runtime proxied from the store's own custom domain (seen on allbirds.com).
  assert.equal(isPlatformCoreAsset("https://www.allbirds.com/cdn/shopifycloud/storefront/assets/storefront/load_feature-ed94.js"), true);
  assert.equal(isPlatformCoreAsset("https://www.allbirds.com/cdn/shopifycloud/storefront/assets/shopify_pay/storefront-ca18.js"), true);
  assert.equal(isPlatformCoreAsset("https://www.allbirds.com/cdn/shopifycloud/perf-kit/shopify-perf-kit-3.19.1.min.js"), true);
  assert.equal(isPlatformCoreAsset("https://cdn.shopify.com/storefront/standard-actions.js"), true);
  // Merchant-uploaded files on the Shopify CDN are the store's own assets, not a third-party vendor.
  assert.equal(isPlatformCoreAsset("https://cdn.shopify.com/s/files/1/1104/4168/files/jsEncrypt.js?v=1756910700"), true);
  // Installed app extensions are real third-party payloads and stay attributable.
  assert.equal(isPlatformCoreAsset("https://cdn.shopify.com/extensions/01a28995/gdpr-backpack-1015/index.js"), false);
  assert.equal(isPlatformCoreAsset("https://static.klaviyo.com/onsite/js/klaviyo.js"), false);
  const vendors = attributeVendors({ scripts: [
    { src: "https://cdn.shopify.com/shopifycloud/storefront/assets/storefront.js", external: true },
    { src: "https://cdn.shopify.com/services/trekkie.storefront.123.js", external: true },
    { src: "https://www.allbirds.com/cdn/shopifycloud/storefront/assets/shopify_pay/storefront-ca18.js", external: true },
    { src: "https://cdn.shopify.com/s/files/1/1104/4168/files/jsEncrypt.js", external: true },
    { src: "https://static.klaviyo.com/onsite/js/klaviyo.js", external: true },
  ] });
  assert.deepEqual(vendors.map((v) => v.vendor), ["Klaviyo"]);
  // An installed app extension IS attributable, while platform runtime on the same CDN is not.
  const withApp = attributeVendors({ scripts: [
    { src: "https://www.allbirds.com/cdn/shopifycloud/storefront/assets/storefront/load_feature-ed94.js", external: true },
    { src: "https://cdn.shopify.com/extensions/01a28995/gdpr-backpack-1015/index.js", external: true },
  ] });
  assert.deepEqual(withApp.map((v) => v.vendor), ["Shopify"]);
  assert.equal(withApp[0].hits.scripts, 1);
  assert.match(withApp[0].details[0], /\/extensions\//);

  const html = `<!doctype html><html lang="en"><head><title>Shop</title>
    <script src="https://static.klaviyo.com/onsite/js/klaviyo.js?company_id=abc"></script>
    <script src="https://static.klaviyo.com/onsite/js/klaviyo.js?company_id=abc"></script>
    <script src="https://static.klaviyo.com/onsite/js/klaviyo.js#again"></script>
    <script src="https://cdn.shopify.com/shopifycloud/storefront/assets/storefront.js"></script>
  </head><body><h1>Shop</h1><p>${"Real storefront copy about products and shipping. ".repeat(10)}</p></body></html>`;
  const r = analyzePage({ url: "https://shop.example/", html });
  assert.equal(r.scripts.counts.external, 2, "duplicate external tags should count once");
  assert.equal(r.scripts.counts.duplicateTags, 2);
  assert.equal(r.scripts.vendors.find((v) => v.vendor === "Klaviyo").hits.scripts, 1);
  assert.equal(r.scripts.vendors.some((v) => v.vendor === "Shopify"), false);
  assert.ok(r.scripts.findings.some((f) => /duplicate external <script>/i.test(f.msg)));
});

test("report renderers produce complete HTML and Markdown", () => {
  const r = analyzePage({ url: "https://acme.example/", html: RICH_HTML, robotsTxt: "User-agent: *\nAllow: /\n", llmsTxt: "" });
  const html = renderReportHtml(r, { brand: "Northstar CRO", whiteLabel: true });
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /Northstar CRO/);
  assert.match(html, /Copy-ready patches/);
  assert.match(html, /id="llms"/);
  const md = renderReportMarkdown(r);
  assert.match(md, /# PageBench/);
  assert.match(md, /Klaviyo/);
  assert.match(md, /llms\.txt/);
});

test("stripTags removes scripts/styles and keeps visible text", () => {
  const t = stripTags(`<style>.a{}</style><script>var a=1;</script><p>Hello &amp; welcome</p>`);
  assert.equal(t, "Hello & welcome");
});
