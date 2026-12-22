import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseRobots } from "../lib/geo.mjs";
import { generateKeyPair, signLicense, ENTITLEMENTS } from "../lib/license.mjs";
import {
  decodeXmlEntities, extractLocs, parseSitemapXml, hygieneUrl, dedupeKey, classifyCluster,
  roundRobin, selectRobotsGroup, isPathAllowed, canonicalMatches, findingKey, loadUrlsFile,
} from "../lib/batch.mjs";
import { renderBatchHtml, renderBatchMarkdown } from "../lib/batch-report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "..", "bin", "pagebench.mjs");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pb-batch-"));

function tmpDir(name) {
  const d = path.join(TMP_ROOT, name + "-" + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function runCli(args, { env = {}, cwd = TMP_ROOT } = {}) {
  return new Promise((resolve) => {
    const baseEnv = { ...process.env };
    for (const k of ["PAGEBENCH_LICENSE", "PAGEBENCH_LICENSE_PUBLIC_KEY", "PAGEBENCH_LICENSE_VALIDATE_URL", "PAGEBENCH_POLAR_ORG_ID", "PAGEBENCH_LICENSE_PRIVATE_KEY", "PAGEBENCH_LICENSE_CACHE"]) delete baseEnv[k];
    baseEnv.PAGEBENCH_LICENSE_CACHE = path.join(TMP_ROOT, "default-empty-cache.json");
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...baseEnv, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 40000);
    child.on("close", (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr }); });
  });
}

function proEnv(tier, dir) {
  const kp = generateKeyPair();
  const key = signLicense({ tier, sub: "agency@example.com" }, kp.privateKeyPem);
  return {
    PAGEBENCH_LICENSE: key,
    PAGEBENCH_LICENSE_PUBLIC_KEY: kp.publicKeyPem.replace(/\n/g, "\\n"),
    PAGEBENCH_LICENSE_CACHE: path.join(dir, "cache.json"),
  };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test("batch caps: Free 3, Founder 10, Agency 20", () => {
  assert.equal(ENTITLEMENTS.free.batchMax, 3);
  assert.equal(ENTITLEMENTS.founder.batchMax, 10);
  assert.equal(ENTITLEMENTS.agency.batchMax, 20);
  assert.equal(ENTITLEMENTS.free.whiteLabel, false);
  assert.equal(ENTITLEMENTS.agency.whiteLabel, true);
});

test("XML helpers: entities, CDATA, sitemap index vs urlset", () => {
  assert.equal(decodeXmlEntities("a &amp; b &lt;c&gt; &#39;d&#x27;"), "a & b <c> 'd'");
  const locs = extractLocs(`<?xml version="1.0"?><urlset>
    <url><loc>https://example.com/a?x=1&amp;y=2</loc></url>
    <url><loc><![CDATA[https://example.com/b]]></loc></url>
  </urlset>`);
  assert.deepEqual(locs, ["https://example.com/a?x=1&y=2", "https://example.com/b"]);
  assert.equal(parseSitemapXml("<sitemapindex><sitemap><loc>https://x/s.xml</loc></sitemap></sitemapindex>").kind, "index");
  assert.equal(parseSitemapXml("<urlset><url><loc>https://x/a</loc></url></urlset>").kind, "urlset");
});

test("URL hygiene: hash stripped, trailing-slash dedupe, assets and non-http skipped", () => {
  assert.equal(hygieneUrl("https://Example.com/about/#team").url, "https://example.com/about/");
  assert.equal(hygieneUrl("example.com/pricing").url, "https://example.com/pricing");
  assert.equal(hygieneUrl("https://example.com/brochure.pdf").reason, "asset-extension");
  assert.equal(hygieneUrl("https://example.com/img/hero.webp").reason, "asset-extension");
  assert.equal(hygieneUrl("javascript:alert(1)").reason, "non-http");
  assert.equal(hygieneUrl("mailto:sales@example.com").reason, "non-http");
  assert.equal(hygieneUrl("/relative/only").ok, false);
  assert.equal(dedupeKey("https://example.com/about/"), dedupeKey("https://example.com/about"));
  assert.notEqual(dedupeKey("https://example.com/about"), dedupeKey("https://example.com/about?ref=1"));
});

test("round-robin sampling spreads across path clusters", () => {
  const urls = [
    "https://x.test/products/a", "https://x.test/products/b", "https://x.test/products/c",
    "https://x.test/blog/one", "https://x.test/blog/two",
    "https://x.test/about", "https://x.test/",
  ];
  assert.deepEqual(roundRobin(urls, 4), [
    "https://x.test/products/a", "https://x.test/blog/one", "https://x.test/about", "https://x.test/",
  ]);
  assert.deepEqual(roundRobin(urls, 6), [
    "https://x.test/products/a", "https://x.test/blog/one", "https://x.test/about", "https://x.test/",
    "https://x.test/products/b", "https://x.test/blog/two",
  ]);
  assert.equal(classifyCluster("https://x.test/products/a").key, "products");
  assert.equal(classifyCluster("https://x.test/").key, "__root__");
  assert.equal(classifyCluster("https://x.test/about").depth, 1);
});

test("robots selection and path matching (specific group, wildcard, Allow wins, globs)", () => {
  const parsed = parseRobots([
    "User-agent: *",
    "Disallow: /private",
    "Allow: /private/public",
    "",
    "User-agent: PageBenchBot",
    "Disallow: /no-bench",
    "",
    "User-agent: GPTBot",
    "Disallow: /",
  ].join("\n"));
  const bench = selectRobotsGroup(parsed.groups, "pagebenchbot");
  assert.deepEqual(bench.agents, ["pagebenchbot"]);
  assert.equal(isPathAllowed(bench, "/products/a"), true);
  assert.equal(isPathAllowed(bench, "/no-bench/x"), false);
  const wildcard = selectRobotsGroup(parsed.groups, "someotherbot");
  assert.deepEqual(wildcard.agents, ["*"]);
  assert.equal(isPathAllowed(wildcard, "/private"), false);
  assert.equal(isPathAllowed(wildcard, "/private/secret"), false);
  assert.equal(isPathAllowed(wildcard, "/private/public/page"), true);
  assert.equal(isPathAllowed(wildcard, "/products"), true);
  const custom = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp/*\nAllow: /tmp/ok\n");
  const g = selectRobotsGroup(custom.groups, "pagebenchbot");
  assert.equal(isPathAllowed(g, "/files/report.pdf"), false);
  assert.equal(isPathAllowed(g, "/files/report.pdf?x=1"), true);
  assert.equal(isPathAllowed(g, "/tmp/secret"), false);
  assert.equal(isPathAllowed(g, "/tmp/ok/page"), true);
  assert.equal(isPathAllowed(null, "/anything"), true);
  assert.equal(isPathAllowed(selectRobotsGroup(parseRobots("User-agent: *\nDisallow:\n").groups, "pagebenchbot"), "/anything"), true);
});

test("canonical matching and recurring-issue keys", () => {
  assert.equal(canonicalMatches("https://www.example.com/about/", "https://example.com/about"), true);
  assert.equal(canonicalMatches("https://example.com/about", "https://example.com/about/"), true);
  assert.equal(canonicalMatches("https://example.com/other", "https://example.com/about"), false);
  assert.equal(canonicalMatches("https://other.com/about", "https://example.com/about"), false);
  assert.equal(canonicalMatches(null, "https://example.com/about"), false);
  assert.equal(findingKey("Title is short (12 chars): \"Hi there\"."), findingKey("Title is short (48 chars): \"Another\"."));
  assert.equal(findingKey("3 images missing alt text."), findingKey("7 images missing alt text."));
  assert.notEqual(findingKey("Missing meta description."), findingKey("Missing <title>."));
});

test("loadUrlsFile reads .txt (comments/blank lines) and .json arrays", () => {
  const dir = tmpDir("urls");
  const txt = path.join(dir, "urls.txt");
  fs.writeFileSync(txt, "# list\n\nhttps://example.com/a\n  https://example.com/b  \n# trailing comment\n", "utf8");
  assert.deepEqual(loadUrlsFile(txt), ["https://example.com/a", "https://example.com/b"]);
  const json = path.join(dir, "urls.json");
  fs.writeFileSync(json, JSON.stringify(["https://example.com/a", "https://example.com/c"]), "utf8");
  assert.deepEqual(loadUrlsFile(json), ["https://example.com/a", "https://example.com/c"]);
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "[1,2,3]", "utf8");
  assert.throws(() => loadUrlsFile(bad), /array of URL strings/);
});

// ---------------------------------------------------------------------------
// Local fixture site
// ---------------------------------------------------------------------------

const GOOD_ROUTES = new Set(["/", "/products/alpha", "/products/beta", "/products/gamma", "/blog/one", "/blog/two", "/blog/three", "/about"]);
let server;
let baseUrl = "";
const requests = [];

function goodPage(base, route) {
  const url = base + route;
  const desc = "A clear fixture page description long enough for search snippets and AI answers to quote it reliably across contexts.";
  const title = route === "/" ? "Fixture Site" : `Fixture ${route.split("/").filter(Boolean).join(" ")}`;
  const html = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Fixture Site</title>
<meta name="description" content="${desc}">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${title}">
<meta property="og:image" content="${base}/og.png">
<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": [
    { "@type": "WebSite", "name": "Fixture Site", "url": base + "/" },
    { "@type": "Organization", "name": "Fixture Site", "url": base + "/" },
  ] })}</script>
</head><body><main><h1>${title}</h1><p>${desc}</p><p>${desc}</p><p>${desc}</p></main></body></html>`;
  return { html, title };
}

const BROKEN_HTML = `<!doctype html><html><head><meta name="robots" content="noindex"><title>Hi</title></head>
<body><img src="/a.png"><img src="/b.png" alt="b"><h1>One</h1><h1>Two</h1>
<script src="https://cdn.example.net/a.js"></script><script src="https://cdn.example.net/b.js"></script></body></html>`;

server = http.createServer((req, res) => {
  const u = new URL(req.url, baseUrl || "http://127.0.0.1");
  const route = u.pathname;
  requests.push(route);
  const send = (status, type, body) => { res.writeHead(status, { "content-type": type }); res.end(body); };
  const base = baseUrl;
  if (route === "/robots.txt") {
    return send(200, "text/plain", `User-agent: *\nDisallow: /private\nSitemap: ${base}/sitemap.xml\n\nUser-agent: GPTBot\nDisallow: /\n`);
  }
  if (route === "/llms.txt") {
    return send(200, "text/plain", `# Fixture Site\n\n> A fixture site used to test PageBench batch audits offline.\n\n## Pages\n\n- [Home](${base}/): the homepage\n- [Products](${base}/products/alpha): product listing\n`);
  }
  if (route === "/sitemap.xml") {
    return send(200, "application/xml", `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>${base}/sitemap-a.xml</loc></sitemap>
      <sitemap><loc>${base}/sitemap-b.xml</loc></sitemap>
      <sitemap><loc>${base}/sitemap-c.xml</loc></sitemap>
      <sitemap><loc>${base}/sitemap-d.xml</loc></sitemap>
      <sitemap><loc>https://other.example/sitemap-x.xml</loc></sitemap>
    </sitemapindex>`);
  }
  if (route === "/sitemap-a.xml") {
    return send(200, "application/xml", `<?xml version="1.0"?><urlset>
      <url><loc>${base}/products/alpha</loc></url>
      <url><loc>${base}/products/beta</loc></url>
      <url><loc>${base}/products/gamma</loc></url>
      <url><loc>${base}/products/alpha/</loc></url>
      <url><loc>${base}/brochure.pdf</loc></url>
      <url><loc>https://other.example/elsewhere</loc></url>
      <url><loc>${base}/private/secret</loc></url>
    </urlset>`);
  }
  if (route === "/sitemap-b.xml") {
    return send(200, "application/xml", `<?xml version="1.0"?><urlset>
      <url><loc>${base}/blog/one</loc></url>
      <url><loc>${base}/blog/two</loc></url>
      <url><loc>${base}/blog/three</loc></url>
      <url><loc>${base}/about</loc></url>
    </urlset>`);
  }
  if (route === "/sitemap-c.xml") {
    return send(200, "application/xml", `<?xml version="1.0"?><urlset><url><loc>${base}/</loc></url></urlset>`);
  }
  if (route === "/sitemap-d.xml") {
    return send(200, "application/xml", `<?xml version="1.0"?><urlset><url><loc>${base}/extra</loc></url></urlset>`);
  }
  if (route === "/broken") return send(200, "text/html; charset=utf-8", BROKEN_HTML);
  if (route === "/private/secret") return send(200, "text/html; charset=utf-8", goodPage(base, "/").html);
  if (GOOD_ROUTES.has(route)) return send(200, "text/html; charset=utf-8", goodPage(base, route).html);
  return send(404, "text/html; charset=utf-8", "<!doctype html><html><body><h1>Not found</h1></body></html>");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
baseUrl = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.close(); });

const countHits = (route) => requests.filter((r) => r === route).length;

// ---------------------------------------------------------------------------
// CLI integration: sitemap batch + caps + robots + round-robin
// ---------------------------------------------------------------------------

test("cli batch: sitemap index -> free cap 3, robots/llms fetched once, skips robots + assets + dupes, round-robin clusters", async () => {
  requests.length = 0;
  const outDir = tmpDir("batch-free");
  const r = await runCli(["audit", "--sitemap", `${baseUrl}/sitemap.xml`, `--out-dir=${outDir}`, "--delay=0"], { cwd: tmpDir("cwd-free") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Batch audit: 12 URL\(s\) discovered · cap 3 \(Free tier\)/);
  assert.match(r.stderr, /note: 5 URL\(s\) not audited \(cap 3 for the Free tier\)/);
  assert.match(r.stderr, /Upgrade to Pro/);

  // robots + llms once; root + 3 child sitemaps only; 4th child and off-host never fetched.
  assert.equal(countHits("/robots.txt"), 1);
  assert.equal(countHits("/llms.txt"), 1);
  assert.equal(countHits("/sitemap.xml"), 1);
  assert.equal(countHits("/sitemap-a.xml"), 1);
  assert.equal(countHits("/sitemap-b.xml"), 1);
  assert.equal(countHits("/sitemap-c.xml"), 1);
  assert.equal(countHits("/sitemap-d.xml"), 0);
  assert.equal(countHits("/private/secret"), 0);
  assert.equal(countHits("/brochure.pdf"), 0);

  const json = JSON.parse(fs.readFileSync(path.join(outDir, "batch-report.json"), "utf8"));
  assert.equal(json.kind, "pagebench-batch");
  assert.equal(json.caps.discovered, 12);
  assert.equal(json.caps.selected, 3);
  assert.equal(json.totals.audited, 3);
  assert.equal(json.totals.errors, 0);
  assert.equal(json.totals.skippedByReason["robots-disallowed"], 1);
  assert.equal(json.totals.skippedByReason["duplicate"], 1);
  assert.equal(json.totals.skippedByReason["asset-extension"], 1);
  assert.equal(json.totals.skippedByReason["different-host"], 1);
  assert.equal(json.totals.overCap, 5);

  const picked = json.pages.map((p) => new URL(p.url).pathname);
  assert.deepEqual(picked.sort(), ["/about", "/blog/one", "/products/alpha"].sort());
  assert.ok(json.totals.avgScore >= 80, `avg score ${json.totals.avgScore}`);
  assert.equal(json.source.kind, "index");
  assert.equal(json.source.sitemapsVisited.length, 4);
  assert.equal(json.source.childLimitReached, true);

  // Origin-level crawler matrix + llms.
  const origin = json.origins[0];
  assert.equal(origin.robots.present, true);
  assert.equal(origin.llms.valid, true);
  const bots = Object.fromEntries(origin.robots.bots.map((b) => [b.name, b]));
  assert.equal(bots.GPTBot.status, "blocked");
  assert.equal(bots.GPTBot.group, "explicit");
  assert.equal(bots["OAI-SearchBot"].status, "partial");
  assert.equal(bots["OAI-SearchBot"].group, "wildcard");
  assert.equal(bots.ClaudeBot.status, "partial");

  // Clusters by first path segment.
  const clusters = Object.fromEntries(json.clusters.map((c) => [c.label, c]));
  assert.equal(clusters["/products/*"].pages, 1);
  assert.equal(clusters["/blog/*"].pages, 1);
  assert.equal(clusters["/about"].pages, 1);
  assert.ok(json.recurring.length >= 1);

  // HTML + Markdown deliverables.
  const html = fs.readFileSync(path.join(outDir, "batch-report.html"), "utf8");
  assert.match(html, /Site audit - 127\.0\.0\.1/);
  assert.match(html, /Prepared with PageBench/);
  assert.match(html, /GPTBot/);
  assert.match(html, /What to fix first/);
  assert.match(html, /Template clusters/);
  assert.match(html, /AI crawler &amp; GEO coverage/);
  assert.ok(!/undefined|NaN/.test(html), "no undefined/NaN leaked into HTML");
  const md = fs.readFileSync(path.join(outDir, "batch-report.md"), "utf8");
  assert.match(md, /^# Site audit - 127\.0\.0\.1/m);
  assert.match(md, /## Template clusters/);
  assert.match(md, /Prepared with PageBench/);
  assert.ok(!/undefined|NaN/.test(md), "no undefined/NaN leaked into Markdown");
});

test("cli batch: --max-pages over Free cap clamps with note; --strict-license exits 2", async () => {
  const outDir = tmpDir("batch-clamp");
  const clamped = await runCli(["audit", "--sitemap", `${baseUrl}/sitemap.xml`, "--max-pages", "6", `--out=${outDir}`, "--delay=0"], { cwd: tmpDir("cwd-clamp") });
  assert.equal(clamped.status, 0, clamped.stderr);
  assert.match(clamped.stderr, /note: --max-pages 6 exceeds the Free tier batch cap of 3; auditing 3 page\(s\)/);
  const json = JSON.parse(fs.readFileSync(path.join(outDir, "batch-report.json"), "utf8"));
  assert.equal(json.pages.length, 3);

  const strict = await runCli(["audit", "--sitemap", `${baseUrl}/sitemap.xml`, "--max-pages", "6", "--strict-license", "--delay=0"], { cwd: tmpDir("cwd-strict") });
  assert.equal(strict.status, 2);
  assert.match(strict.stderr, /exceeds the Free tier batch cap of 3 \(--strict-license\)/);
});

test("cli batch: Agency license unlocks 6 pages and white-label branding", async () => {
  const dir = tmpDir("batch-agency");
  const outDir = path.join(dir, "out");
  const r = await runCli(["audit", "--sitemap", `${baseUrl}/sitemap.xml`, "--max-pages", "6", `--out=${outDir}`, "--delay=0", "--white-label", "--brand=Northstar CRO", "--brand-color=#1d4ed8"], { env: proEnv("agency", dir), cwd: tmpDir("cwd-agency") });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/exceeds the .* batch cap/.test(r.stderr), r.stderr);
  const json = JSON.parse(fs.readFileSync(path.join(outDir, "batch-report.json"), "utf8"));
  assert.equal(json.license.tier, "agency");
  assert.equal(json.pages.length, 6);
  assert.equal(json.caps.selected, 6);
  const picked = json.pages.map((p) => new URL(p.url).pathname);
  assert.deepEqual(picked.sort(), ["/about", "/", "/blog/one", "/blog/two", "/products/alpha", "/products/beta"].sort());
  const html = fs.readFileSync(path.join(outDir, "batch-report.html"), "utf8");
  assert.match(html, /Northstar CRO/);
  assert.match(html, /#1d4ed8/);
  assert.ok(!/Prepared with PageBench/.test(html), "white-label HTML must not contain the PageBench footer");
  assert.ok(!/>PageBench</.test(html), "white-label HTML must not show the PageBench brand mark");
  const md = fs.readFileSync(path.join(outDir, "batch-report.md"), "utf8");
  assert.ok(!/Prepared with PageBench/.test(md), "white-label Markdown must not contain the PageBench footer");
  // The free offer still works with a magic link? No: --strict-license with an unlicensed run is covered above.
});

// ---------------------------------------------------------------------------
// --urls file input, local sitemap, CI gate
// ---------------------------------------------------------------------------

test("cli batch: --urls txt (comments, hash, trailing-slash dupe) and --json --ci reports gate result without writing files", async () => {
  const dir = tmpDir("urls-txt");
  const cwd = tmpDir("cwd-urls");
  const file = path.join(dir, "urls.txt");
  fs.writeFileSync(file, ["# three good pages", `${baseUrl}/`, `${baseUrl}/products/alpha#team`, `${baseUrl}/products/alpha/`, `${baseUrl}/about`, ""].join("\n"), "utf8");
  const ok = await runCli(["audit", "--urls", file, "--ci", "--min-score", "80", "--delay=0", "--json"], { cwd });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.kind, "pagebench-batch");
  assert.equal(parsed.pages.length, 3);
  assert.equal(parsed.totals.skippedByReason["duplicate"], 1);
  assert.equal(parsed.gate.passed, true);
  assert.equal(parsed.gate.failedPages, 0);
  assert.ok(!fs.existsSync(path.join(cwd, "pagebench-batch")), "--ci without --out must not write files");

  // One broken page fails the whole batch gate (exit 1).
  const badFile = path.join(dir, "bad.txt");
  fs.writeFileSync(badFile, [`${baseUrl}/`, `${baseUrl}/broken`, `${baseUrl}/about`].join("\n"), "utf8");
  const fail = await runCli(["audit", "--urls", badFile, "--ci", "--min-score", "80", "--delay=0"], { cwd });
  assert.equal(fail.status, 1, fail.stderr);
  assert.match(fail.stdout, /^PageBench batch CI \| 127\.0\.0\.1 \| 3\/3 pages audited/m);
  assert.match(fail.stdout, /PASS http:\/\/127\.0\.0\.1:\d+\/ \| Score: \d+\/100 \(A\)/);
  assert.match(fail.stdout, new RegExp(`FAIL ${baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/broken \\| Score: \\d+\\/100 \\([A-F]\\) .*score \\d+ < --min-score 80`));
  assert.match(fail.stdout, /GATE FAILED: 1 of 3 pages failed \(--min-score 80\)/);

  // JSON array input + JSON CI output.
  const jsonFile = path.join(dir, "urls.json");
  fs.writeFileSync(jsonFile, JSON.stringify([`${baseUrl}/`, `${baseUrl}/broken`, `${baseUrl}/about`]), "utf8");
  const failJson = await runCli(["audit", "--urls", jsonFile, "--ci", "--min-score", "80", "--delay=0", "--json"], { cwd });
  assert.equal(failJson.status, 1, failJson.stderr);
  const parsedFail = JSON.parse(failJson.stdout);
  assert.equal(parsedFail.gate.passed, false);
  assert.equal(parsedFail.gate.failedPages, 1);
  assert.equal(parsedFail.gate.failures.length, 1);
  assert.match(parsedFail.gate.failures[0].url, /\/broken$/);
  assert.match(parsedFail.gate.failures[0].reasons.join("; "), /--min-score 80/);

  // --fail-on-high also fails on the broken page.
  const high = await runCli(["audit", "--urls", jsonFile, "--ci", "--fail-on-high", "--delay=0"], { cwd });
  assert.equal(high.status, 1, high.stderr);
  assert.match(high.stdout, /GATE FAILED: 1 of 3 pages failed \(--fail-on-high\)/);
});

test("cli batch: local .xml sitemap file (same-host inferred) and gzipped sitemap rejection", async () => {
  const dir = tmpDir("local-xml");
  const xmlFile = path.join(dir, "sitemap.xml");
  fs.writeFileSync(xmlFile, `<?xml version="1.0"?><urlset>
    <url><loc>${baseUrl}/products/alpha</loc></url>
    <url><loc>${baseUrl}/blog/one</loc></url>
    <url><loc>${baseUrl}/products/beta</loc></url>
    <url><loc>https://other.example/elsewhere</loc></url>
  </urlset>`, "utf8");
  const outDir = path.join(dir, "out");
  const r = await runCli(["audit", "--sitemap", xmlFile, "--max-pages", "2", `--out=${outDir}`, "--delay=0"], { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(fs.readFileSync(path.join(outDir, "batch-report.json"), "utf8"));
  assert.equal(json.source.kind, "urlset");
  assert.deepEqual(json.pages.map((p) => new URL(p.url).pathname).sort(), ["/blog/one", "/products/alpha"].sort());
  assert.equal(json.totals.skippedByReason["different-host"], 1);

  const gz = await runCli(["audit", "--sitemap", `${baseUrl}/sitemap.xml.gz`, "--delay=0"], { cwd: dir });
  assert.equal(gz.status, 2);
  assert.match(gz.stderr, /Gzipped sitemaps \(\.xml\.gz\) are not supported/);
});

test("cli batch: usage errors exit 2 (input combinations, missing files, bad flags)", async () => {
  const dir = tmpDir("usage");
  const txt = path.join(dir, "u.txt");
  fs.writeFileSync(txt, `${baseUrl}/\n`, "utf8");
  const both = await runCli(["audit", "--sitemap", `${baseUrl}/sitemap.xml`, "--urls", txt], { cwd: dir });
  assert.equal(both.status, 2);
  assert.match(both.stderr, /Use either --sitemap or --urls/);
  const mixed = await runCli(["audit", `${baseUrl}/`, "--sitemap", `${baseUrl}/sitemap.xml`], { cwd: dir });
  assert.equal(mixed.status, 2);
  assert.match(mixed.stderr, /Do not combine a <url> argument/);
  const wrongCmd = await runCli([`${baseUrl}/`, "--urls", txt], { cwd: dir });
  assert.equal(wrongCmd.status, 2);
  assert.match(wrongCmd.stderr, /Batch mode is invoked as: pagebench audit/);
  const noFile = await runCli(["audit", "--urls", path.join(dir, "missing.txt")], { cwd: dir });
  assert.equal(noFile.status, 2);
  assert.match(noFile.stderr, /Could not read --urls file/);
  const badPages = await runCli(["audit", "--urls", txt, "--max-pages", "0"], { cwd: dir });
  assert.equal(badPages.status, 2);
  assert.match(badPages.stderr, /--max-pages must be a positive integer/);
  const badDelay = await runCli(["audit", "--urls", txt, "--delay", "abc"], { cwd: dir });
  assert.equal(badDelay.status, 2);
  assert.match(badDelay.stderr, /--delay must be a non-negative number/);
  const missingVal = await runCli(["audit", "--sitemap"], { cwd: dir });
  assert.equal(missingVal.status, 2);
  assert.match(missingVal.stderr, /--sitemap requires a value/);
  const help = await runCli(["--help"], { cwd: dir });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Batch site audit/);
  assert.match(help.stdout, /--sitemap=<url\|file>/);
});

test("batch renderers: white-label variants omit PageBench branding; free variant keeps footer", () => {
  const summary = {
    kind: "pagebench-batch", generatedAt: "2026-12-21T00:00:00.000Z", mode: "raw-html",
    source: { type: "sitemap", value: "https://example.com/sitemap.xml" },
    license: { tier: "agency", label: "Agency" },
    caps: { requestedCap: 1, discovered: 1, eligible: 1, allowed: 1, selected: 1 },
    totals: { discovered: 1, eligible: 1, allowed: 1, audited: 1, errors: 0, skipped: 0, skippedByReason: {}, overCap: 0, avgScore: 92, worst: { url: "https://example.com/", score: 92, grade: "A" }, best: { url: "https://example.com/", score: 92, grade: "A" }, uniqueVendors: [], jsonLdPages: 1, jsonLdValidPages: 1, canonicalPages: 1, canonicalOkPages: 1, totalWords: 120 },
    origins: [{ origin: "https://example.com", robots: { present: true, url: "https://example.com/robots.txt", groups: 1, sitemaps: [], summary: {}, bots: [{ name: "GPTBot", operator: "OpenAI", purpose: "Model training crawl", tier: "training", status: "allowed", group: "wildcard" }] }, llms: { present: true, valid: true, url: "https://example.com/llms.txt", title: "Example", links: 2, issues: [] } }],
    clusters: [{ key: "__root__", label: "/", pages: 1, avgScore: 92, worstScore: 92, topIssue: { severity: "low", sample: "No canonical link - duplicates can dilute search signals.", pages: 1 } }],
    recurring: [{ key: "x", severity: "low", sample: "No canonical link - duplicates can dilute search signals.", pages: 1, of: 1, pct: 100 }],
    pages: [{ requestedUrl: "https://example.com/", url: "https://example.com/", title: "Example", status: 200, score: 92, grade: "A", scores: { overall: 92, geo: 95, scripts: 90, meta: 88 }, words: 120, jsonLd: { present: true, types: ["Organization"], valid: true, errors: 0 }, canonical: null, canonicalOk: false, vendors: [], findings: [{ severity: "low", msg: "No canonical link - duplicates can dilute search signals." }], topFixes: ["No canonical link - duplicates can dilute search signals."] }],
    skipped: [], skippedTotal: 0, gate: null,
  };
  const freeHtml = renderBatchHtml(summary, {});
  assert.match(freeHtml, /Prepared with PageBench/);
  assert.match(freeHtml, /GPTBot/);
  const proHtml = renderBatchHtml(summary, { whiteLabel: true, brand: "Northstar CRO", brandColor: "#123456" });
  assert.match(proHtml, /Northstar CRO/);
  assert.match(proHtml, /#123456/);
  assert.ok(!/Prepared with PageBench/.test(proHtml));
  assert.ok(!/PageBench/.test(proHtml), "white-label HTML must not mention PageBench anywhere");
  const proMd = renderBatchMarkdown(summary, { whiteLabel: true, brand: "Northstar CRO" });
  assert.ok(!/PageBench/.test(proMd), "white-label Markdown must not mention PageBench anywhere");
  const badHtml = renderBatchHtml({ ...summary, pages: [{ requestedUrl: "https://example.com/x", url: "https://example.com/x", error: "HTTP 500" }], totals: { ...summary.totals, audited: 0, errors: 1, avgScore: null, worst: null, best: null, uniqueVendors: [], jsonLdPages: 0, jsonLdValidPages: 0, canonicalPages: 0, canonicalOkPages: 0, totalWords: 0 } }, {});
  assert.match(badHtml, /Pages that could not be fetched/);
  assert.match(badHtml, /HTTP 500/);
  assert.ok(!/undefined|NaN/.test(badHtml));
});
