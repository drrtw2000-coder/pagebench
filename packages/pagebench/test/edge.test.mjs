import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { validateTargetUrl, isPrivateIp, isLoopbackIp, ScanError } from "../lib/ssrf.mjs";
import { fetchEdgePage, detectWafChallenge } from "../lib/edge-fetch.mjs";
import { scanUrlEdge } from "../lib/edge-scan.mjs";

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Fixture Store — Portable Power Stations</title>
  <meta name="description" content="Portable power stations and solar panels for camping and events.">
  <link rel="canonical" href="https://fixture.example/">
  <meta property="og:title" content="Fixture Store">
  <meta property="og:image" content="https://fixture.example/og.png">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <script async src="https://static.klaviyo.com/onsite/js/klaviyo.js?company_id=abc123"></script>
  <script src="https://connect.facebook.net/en_US/fbevents.js"></script>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Fixture 500","offers":{"@type":"Offer","price":"499"</script>
</head>
<body>
  <h1>Portable power stations for off-grid weekends</h1>
  <p>We build quiet battery generators for camping, events and home backup. Every unit is tested at realistic loads and ships from our warehouse.</p>
  <h2>Frequently asked questions</h2>
  <h3>How long does shipping take?</h3><p>Orders ship in 1-2 business days from our warehouse.</p>
  <h3>Can I use it indoors?</h3><p>Use indoors with ventilation; these units produce no exhaust fumes.</p>
  <h3>What is the warranty?</h3><p>Every unit includes a 24-month warranty and lifetime support.</p>
  <img src="/hero.jpg" alt="Power station on a campsite">
</body>
</html>`;

const FIXTURE_ROBOTS = `User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nAllow: /\nSitemap: https://fixture.example/sitemap.xml\n`;

function startFixture() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const path = (req.url || "/").split("?")[0];
      if (path === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(FIXTURE_HTML);
      } else if (path === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(FIXTURE_ROBOTS);
      } else if (path === "/redirect") {
        res.writeHead(302, { location: "/" });
        res.end();
      } else if (path === "/redirect-private") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
      } else if (path === "/redirect-loop") {
        res.writeHead(302, { location: "/redirect-loop" });
        res.end();
      } else if (path === "/data.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      } else if (path === "/huge") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body>" + "x".repeat(200_000) + "</body></html>");
      } else if (path === "/challenge-cf") {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", "server": "cloudflare" });
        res.end("<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>");
      } else if (path === "/challenge-200") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "server": "cloudflare" });
        res.end("<html><head><title>Just a moment...</title></head><body><div id=\"challenge-running\">Checking your browser before accessing the site.</div></body></html>");
      } else if (path === "/blocked-403") {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body><h1>Forbidden</h1><p>You do not have permission to view this page.</p></body></html>");
      } else if (path === "/rate-429") {
        res.writeHead(429, { "content-type": "text/plain; charset=utf-8" });
        res.end("Too Many Requests");
      } else if (path === "/waf-json") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"error":"Request blocked by AWS WAF"}');
      } else if (path === "/missing") {
        res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body><h1>Page not found</h1></body></html>");
      } else if (path === "/article-mention") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html lang="en"><head><title>Postmortem: surviving a Cloudflare challenge</title></head><body><main><article><h1>How we handle "Just a moment..." pages</h1>${"<p>Real editorial copy about bot challenges, browser verification and why challenge pages should never be scored as the origin page.</p>".repeat(12)}</article></main></body></html>`);
      } else {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
      }
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

test("SSRF guard blocks loopback, private, metadata, bad schemes, creds and odd ports", () => {
  const blocked = [
    "http://127.0.0.1:80",
    "http://127.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1",
    "http://192.168.1.20/admin",
    "http://172.16.0.5/",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[fe80::1]/",
    "http://[fd12:3456::1]/",
    "http://localhost/",
    "http://api.localhost/",
    "http://printer.local/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://intranet/",
    "http://example.com:8080/",
    "http://user:pass@example.com/",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://example.com/",
    "data:text/html,<h1>x</h1>",
    "https://example.com/" + "a".repeat(2100),
    "",
  ];
  for (const url of blocked) {
    const result = validateTargetUrl(url);
    assert.equal(result.ok, false, `expected blocked: ${url}`);
    assert.match(result.code, /^SSRF_BLOCKED$|^INVALID_URL$/, `code for ${url}: ${result.code}`);
  }
  assert.equal(isLoopbackIp("127.0.0.1"), true);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isPrivateIp("169.254.169.254"), true);
  assert.equal(isPrivateIp("93.184.216.34"), false);
});

test("SSRF guard accepts public URLs and normalizes bare hostnames", () => {
  const a = validateTargetUrl("nejoye.com");
  assert.equal(a.ok, true);
  assert.equal(a.url, "https://nejoye.com/");
  const b = validateTargetUrl("http://example.com:80/foo");
  assert.equal(b.ok, true);
  const c = validateTargetUrl("https://www.aloha-dental.com/?utm=1");
  assert.equal(c.ok, true);
  assert.equal(c.hostname, "www.aloha-dental.com");
});

test("SSRF guard allowLocal permits loopback but still blocks metadata and private ranges", () => {
  const local = validateTargetUrl("http://127.0.0.1:4321/", { allowLocal: true });
  assert.equal(local.ok, true);
  for (const url of ["http://169.254.169.254/", "http://10.0.0.1/", "http://192.168.0.1/", "http://metadata.google.internal/"]) {
    const r = validateTargetUrl(url, { allowLocal: true });
    assert.equal(r.ok, false, `expected blocked with allowLocal: ${url}`);
  }
});

test("edge fetch + scan works end-to-end against local fixture with allowLocal", async () => {
  const { server, port } = await startFixture();
  const base = `http://127.0.0.1:${port}`;
  try {
    // Without allowLocal the loopback target is blocked before any network call.
    await assert.rejects(() => fetchEdgePage(base + "/"), (e) => e instanceof ScanError && e.code === "SSRF_BLOCKED");

    const fetched = await fetchEdgePage(base + "/", { allowLocal: true, dnsCheck: async () => ["127.0.0.1"] });
    assert.equal(fetched.status, 200);
    assert.match(fetched.html, /Fixture Store/);
    assert.match(fetched.robotsTxt, /GPTBot/);
    assert.equal(fetched.llmsTxt, null);

    const { report, reportHtml, reportMarkdown } = await scanUrlEdge(base + "/", { allowLocal: true, dnsCheck: async () => ["127.0.0.1"] });
    assert.equal(report.mode, "raw-html-edge");
    assert.equal(report.edge, true);
    assert.ok(typeof report.scores.overall === "number" && report.scores.overall >= 0 && report.scores.overall <= 100);
    const vendors = (report.scripts.vendors || []).map((v) => v.vendor);
    assert.ok(vendors.includes("Klaviyo"), `expected Klaviyo in ${vendors.join(",")}`);
    assert.ok(vendors.includes("Meta Pixel"), `expected Meta Pixel in ${vendors.join(",")}`);
    assert.ok((report.geo.findings || []).some((f) => /JSON-LD/i.test(f.msg || "")), "expected broken JSON-LD finding");
    assert.ok((report.patches.llmsDraft || "").length > 20, "expected an llms.txt draft patch");
    assert.match(reportHtml, /<!doctype html>/i);
    assert.match(reportMarkdown, /PageBench/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("WAF/bot challenge detection classifies challenges, blocks, 404s and real pages", () => {
  const cf = detectWafChallenge({ status: 403, headers: { "cf-mitigated": "challenge" }, html: "<html><body>Just a moment...</body></html>" });
  assert.equal(cf.blocked, true);
  assert.equal(cf.provider, "Cloudflare");
  const cf200 = detectWafChallenge({ status: 200, headers: {}, html: "<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>" });
  assert.equal(cf200.blocked, true);
  assert.equal(cf200.provider, "Cloudflare");
  const aws = detectWafChallenge({ status: 503, headers: { "content-type": "application/json" }, html: '{"error":"Request blocked by AWS WAF"}' });
  assert.equal(aws.blocked, true);
  assert.equal(aws.provider, "AWS WAF");
  const dd = detectWafChallenge({ status: 403, headers: { "x-datadome": "1" }, html: "<html><body>Blocked</body></html>" });
  assert.equal(dd.provider, "DataDome");
  const plain = detectWafChallenge({ status: 403, headers: {}, html: "<html><body>Forbidden</body></html>" });
  assert.equal(plain.blocked, true);
  assert.equal(plain.provider, "http_403");
  const missing = detectWafChallenge({ status: 404, headers: {}, html: "<html><body>Not found</body></html>" });
  assert.equal(missing.blocked, false);
  assert.equal(missing.notFound, true);
  const realPage = detectWafChallenge({ status: 200, headers: {}, html: `<html><body><main><h1>Just a moment...</h1><p>${"editorial copy ".repeat(200)}</p></main></body></html>` });
  assert.equal(realPage.blocked, false);
  // DataDome's routine x-datadome header on a normal 200 page must not trigger a block.
  const ddNormal = detectWafChallenge({ status: 200, headers: { "x-datadome": "protected" }, html: `<html><body><main>${"real page copy ".repeat(120)}</main></body></html>` });
  assert.equal(ddNormal.blocked, false);
});

test("edge fetch refuses to score WAF challenges, plain 403/429/5xx and 404 pages", async () => {
  const { server, port } = await startFixture();
  const base = `http://127.0.0.1:${port}`;
  const local = { allowLocal: true };
  try {
    await assert.rejects(() => fetchEdgePage(base + "/challenge-cf", local), (e) => e instanceof ScanError && e.code === "WAF_CHALLENGE" && e.status === 422 && e.blocked === true && e.provider === "Cloudflare" && e.upstreamStatus === 403);
    await assert.rejects(() => fetchEdgePage(base + "/challenge-200", local), (e) => e instanceof ScanError && e.code === "WAF_CHALLENGE" && e.blocked === true && e.provider === "Cloudflare" && e.upstreamStatus === 200);
    await assert.rejects(() => fetchEdgePage(base + "/blocked-403", local), (e) => e instanceof ScanError && e.code === "TARGET_BLOCKED" && e.status === 422 && e.blocked === true && e.provider === "http_403");
    await assert.rejects(() => fetchEdgePage(base + "/rate-429", local), (e) => e instanceof ScanError && e.code === "TARGET_BLOCKED" && e.blocked === true && e.provider === "http_429");
    await assert.rejects(() => fetchEdgePage(base + "/waf-json", local), (e) => e instanceof ScanError && e.code === "WAF_CHALLENGE" && e.blocked === true && e.provider === "AWS WAF");
    await assert.rejects(() => fetchEdgePage(base + "/missing", local), (e) => e instanceof ScanError && e.code === "TARGET_NOT_FOUND" && e.status === 422 && e.blocked === false && e.upstreamStatus === 404);
    // A real article that merely talks about challenge pages still scans normally.
    const article = await fetchEdgePage(base + "/article-mention", local);
    assert.equal(article.status, 200);
    assert.match(article.html, /Postmortem/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("edge fetch rejects non-HTML, redirect loops, private redirects and DNS-resolved private hosts", async () => {
  const { server, port } = await startFixture();
  const base = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(() => fetchEdgePage(base + "/data.json", { allowLocal: true }), (e) => e instanceof ScanError && e.code === "NOT_HTML");
    await assert.rejects(() => fetchEdgePage(base + "/redirect-loop", { allowLocal: true }), (e) => e instanceof ScanError && e.code === "TOO_MANY_REDIRECTS");
    await assert.rejects(() => fetchEdgePage(base + "/redirect-private", { allowLocal: true }), (e) => e instanceof ScanError && e.code === "SSRF_BLOCKED");

    const followed = await fetchEdgePage(base + "/redirect", { allowLocal: true });
    assert.equal(followed.finalUrl, base + "/");

    // A public-looking hostname whose DNS answer is a private IP must be blocked.
    await assert.rejects(
      () => fetchEdgePage("http://rebind.example/", { dnsCheck: async () => ["10.1.2.3"] }),
      (e) => e instanceof ScanError && e.code === "SSRF_BLOCKED",
    );

    const capped = await fetchEdgePage(base + "/huge", { allowLocal: true, maxBytes: 500 });
    assert.ok(capped.html.length <= 500, "HTML should be capped to maxBytes");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("edge fetch treats HTTP 200 HTML soft-404s for robots.txt and llms.txt as missing", async () => {
  const listen = (handler) => new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
  // Soft-404 origin: both text files come back as the site's HTML 404 page with HTTP 200
  // (one labelled text/html, one mislabelled text/plain without a doctype).
  const bad = await listen((req, res) => {
    const p = (req.url || "/").split("?")[0];
    if (p === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(FIXTURE_HTML); }
    else if (p === "/robots.txt") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<!-- spa fallback -->\n<html><body><h1>Page not found</h1></body></html>"); }
    else if (p === "/llms.txt") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end("  <HTML><head><title>404</title></head><body>Not found</body></html>"); }
    else { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); }
  });
  const good = await listen((req, res) => {
    const p = (req.url || "/").split("?")[0];
    if (p === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(FIXTURE_HTML); }
    else if (p === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end(FIXTURE_ROBOTS); }
    else if (p === "/llms.txt") { res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" }); res.end("# Fixture Store\n\n> Portable power stations for off-grid weekends.\n\n## Pages\n- [Home](https://fixture.example/)\n"); }
    else { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); }
  });
  try {
    const soft = await fetchEdgePage(`http://127.0.0.1:${bad.port}/`, { allowLocal: true });
    assert.equal(soft.robotsTxt, null, "HTML 200 for robots.txt must be treated as missing");
    assert.equal(soft.llmsTxt, null, "HTML 200 for llms.txt must be treated as missing");
    const ok = await fetchEdgePage(`http://127.0.0.1:${good.port}/`, { allowLocal: true });
    assert.match(ok.robotsTxt, /User-agent: \*/);
    assert.match(ok.llmsTxt, /^# Fixture Store/);
  } finally {
    await new Promise((r) => bad.server.close(r));
    await new Promise((r) => good.server.close(r));
  }
});
