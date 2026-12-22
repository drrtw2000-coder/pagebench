import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  diagnoseIntent, isIntent, INTENTS, SCHEMA, RECEIPT_SCHEMA, PAGEBENCH_CHECKOUT,
  MAX_PATCH_BYTES, canonicalJson, computeReceiptDigest,
} from "../lib/agent-ready.mjs";
import {
  verifyOfflineKeyEdge, validateOnlineKeyEdge, resolveEdgeTier,
  EDGE_POLAR_ORG_ID, EDGE_BENEFIT_TIERS,
} from "../lib/edge-license.mjs";
import { generateKeyPair, signLicense, verifyOfflineKey } from "../lib/license.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP = path.resolve(__dirname, "..", "bin", "pagebench-mcp.mjs");
const NOW = "2026-12-21T07:00:00.000Z";

const GOOD_CHECKOUT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Field Kit - Trailhead Supply</title><meta name="description" content="Waterproof field kit for crews working outside in rough weather."><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Field Kit","offers":{"@type":"Offer","price":"129.00","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script></head><body><h1>Field Kit</h1><p>Durable waterproof field kit built for crews working outside in rough weather, with replaceable parts and fast shipping from our warehouse.</p><form action="/checkout" method="post"><button type="submit">Buy now</button></form></body></html>`;

const BAD_CHECKOUT = `<html><head><title>Coming soon</title></head><body><h1>Coming soon</h1><p>Our store is opening soon with new products for everyone who loves the outdoors and reliable gear.</p></body></html>`;

const OFFER_NO_AVAIL = `<!doctype html><html><head><title>Kit</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Field Kit","offers":{"@type":"Offer","price":"129.00","priceCurrency":"USD"}}</script></head><body><h1>Field Kit</h1><p>Durable waterproof field kit built for crews working outside in rough weather with replaceable parts and fast shipping.</p><a href="/cart">Cart</a></body></html>`;

const PLACEHOLDER_OFFER = `<!doctype html><html><head><title>Kit</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Field Kit","offers":{"@type":"Offer","price":"REPLACE_ME","priceCurrency":"USD"}}</script></head><body><h1>Field Kit</h1><p>Durable waterproof field kit built for crews working outside in rough weather with replaceable parts and fast shipping.</p><form action="/checkout" method="post"><button type="submit">Buy now</button></form></body></html>`;

const GOOD_LEAD = `<!doctype html><html><head><title>Contact</title></head><body><h1>Talk to us</h1><p>Send a message and our team replies within one business day with a clear quote for your project and timeline.</p><form action="/contact" method="post"><label>Email <input type="email" name="email" required></label><button type="submit">Send</button></form></body></html>`;

const BAD_LEAD = `<html><head><title>Contact</title></head><body><h1>Talk to us</h1><p>Send a message and our team replies within one business day with a clear quote for your project and timeline.</p></body></html>`;

const BROKEN_FORM = `<html><head><title>Contact</title></head><body><h1>Talk to us</h1><p>Send a message and our team replies within one business day with a clear quote for your project and timeline.</p><form method="post"><input type="text" name="name"></form></body></html>`;

const GOOD_BOOKING = `<!doctype html><html><head><title>Book a visit</title></head><body><h1>Book a visit</h1><p>Schedule a 30 minute consultation with our team and get a clear next step for your project, budget and timeline.</p><a href="https://calendly.com/acme/intro">Book now</a></body></html>`;

const PHONE_NOT_LINKED = `<!doctype html><html><head><title>Book a visit</title></head><body><h1>Book a visit</h1><p>Call us at (555) 123-4567 to schedule your appointment. Our team answers Monday through Friday from nine to five with friendly help for every visitor.</p><a href="https://calendly.com/acme/intro">Book now</a></body></html>`;

const BAD_BOOKING = `<html><head><title>Visit us</title></head><body><h1>Visit us</h1><p>We are open every weekday and welcome walk-ins for consultations about your project needs and questions.</p></body></html>`;

const GOOD_PRICING = `<!doctype html><html><head><title>Pricing - Acme</title><meta name="description" content="Simple plans for every team."><script type="application/ld+json">{"@context":"https://schema.org","@type":"Offer","price":"29.00","priceCurrency":"USD"}</script></head><body><h1>Pricing</h1><p>Plans start at $29 per month and include onboarding, weekly reporting and a dedicated support channel for every team.</p><a href="/pricing">Pricing</a></body></html>`;

const BAD_PRICING = `<html><head><title>Acme</title></head><body><h1>Acme Consulting</h1><p>We help teams plan, build and launch reliable software with clear scope and weekly demos for every stakeholder involved.</p></body></html>`;

const PRICE_NO_SCHEMA = `<!doctype html><html><head><title>Acme</title></head><body><h1>Acme Consulting</h1><p>Our flagship plan starts at $49 per month and includes onboarding, weekly reporting and a dedicated support channel for every team.</p><a href="/pricing">Pricing</a></body></html>`;

const GOOD_CITATION = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Northstar Analytics</title><meta name="description" content="Northstar Analytics builds warehouse-native dashboards for operations teams."><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Northstar Analytics","url":"https://northstar.example/"}</script><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Northstar Analytics","url":"https://northstar.example/"}</script></head><body><h1>Warehouse-native dashboards</h1><p>Northstar Analytics helps operations teams turn warehouse data into dashboards they can trust. Connect your sources, define shared metrics and share live views with every team. Setup takes an afternoon, not a quarter, and every dashboard ships with clear ownership and alerting so the numbers stay useful as your business grows.</p></body></html>`;

const BAD_CITATION = `<html><head><title>Hidden</title><meta name="robots" content="noindex"></head><body><h1>Draft</h1><p>Short draft copy only.</p></body></html>`;

const CSR_SHELL = `<!doctype html><html><head><title>App</title><script src="/bundle.js"></script></head><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript></body></html>`;

const WAF_HTML = `<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>`;

const ROBOTS_ALLOW = "User-agent: *\nAllow: /\n";
const ROBOTS_BLOCK_ANSWER = "User-agent: OAI-SearchBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n";
const LLMS_GOOD = "# Northstar Analytics\n\n> Warehouse-native dashboards for operations teams.\n\n## Pages\n\n- [Home](https://northstar.example/)\n";

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

test("diagnoseIntent contract: free tier omits patch and receipt, is deterministic and offers the founder CTA", async () => {
  assert.deepEqual(INTENTS, ["checkout", "lead_capture", "booking", "pricing", "ai_citation"]);
  assert.equal(isIntent("checkout"), true);
  assert.equal(isIntent("nope"), false);
  const r1 = await diagnoseIntent({ url: "https://shop.example/products/field-kit", intent: "checkout", html: GOOD_CHECKOUT, robotsTxt: ROBOTS_ALLOW, llmsTxt: null, now: NOW });
  const r2 = await diagnoseIntent({ url: "https://shop.example/products/field-kit", intent: "checkout", html: GOOD_CHECKOUT, robotsTxt: ROBOTS_ALLOW, llmsTxt: null, now: NOW });
  assert.deepEqual(r1, r2);
  assert.equal(r1.schema, SCHEMA);
  assert.equal(r1.ok, true);
  assert.equal(r1.intent, "checkout");
  assert.equal(r1.ready, true);
  assert.equal(r1.tier, "free");
  assert.equal(r1.confidence, "static_html");
  assert.deepEqual(r1.unverifiedChecks, ["js_hydration", "layout_occlusion"]);
  assert.deepEqual(r1.blockers, []);
  assert.equal("minimalPatch" in r1, false);
  assert.equal("receipt" in r1, false);
  assert.equal(r1.cta.type, "founder_unlock");
  assert.equal(r1.cta.priceUsd, 49);
  assert.equal(r1.cta.url, PAGEBENCH_CHECKOUT.founder);
  assert.equal(r1.generatedAt, NOW);

  const bad = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: BAD_CHECKOUT, tier: "free", now: NOW });
  assert.equal(bad.ready, false);
  assert.equal(bad.blockers.length, 2);
  assert.equal("minimalPatch" in bad, false);
  assert.equal("receipt" in bad, false);
  assert.equal(bad.cta.type, "founder_unlock");
});

test("diagnoseIntent paid tiers unlock a minimal patch under 1 KB and a deterministic sha256 receipt", async () => {
  const founder = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: BAD_CHECKOUT, tier: "founder", now: NOW });
  assert.equal(founder.tier, "founder");
  assert.equal(founder.licenseValid, true);
  assert.ok(founder.minimalPatch);
  assert.equal(founder.minimalPatch.type, "checkout_form");
  assert.equal(founder.minimalPatch.language, "html");
  assert.ok(founder.minimalPatch.bytes > 0 && founder.minimalPatch.bytes <= MAX_PATCH_BYTES);
  assert.ok(founder.minimalPatch.bytes < 1024);
  assert.equal(founder.receipt.schema, RECEIPT_SCHEMA);
  assert.equal(founder.receipt.algorithm, "sha256");
  assert.match(founder.receipt.digest, /^[0-9a-f]{64}$/);
  assert.equal("cta" in founder, false);

  // Independent recomputation of the receipt digest over the canonical payload.
  const expected = sha256(canonicalJson({
    schema: SCHEMA,
    url: "https://shop.example/",
    intent: "checkout",
    ready: false,
    blockerCodes: founder.blockers.map((b) => b.code),
    htmlSha256: sha256(BAD_CHECKOUT),
    generatedAt: NOW,
  }));
  assert.equal(founder.receipt.digest, expected);
  assert.equal(founder.receipt.digest, await computeReceiptDigest({
    url: "https://shop.example/", intent: "checkout", ready: false, blockers: founder.blockers, htmlSha256: sha256(BAD_CHECKOUT), generatedAt: NOW,
  }));

  const agency = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: BAD_CHECKOUT, tier: "agency", now: NOW });
  assert.equal(agency.tier, "agency");
  assert.equal(agency.receipt.digest, founder.receipt.digest);
  assert.equal(agency.minimalPatch.bytes, founder.minimalPatch.bytes);

  const again = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: BAD_CHECKOUT, tier: "founder", now: NOW });
  assert.deepEqual(again, founder);

  const badTier = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: BAD_CHECKOUT, tier: "enterprise", now: NOW });
  assert.equal(badTier.tier, "free");
  assert.equal("minimalPatch" in badTier, false);
});

test("checkout intent: action and offer blockers, availability, placeholder price rejection", async () => {
  const bad = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: BAD_CHECKOUT, now: NOW });
  assert.deepEqual(bad.blockers.map((b) => b.code), ["NO_CHECKOUT_ACTION", "NO_OFFER_SCHEMA"]);
  assert.ok(bad.blockers.every((b) => b.severity === "high" && b.detail && b.fix));
  assert.equal(bad.ready, false);

  const noAvail = await diagnoseIntent({ url: "https://shop.example/products/kit", intent: "checkout", html: OFFER_NO_AVAIL, tier: "founder", now: NOW });
  assert.equal(noAvail.ready, true);
  assert.deepEqual(noAvail.blockers.map((b) => b.code), ["MISSING_AVAILABILITY"]);
  assert.equal(noAvail.minimalPatch.type, "jsonld_offer");
  assert.match(noAvail.minimalPatch.snippet, /InStock/);

  const placeholder = await diagnoseIntent({ url: "https://shop.example/products/kit", intent: "checkout", html: PLACEHOLDER_OFFER, now: NOW });
  assert.deepEqual(placeholder.blockers.map((b) => b.code), ["NO_OFFER_SCHEMA"]);

  const good = await diagnoseIntent({ url: "https://shop.example/products/field-kit", intent: "checkout", html: GOOD_CHECKOUT, now: NOW });
  assert.deepEqual(good, { ...good, ready: true, blockers: [] });
});

test("lead_capture intent: form action, email field and submit control blockers and patches", async () => {
  const good = await diagnoseIntent({ url: "https://acme.example/contact", intent: "lead_capture", html: GOOD_LEAD, now: NOW });
  assert.equal(good.ready, true);
  assert.deepEqual(good.blockers, []);

  const bad = await diagnoseIntent({ url: "https://acme.example/", intent: "lead_capture", html: BAD_LEAD, tier: "founder", now: NOW });
  assert.equal(bad.ready, false);
  assert.deepEqual(bad.blockers.map((b) => b.code), ["NO_EMAIL_FIELD", "NO_FORM_ACTION"]);
  assert.ok(bad.blockers.every((b) => b.severity === "high"));
  assert.equal(bad.minimalPatch.type, "lead_form_html");
  assert.match(bad.minimalPatch.snippet, /<form action="\/contact" method="post">/);
  assert.match(bad.minimalPatch.snippet, /type="email"/);
  assert.match(bad.minimalPatch.snippet, /type="submit"/);

  const broken = await diagnoseIntent({ url: "https://acme.example/", intent: "lead_capture", html: BROKEN_FORM, tier: "founder", now: NOW });
  assert.deepEqual(broken.blockers.map((b) => b.code), ["NO_EMAIL_FIELD", "NO_FORM_ACTION", "NO_SUBMIT_CONTROL"]);
  assert.equal(broken.blockers[2].severity, "medium");
  assert.equal(broken.minimalPatch.type, "email_field");
});

test("booking intent: scheduler link vs tel link, untappable phone blocker and tel patch", async () => {
  const good = await diagnoseIntent({ url: "https://clinic.example/", intent: "booking", html: GOOD_BOOKING, now: NOW });
  assert.equal(good.ready, true);
  assert.deepEqual(good.blockers, []);

  const phone = await diagnoseIntent({ url: "https://clinic.example/", intent: "booking", html: PHONE_NOT_LINKED, tier: "founder", now: NOW });
  assert.equal(phone.ready, true);
  assert.deepEqual(phone.blockers.map((b) => b.code), ["PHONE_NOT_TAPPABLE"]);
  assert.equal(phone.blockers[0].severity, "medium");
  assert.equal(phone.minimalPatch.type, "tel_link");
  assert.match(phone.minimalPatch.snippet, /tel:\+?5551234567/);

  const bad = await diagnoseIntent({ url: "https://clinic.example/", intent: "booking", html: BAD_BOOKING, now: NOW });
  assert.equal(bad.ready, false);
  assert.deepEqual(bad.blockers.map((b) => b.code), ["NO_BOOKING_ACTION"]);
  assert.equal(bad.blockers[0].severity, "high");

  const tel = await diagnoseIntent({ url: "https://clinic.example/", intent: "booking", html: `<html><head><title>Call</title></head><body><h1>Call us</h1><p>Phone us on <a href="tel:+15551234567">(555) 123-4567</a> during business hours for help.</p></body></html>`, now: NOW });
  assert.equal(tel.ready, true);
  assert.deepEqual(tel.blockers, []);
});

test("pricing intent: price signals, offer schema, pricing link and patches", async () => {
  const good = await diagnoseIntent({ url: "https://acme.example/pricing", intent: "pricing", html: GOOD_PRICING, now: NOW });
  assert.equal(good.ready, true);
  assert.deepEqual(good.blockers, []);

  const bad = await diagnoseIntent({ url: "https://acme.example/", intent: "pricing", html: BAD_PRICING, tier: "founder", now: NOW });
  assert.equal(bad.ready, false);
  assert.deepEqual(bad.blockers.map((b) => b.code), ["NO_PRICE_SIGNAL", "NO_PRICING_LINK"]);
  assert.equal(bad.blockers[0].severity, "high");
  assert.equal(bad.minimalPatch.type, "price_line");
  assert.match(bad.minimalPatch.snippet, /href="\/pricing"/);

  const priceOnly = await diagnoseIntent({ url: "https://acme.example/", intent: "pricing", html: PRICE_NO_SCHEMA, tier: "founder", now: NOW });
  assert.equal(priceOnly.ready, true);
  assert.deepEqual(priceOnly.blockers.map((b) => b.code), ["NO_OFFER_SCHEMA"]);
  assert.equal(priceOnly.blockers[0].severity, "medium");
  assert.equal(priceOnly.minimalPatch.type, "jsonld_offer");
  assert.match(priceOnly.minimalPatch.snippet, /"price":"49"/);
  assert.match(priceOnly.minimalPatch.snippet, /"priceCurrency":"USD"/);
});

test("ai_citation intent: robots AI blocks, noindex, llms.txt, JSON-LD, meta and H1 checks", async () => {
  const good = await diagnoseIntent({ url: "https://northstar.example/", intent: "ai_citation", html: GOOD_CITATION, robotsTxt: ROBOTS_ALLOW, llmsTxt: LLMS_GOOD, now: NOW });
  assert.equal(good.ready, true);
  assert.deepEqual(good.blockers, []);

  const bad = await diagnoseIntent({ url: "https://northstar.example/", intent: "ai_citation", html: BAD_CITATION, robotsTxt: ROBOTS_BLOCK_ANSWER, llmsTxt: null, tier: "founder", now: NOW });
  assert.equal(bad.ready, false);
  assert.deepEqual(bad.blockers.map((b) => b.code), ["NOINDEX", "ROBOTS_AI_BLOCKED", "MISSING_LLMS_TXT"]);
  assert.equal(bad.blockers[0].severity, "high");
  assert.equal(bad.blockers[1].severity, "high");
  assert.equal(bad.blockers[2].severity, "medium");
  assert.match(bad.blockers[1].detail, /OAI-SearchBot/);
  // Meta-only noindex on a page with robots blocked: top patch fixes the meta tag first.
  assert.equal(bad.minimalPatch.type, "meta_robots");
  assert.match(bad.minimalPatch.snippet, /content="index,follow/);

  // Header-only noindex cannot be patched in HTML; the robots_allow patch is next in line.
  const headerNoindex = await diagnoseIntent({
    url: "https://northstar.example/", intent: "ai_citation", html: GOOD_CITATION,
    robotsTxt: ROBOTS_BLOCK_ANSWER, llmsTxt: LLMS_GOOD, headers: { "x-robots-tag": "noindex" }, tier: "founder", now: NOW,
  });
  assert.equal(headerNoindex.ready, false);
  assert.deepEqual(headerNoindex.blockers.map((b) => b.code), ["NOINDEX", "ROBOTS_AI_BLOCKED"]);
  assert.equal(headerNoindex.minimalPatch.type, "robots_allow");
  assert.match(headerNoindex.minimalPatch.snippet, /User-agent: OAI-SearchBot/);
  assert.match(headerNoindex.minimalPatch.snippet, /Allow: \//);

  // Missing JSON-LD, meta description, H1 and thin copy on a clean robots/llms page.
  const thin = await diagnoseIntent({
    url: "https://northstar.example/", intent: "ai_citation",
    html: "<html><head><title>Thin</title></head><body><p>Just a few words here on the page today.</p></body></html>",
    robotsTxt: ROBOTS_ALLOW, llmsTxt: "# Northstar\n\n> Summary line.\n\n## Pages\n\n- [Home](https://northstar.example/)\n", tier: "founder", now: NOW,
  });
  assert.equal(thin.ready, true);
  // Three medium blockers fill the cap; low-severity MISSING_H1 sorts out of the top 3.
  assert.deepEqual(thin.blockers.map((b) => b.code), ["MISSING_META_DESCRIPTION", "NO_JSONLD", "THIN_STATIC_CONTENT"]);
  assert.ok(thin.blockers.every((b) => b.severity === "medium"));
  assert.equal(thin.minimalPatch.type, "meta_description");
  assert.match(thin.minimalPatch.snippet, /<meta name="description"/);

  const invalidLlms = await diagnoseIntent({
    url: "https://northstar.example/", intent: "ai_citation", html: GOOD_CITATION, robotsTxt: ROBOTS_ALLOW,
    llmsTxt: "no heading no quote no sections", now: NOW,
  });
  assert.deepEqual(invalidLlms.blockers.map((b) => b.code), ["LLMS_TXT_ISSUES"]);
  assert.equal(invalidLlms.ready, true);

  const badJsonLd = await diagnoseIntent({
    url: "https://northstar.example/", intent: "ai_citation",
    html: GOOD_CITATION.replace("</head>", `<script type="application/ld+json">{not json}</script></head>`),
    robotsTxt: ROBOTS_ALLOW, llmsTxt: LLMS_GOOD, now: NOW,
  });
  assert.deepEqual(badJsonLd.blockers.map((b) => b.code), ["INVALID_JSONLD"]);
  assert.equal(badJsonLd.blockers[0].severity, "medium");
});

test("CSR empty shell and WAF challenges route to the $149 remediation CTA and never get an HTML patch", async () => {
  const shellFree = await diagnoseIntent({ url: "https://app.example/", intent: "ai_citation", html: CSR_SHELL, now: NOW });
  assert.equal(shellFree.ready, false);
  assert.deepEqual(shellFree.blockers.map((b) => b.code), ["CSR_EMPTY_SHELL"]);
  assert.equal(shellFree.blockers[0].severity, "high");
  assert.equal(shellFree.cta.type, "remediation_pack");
  assert.equal(shellFree.cta.priceUsd, 149);
  assert.equal(shellFree.cta.url, PAGEBENCH_CHECKOUT.remediation);

  const shellPaid = await diagnoseIntent({ url: "https://app.example/", intent: "checkout", html: CSR_SHELL, tier: "agency", now: NOW });
  assert.equal(shellPaid.minimalPatch, null);
  assert.ok(shellPaid.receipt && shellPaid.receipt.digest.length === 64);
  assert.equal(shellPaid.cta.type, "remediation_pack");

  const shellNoindex = await diagnoseIntent({ url: "https://app.example/", intent: "ai_citation", html: CSR_SHELL.replace("<title>App</title>", `<title>App</title><meta name="robots" content="noindex">`), now: NOW });
  assert.deepEqual(shellNoindex.blockers.map((b) => b.code), ["CSR_EMPTY_SHELL", "NOINDEX"]);

  const waf = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: WAF_HTML, status: 403, headers: { "cf-mitigated": "challenge" }, now: NOW });
  assert.equal(waf.ready, false);
  assert.deepEqual(waf.blockers.map((b) => b.code), ["WAF_CHALLENGE"]);
  assert.equal(waf.cta.type, "remediation_pack");
  assert.equal(waf.cta.priceUsd, 149);

  const waf200 = await diagnoseIntent({ url: "https://shop.example/", intent: "checkout", html: WAF_HTML, status: 200, now: NOW });
  assert.deepEqual(waf200.blockers.map((b) => b.code), ["WAF_CHALLENGE"]);

  const httpError = await diagnoseIntent({ url: "https://shop.example/", intent: "pricing", html: "<html><body><h1>Oops</h1><p>Something went wrong on our side today.</p></body></html>", status: 500, now: NOW });
  assert.equal(httpError.ready, false);
  assert.deepEqual(httpError.blockers.map((b) => b.code), ["HTTP_ERROR"]);
  assert.equal("cta" in httpError, true);
  assert.equal(httpError.cta.type, "founder_unlock");
});

test("invalid inputs throw and blocker ordering is deterministic, severity-first and capped at 3", async () => {
  await assert.rejects(() => diagnoseIntent({ url: "not a url", intent: "checkout", html: "" }), TypeError);
  await assert.rejects(() => diagnoseIntent({ url: "ftp://example.com/", intent: "checkout", html: "" }), TypeError);
  await assert.rejects(() => diagnoseIntent({ url: "https://example.com/", intent: "bogus", html: "" }), RangeError);
  await assert.rejects(() => diagnoseIntent({ url: "https://example.com/", html: "" }), RangeError);

  const messy = `<html><head><title>Messy</title><meta name="robots" content="noindex"></head><body><h1>Messy</h1><p>Tiny.</p></body></html>`;
  const r1 = await diagnoseIntent({ url: "https://messy.example/", intent: "ai_citation", html: messy, robotsTxt: ROBOTS_BLOCK_ANSWER, llmsTxt: null, now: NOW });
  const r2 = await diagnoseIntent({ url: "https://messy.example/", intent: "ai_citation", html: messy, robotsTxt: ROBOTS_BLOCK_ANSWER, llmsTxt: null, now: NOW });
  assert.equal(r1.blockers.length, 3);
  assert.deepEqual(r1.blockers.map((b) => b.code), ["NOINDEX", "ROBOTS_AI_BLOCKED", "MISSING_LLMS_TXT"]);
  assert.deepEqual(r1.blockers.map((b) => b.severity), ["high", "high", "medium"]);
  assert.equal(r1.generatedAt, r2.generatedAt);
  assert.deepEqual(r1, r2);

  // Shared unfixable codes sort ahead of NO_* codes on the same severity (C < H < I < N etc.).
  const combined = await diagnoseIntent({ url: "https://x.example/", intent: "ai_citation", html: `<html><head><title>x</title></head><body><div id="root"></div><noscript>Enable JavaScript</noscript></body></html>`, status: 200, now: NOW });
  assert.deepEqual(combined.blockers.map((b) => b.code), ["CSR_EMPTY_SHELL"]);
});

test("edge-license: offline PB1 Ed25519 verification, tampering, expiry and tier fallbacks", async () => {
  const { publicKeyPem, privateKeyPem } = generateKeyPair();
  const founderKey = signLicense({ tier: "founder", sub: "buyer@example.com", exp: 0, iat: 1700000000 }, privateKeyPem);
  const agencyKey = signLicense({ tier: "agency", sub: "agency@example.com", exp: 0, iat: 1700000000 }, privateKeyPem);
  const expiredKey = signLicense({ tier: "founder", sub: "old@example.com", exp: 1700000000, iat: 1690000000 }, privateKeyPem);
  // Parity: the Node verifier accepts the same key the edge verifier accepts.
  assert.equal(verifyOfflineKey(founderKey, { publicKeyPem }).ok, true);

  const okFounder = await verifyOfflineKeyEdge(founderKey, { publicKeyPem, now: Date.parse(NOW) });
  assert.equal(okFounder.ok, true);
  assert.equal(okFounder.tier, "founder");
  assert.equal(okFounder.sub, "buyer@example.com");
  assert.equal(okFounder.exp, 0);
  assert.equal((await verifyOfflineKeyEdge(agencyKey, { publicKeyPem })).tier, "agency");

  const expired = await verifyOfflineKeyEdge(expiredKey, { publicKeyPem, now: Date.parse(NOW) });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "expired");

  const tamperedSig = founderKey.slice(0, -2) + (founderKey.endsWith("AA") ? "BB" : "AA");
  const badSig = await verifyOfflineKeyEdge(tamperedSig, { publicKeyPem });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.reason, "bad-signature");

  const parts = founderKey.split(".");
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  payload.tier = "agency";
  const forgedPayload = `PB1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${parts[2]}`;
  const forged = await verifyOfflineKeyEdge(forgedPayload, { publicKeyPem });
  assert.equal(forged.ok, false);
  assert.equal(forged.reason, "bad-signature");

  // Unsupported tier inside a correctly signed payload.
  const weirdJson = JSON.stringify({ v: 1, tier: "enterprise", sub: "", iat: 1, exp: 0 });
  const weirdSig = crypto.sign(null, Buffer.from(weirdJson, "utf8"), crypto.createPrivateKey(privateKeyPem));
  const weirdKey = `PB1.${Buffer.from(weirdJson).toString("base64url")}.${Buffer.from(weirdSig).toString("base64url")}`;
  assert.equal((await verifyOfflineKeyEdge(weirdKey, { publicKeyPem })).reason, "bad-tier");

  assert.equal((await verifyOfflineKeyEdge(founderKey, { publicKeyPem: "" })).reason, "no-public-key");
  assert.equal((await verifyOfflineKeyEdge("PB1.bad", { publicKeyPem })).reason, "bad-format");

  const noKey = await resolveEdgeTier("", { env: {}, now: Date.parse(NOW) });
  assert.equal(noKey.tier, "free");
  assert.equal(noKey.valid, false);
  const viaEnv = await resolveEdgeTier(founderKey, { env: { PAGEBENCH_LICENSE_PUBLIC_KEY: publicKeyPem.replace(/\n/g, "\\n") }, now: Date.parse(NOW) });
  assert.equal(viaEnv.tier, "founder");
  assert.equal(viaEnv.valid, true);
  assert.equal(viaEnv.source, "offline");
  const bad = await resolveEdgeTier(tamperedSig, { publicKeyPem, now: Date.parse(NOW) });
  assert.equal(bad.tier, "free");
  assert.equal(bad.valid, false);
});

test("edge-license: online Polar validate mock maps benefit ids and key prefixes, rejects bad responses", async () => {
  const env = { PAGEBENCH_LICENSE_VALIDATE_URL: "https://validate.mock/v1/customer-portal/license-keys/validate" };
  const calls = [];
  const mockFetch = (body, status = 200) => async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), method: init.method });
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  };
  const now = Date.parse(NOW);

  const agency = await validateOnlineKeyEdge("PBA-live-123", {
    env, now, fetchImpl: mockFetch({ valid: true, status: "granted", benefit_id: "71c7e0d4-713d-47f4-b2df-83b2b8e9b460" }),
  });
  assert.equal(agency.ok, true);
  assert.equal(agency.tier, "agency");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, env.PAGEBENCH_LICENSE_VALIDATE_URL);
  assert.deepEqual(calls[0].body, { key: "PBA-live-123", organization_id: EDGE_POLAR_ORG_ID });
  assert.equal(EDGE_BENEFIT_TIERS["71c7e0d4-713d-47f4-b2df-83b2b8e9b460"], "agency");
  assert.equal(EDGE_BENEFIT_TIERS["861db61f-f64c-4f18-8ca5-ac85b104a398"], "founder");

  const founderByBenefit = await validateOnlineKeyEdge("live-key-xyz", {
    env, now, fetchImpl: mockFetch({ valid: true, status: "granted", benefit_id: "861db61f-f64c-4f18-8ca5-ac85b104a398" }),
  });
  assert.equal(founderByBenefit.tier, "founder");

  const founderByPrefix = await validateOnlineKeyEdge("PBF-live-456", { env, now, fetchImpl: mockFetch({ valid: true, status: "granted" }) });
  assert.equal(founderByPrefix.tier, "founder");

  const explicit = await validateOnlineKeyEdge("PBF-live-456", { env, now, fetchImpl: mockFetch({ valid: true, status: "active", tier: "agency" }) });
  assert.equal(explicit.tier, "agency");

  const rejected = await validateOnlineKeyEdge("PBF-live-456", { env, now, fetchImpl: mockFetch({ valid: false, status: "revoked" }) });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "rejected");

  const httpBad = await validateOnlineKeyEdge("PBF-live-456", { env, now, fetchImpl: mockFetch({ valid: true, status: "granted" }, 500) });
  assert.equal(httpBad.ok, false);

  const expired = await validateOnlineKeyEdge("PBF-live-456", {
    env, now, fetchImpl: mockFetch({ valid: true, status: "granted", expiresAt: "2020-01-01T00:00:00.000Z" }),
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "expired");

  const orgMismatch = await validateOnlineKeyEdge("PBF-live-456", {
    env, now, fetchImpl: mockFetch({ valid: true, status: "granted", organization_id: "some-other-org" }),
  });
  assert.equal(orgMismatch.ok, false);

  const network = await validateOnlineKeyEdge("PBF-live-456", {
    env, now, fetchImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(network.ok, false);
  assert.equal(network.reason, "network");

  const disabled = await validateOnlineKeyEdge("PBF-live-456", {
    env, now, fetchImpl: mockFetch({ valid: true, status: "granted", expiresAt: "2099-01-01T00:00:00.000Z" }),
  });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.expiresAt, "2099-01-01T00:00:00.000Z");

  const res = await resolveEdgeTier("PBA-online", { env, now, fetchImpl: mockFetch({ valid: true, status: "granted" }) });
  assert.equal(res.tier, "agency");
  assert.equal(res.source, "online");
  assert.equal(res.valid, true);

  const unconfigured = await validateOnlineKeyEdge("PBF-x", { env: { PAGEBENCH_LICENSE_VALIDATE_URL: "" }, now, fetchImpl: mockFetch({ valid: true }) });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.reason, "online-unconfigured");
});

function startMcpFixture() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const p = (req.url || "/").split("?")[0];
      if (p === "/checkout") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(GOOD_CHECKOUT);
      } else if (p === "/bare") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(BAD_CHECKOUT);
      } else if (p === "/challenge") {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", server: "cloudflare" });
        res.end(WAF_HTML);
      } else if (p === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(ROBOTS_ALLOW);
      } else {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
      }
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function runMcp(messages, envExtra = {}) {
  return new Promise((resolve) => {
    const tmpCache = path.join(os.tmpdir(), `pb-mcp-cache-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
    const env = { ...process.env, PAGEBENCH_LICENSE_CACHE: tmpCache, ...envExtra };
    if (!("PAGEBENCH_LICENSE" in envExtra)) delete env.PAGEBENCH_LICENSE;
    if (!("PAGEBENCH_LICENSE_PUBLIC_KEY" in envExtra)) delete env.PAGEBENCH_LICENSE_PUBLIC_KEY;
    const child = spawn(process.execPath, [MCP], { env });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const expectedIds = new Set(messages.filter((m) => m.id != null).map((m) => m.id));
    const seen = new Set();
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.rmSync(tmpCache, { force: true }); } catch {}
      resolve({ status, stdout, stderr });
    };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(null); }, 20000);
    child.stdout.on("data", (d) => {
      stdout += d;
      const lines = stdout.split("\n").slice(0, -1);
      seen.clear();
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg.id != null) seen.add(msg.id);
        } catch {}
      }
      if ([...expectedIds].every((id) => seen.has(id))) child.stdin.end();
    });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => finish(status));
    for (const m of messages) child.stdin.write(JSON.stringify(m) + "\n");
    child.stdin.end();
  });
}

function parseToolJson(msg) {
  const text = (msg && msg.result && msg.result.content && msg.result.content[0] && msg.result.content[0].text) || "";
  return JSON.parse(text.replace(/^```json\s*/, "").replace(/\s*```$/, ""));
}

test("MCP diagnose_intent: tools/list, free diagnosis, paid PB1 unlock, invalid intent error", async () => {
  const { server, port } = await startMcpFixture();
  const base = `http://127.0.0.1:${port}`;
  const { publicKeyPem, privateKeyPem } = generateKeyPair();
  const pb1 = signLicense({ tier: "founder", sub: "mcp-test@example.com", exp: 0, iat: 1700000000 }, privateKeyPem);
  try {
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "diagnose_intent", arguments: { url: `${base}/checkout`, intent: "checkout" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "diagnose_intent", arguments: { url: `${base}/bare`, intent: "bogus" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "diagnose_intent", arguments: { url: `${base}/bare`, intent: "checkout", license_key: pb1 } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "diagnose_intent", arguments: { url: `${base}/challenge`, intent: "checkout" } } },
    ];
    const run = await runMcp(messages, { PAGEBENCH_LICENSE_PUBLIC_KEY: publicKeyPem.replace(/\n/g, "\\n") });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, 6);
    const byId = new Map(lines.map((l) => { const m = JSON.parse(l); return [m.id, m]; }));

    const list = byId.get(2).result.tools;
    assert.equal(list.map((t) => t.name).join(","), "audit_page,compare_pages,list_vendors,diagnose_intent");
    const tool = list.find((t) => t.name === "diagnose_intent");
    assert.deepEqual(tool.inputSchema.properties.intent.enum, ["checkout", "lead_capture", "booking", "pricing", "ai_citation"]);
    assert.deepEqual(tool.inputSchema.required, ["url", "intent"]);

    const free = parseToolJson(byId.get(3));
    assert.equal(free.schema, SCHEMA);
    assert.equal(free.tier, "free");
    assert.equal(free.ready, true);
    assert.deepEqual(free.blockers, []);
    assert.equal("minimalPatch" in free, false);
    assert.equal("receipt" in free, false);
    assert.equal(free.cta.type, "founder_unlock");

    const invalid = byId.get(4).result;
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /intent must be one of/);

    const paid = parseToolJson(byId.get(5));
    assert.equal(paid.tier, "founder");
    assert.equal(paid.ready, false);
    assert.deepEqual(paid.blockers.map((b) => b.code), ["NO_CHECKOUT_ACTION", "NO_OFFER_SCHEMA"]);
    assert.equal(paid.minimalPatch.type, "checkout_form");
    assert.ok(paid.minimalPatch.bytes <= MAX_PATCH_BYTES);
    assert.match(paid.receipt.digest, /^[0-9a-f]{64}$/);
    assert.equal("cta" in paid, false);

    const blocked = parseToolJson(byId.get(6));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.error.code, "WAF_CHALLENGE");
    assert.equal(blocked.error.provider, "Cloudflare");
    assert.equal(blocked.cta.type, "remediation_pack");
    assert.equal(blocked.cta.priceUsd, 149);
    assert.match(blocked.cliHint, /^npx pagebench audit /);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
