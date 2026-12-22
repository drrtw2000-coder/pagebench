import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { analyzePage } from "../lib/analyzer.mjs";
import {
  INDEX_RULESET, createIndexRuleset, rulesetHash, scoreFromDimensions, gradeForScore,
  snapshotFromReport, verifySnapshot, rankScored, buildCertificatePayload, signIndexCertificate,
  verifyIndexCertificate, computeEpochHash, contentId, computeEngineHash,
} from "../lib/index.mjs";
import {
  generateIssuerKeyPair, createCertificate, verifyCertificate, renderBadgeSvg, certificateToJson,
  canonicalJson, sha256Hex, badgeColor,
} from "../lib/certificate.mjs";

const GOOD_HTML = `<!doctype html><html lang="en"><head>
<title>Northwind Tools - Workshop Pliers and Cutters</title>
<meta name="description" content="Northwind Tools makes hardened pliers, cutters and kits for electronics workshops with a lifetime warranty and fast shipping.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:title" content="Northwind Tools"><meta property="og:image" content="https://northwind.example/og.png">
<link rel="canonical" href="https://northwind.example/">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Workshop Pliers","offers":{"@type":"Offer","price":"29.00","priceCurrency":"USD"}}</script>
</head><body><h1>Workshop Pliers</h1>
<p>Hardened pliers built for electronics benches, with a lifetime warranty on every pair and fast worldwide shipping from our own warehouse.</p>
<details><summary>How fast is shipping?</summary><p>Two days.</p></details>
<details><summary>What is the warranty?</summary><p>Lifetime.</p></details>
<img src="/a.png" width="640" height="480" alt="Workshop pliers on a bench"></body></html>`;

const POOR_HTML = `<!doctype html><html><head><title>Hi</title>
<script src="https://cdn.example.com/blocking.js"></script>
<script src="https://static.klaviyo.com/onsite/js/klaviyo.js"></script>
<script src="https://cdn.judge.me/widget.js"></script>
<script src="https://staticw2.yotpo.com/widget.js"></script>
</head><body><div id="root"></div><p>Loading</p></body></html>`;

const GOOD_REPORT = analyzePage({
  url: "https://northwind.example/", html: GOOD_HTML,
  robotsTxt: "User-agent: *\nAllow: /\nSitemap: https://northwind.example/sitemap.xml\n",
  llmsTxt: "# Northwind Tools\n\n> Hardened pliers and cutters for electronics workshops.\n\n## Pages\n- [Pricing](https://northwind.example/pricing)\n",
  fetchedAt: "2026-12-21T06:00:00.000Z", status: 200,
});
const POOR_REPORT = analyzePage({ url: "https://poor.example/", html: POOR_HTML, fetchedAt: "2026-12-21T06:00:00.000Z", status: 200 });
const SEED = { slug: "northwind-example", domain: "northwind.example", url: "https://northwind.example/" };

test("ruleset pins weights summing to 1, grade bands and an engine source hash", () => {
  const w = INDEX_RULESET.weights;
  assert.equal(Math.round((w.geo + w.scripts + w.meta) * 100) / 100, 1);
  assert.deepEqual(w, { geo: 0.42, scripts: 0.33, meta: 0.25 });
  assert.match(INDEX_RULESET.engine.engineHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(computeEngineHash(), /^sha256:[0-9a-f]{64}$/);
  assert.match(rulesetHash(INDEX_RULESET), /^sha256:[0-9a-f]{64}$/);
  assert.equal(rulesetHash(INDEX_RULESET), rulesetHash(createIndexRuleset()));
  const changed = createIndexRuleset({ weights: { geo: 0.5, scripts: 0.3, meta: 0.2 } });
  assert.notEqual(rulesetHash(changed), rulesetHash(INDEX_RULESET));
});

test("index score equals analyzer overall score for good and poor fixtures", () => {
  for (const report of [GOOD_REPORT, POOR_REPORT]) {
    const dims = { geo: report.scores.geo, scripts: report.scores.scripts, meta: report.scores.meta };
    assert.equal(scoreFromDimensions(dims), report.scores.overall);
    assert.equal(gradeForScore(scoreFromDimensions(dims)), report.scores.grade || gradeForScore(report.scores.overall));
  }
  assert.ok(scoreFromDimensions({ geo: GOOD_REPORT.scores.geo, scripts: GOOD_REPORT.scores.scripts, meta: GOOD_REPORT.scores.meta }) > scoreFromDimensions({ geo: POOR_REPORT.scores.geo, scripts: POOR_REPORT.scores.scripts, meta: POOR_REPORT.scores.meta }));
  assert.throws(() => scoreFromDimensions({ geo: 101, scripts: 0, meta: 0 }), /dimension geo/);
  assert.equal(gradeForScore(85), "A");
  assert.equal(gradeForScore(70), "B");
  assert.equal(gradeForScore(55), "C");
  assert.equal(gradeForScore(40), "D");
  assert.equal(gradeForScore(39), "F");
  // x.5 rounding upward and lower grade edges either side of each band boundary.
  assert.equal(scoreFromDimensions({ geo: 100, scripts: 50, meta: 0 }), 59);
  for (const [score, grade] of [[84, "B"], [69, "C"], [54, "D"], [39, "F"]]) assert.equal(gradeForScore(score), grade);
});

test("snapshot is deterministic, content-addressed and verifies offline", () => {
  const a = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  const b = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  assert.equal(a.cid, b.cid);
  assert.equal(a.cid, contentId(a.snapshot));
  assert.equal(a.snapshot.html.sha256, `sha256:${sha256Hex(Buffer.from(GOOD_HTML, "utf8"))}`);
  assert.equal(a.snapshot.score, GOOD_REPORT.scores.overall);
  assert.equal(a.snapshot.ruleset.hash, rulesetHash(INDEX_RULESET));
  const v = verifySnapshot(a.snapshot, { expectedCid: a.cid });
  assert.equal(v.ok, true, v.reasons.join("; "));
  assert.equal(v.score, a.snapshot.score);
  assert.ok(a.snapshot.evidence.geo.jsonld.types.includes("Product"));
  assert.ok(a.snapshot.evidence.geo.llms.present);
  assert.equal(a.snapshot.evidence.meta.h1Count, 1);
});

test("snapshot tampering is detected: score, dimensions, html hash, ruleset and cid", () => {
  const { snapshot, cid } = snapshotFromReport({ report: POOR_REPORT, html: POOR_HTML, seed: { slug: "poor-example", domain: "poor.example", url: "https://poor.example/" } });
  const scoreTampered = structuredClone(snapshot); scoreTampered.score = 99;
  const r1 = verifySnapshot(scoreTampered, { expectedCid: cid });
  assert.equal(r1.ok, false);
  assert.ok(r1.reasons.some((r) => /content id/.test(r)) && r1.reasons.some((r) => /recomputed score/.test(r)));
  const dimTampered = structuredClone(snapshot); dimTampered.dimensions.geo = 100;
  assert.equal(verifySnapshot(dimTampered).ok, false);
  const htmlTampered = structuredClone(snapshot); htmlTampered.html.sha256 = "sha256:" + "0".repeat(64);
  assert.equal(verifySnapshot(htmlTampered, { expectedCid: cid }).ok, false);
  assert.equal(verifySnapshot(structuredClone(snapshot), { expectedCid: cid }).ok, true);
  const rulesetTampered = createIndexRuleset({ version: "9.9.9" });
  assert.equal(verifySnapshot(snapshot, { ruleset: rulesetTampered }).ok, false);
});

test("ranking is deterministic with slug tie-break", () => {
  const ranked = rankScored([
    { slug: "zeta", score: 70 }, { slug: "alpha", score: 90 }, { slug: "beta", score: 70 }, { slug: "gamma", score: 55 },
  ]);
  assert.deepEqual(ranked.map((r) => [r.slug, r.rank]), [["alpha", 1], ["beta", 2], ["zeta", 3], ["gamma", 4]]);
  assert.ok(ranked.every((r) => r.rankedCount === 4));
  assert.deepEqual(rankScored([]), []);
});

test("certificate signs and verifies with Ed25519 and exposes key id", () => {
  const keys = generateIssuerKeyPair();
  const { snapshot, cid } = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  const payload = buildCertificatePayload({
    epoch: 0, subject: SEED, score: snapshot.score, grade: snapshot.grade, rank: 1, rankedCount: 50,
    snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z",
  });
  const cert = signIndexCertificate(payload, keys.privateKeyPem);
  assert.equal(cert.schema, "pagebench-index/certificate/v1");
  assert.equal(cert.signature.alg, "Ed25519");
  assert.equal(cert.signature.keyId, keys.keyId);
  const v = verifyCertificate(cert, keys.publicKeyPem, { now: new Date("2026-12-22T00:00:00.000Z"), requireUnexpired: true });
  assert.equal(v.ok, true, v.reasons.join("; "));
  assert.equal(v.expired, false);
  assert.equal(v.payload.expiresAt, "2027-01-20T06:00:00.000Z");
  assert.equal(verifyCertificate(cert, keys.publicKeyPem, { now: new Date("2027-02-01T00:00:00.000Z"), requireUnexpired: true }).ok, false);
  const historical = verifyCertificate(cert, keys.publicKeyPem, { now: new Date("2027-02-01T00:00:00.000Z"), requireUnexpired: false });
  assert.equal(historical.ok, true);
  assert.equal(historical.expired, true);
});

test("certificate tampering, wrong key and excessive TTL are rejected", () => {
  const keys = generateIssuerKeyPair();
  const other = generateIssuerKeyPair();
  const { snapshot, cid } = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  const payload = buildCertificatePayload({ epoch: 0, subject: SEED, score: snapshot.score, grade: snapshot.grade, rank: 1, rankedCount: 50, snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z" });
  const cert = createCertificate({ payload, privateKeyPem: keys.privateKeyPem });
  const tampered = structuredClone(cert); tampered.payload.score = 100;
  assert.equal(verifyCertificate(tampered, keys.publicKeyPem).ok, false);
  assert.ok(verifyCertificate(tampered, keys.publicKeyPem).reasons.includes("signature verification failed"));
  assert.ok(verifyCertificate(cert, other.publicKeyPem).reasons.some((r) => /keyId|signature/.test(r)));
  const longPayload = buildCertificatePayload({ epoch: 0, subject: SEED, score: snapshot.score, grade: snapshot.grade, rank: 1, rankedCount: 50, snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z", ttlDays: 120 });
  const longCert = createCertificate({ payload: longPayload, privateKeyPem: keys.privateKeyPem });
  assert.ok(verifyCertificate(longCert, keys.publicKeyPem).reasons.some((r) => /TTL/.test(r)));
});

test("index certificate binds signature, snapshot cid, ruleset hash and recomputed score", () => {
  const keys = generateIssuerKeyPair();
  const { snapshot, cid } = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  const payload = buildCertificatePayload({ epoch: 0, subject: SEED, score: snapshot.score, grade: snapshot.grade, rank: 7, rankedCount: 50, snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z" });
  const certificate = signIndexCertificate(payload, keys.privateKeyPem);
  const ok = verifyIndexCertificate({ certificate, snapshot, publicKeyPem: keys.publicKeyPem, now: new Date("2026-12-22T00:00:00.000Z"), requireUnexpired: true });
  assert.equal(ok.ok, true, ok.reasons.join("; "));
  assert.equal(ok.cid, cid);
  const fakeSnapshot = structuredClone(snapshot); fakeSnapshot.dimensions.geo = Math.max(0, fakeSnapshot.dimensions.geo - 30);
  const bad = verifyIndexCertificate({ certificate, snapshot: fakeSnapshot, publicKeyPem: keys.publicKeyPem, now: new Date("2026-12-22T00:00:00.000Z") });
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.some((r) => /content id|score/.test(r)));
  const swapped = { ...snapshot, html: { ...snapshot.html, sha256: "sha256:" + "1".repeat(64) } };
  assert.equal(verifyIndexCertificate({ certificate, snapshot: swapped, publicKeyPem: keys.publicKeyPem }).ok, false);
});

test("epoch hash chain changes when the previous epoch hash or results hash changes", () => {
  const base = { epoch: 1, prevEpochHash: "sha256:" + "a".repeat(64), seedsHash: "sha256:" + "b".repeat(64), rulesetHash: rulesetHash(INDEX_RULESET), resultsHash: "sha256:" + "c".repeat(64), generatedAt: "2026-12-28T06:00:00.000Z" };
  const h1 = computeEpochHash(base);
  assert.match(h1.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(computeEpochHash({ ...base }).hash, h1.hash);
  assert.notEqual(computeEpochHash({ ...base, prevEpochHash: null }).hash, h1.hash);
  assert.notEqual(computeEpochHash({ ...base, resultsHash: "sha256:" + "d".repeat(64) }).hash, h1.hash);
});

test("badge SVG is self-contained, prints epoch/expiry and escapes subject text", () => {
  const svg = renderBadgeSvg({ site: "Northwind <Tools> & Co", score: 87, grade: "A", epoch: 0, expires: "2027-01-20T06:00:00.000Z", verifyUrl: "https://pagebench.example/index/northwind-example.html" });
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.includes(">87<") && svg.includes("grade A") && svg.includes("epoch 0") && svg.includes("expires 2027-01-20"));
  assert.ok(svg.includes("Northwind &lt;Tools&gt; &amp; Co"));
  assert.ok(svg.includes('href="https://pagebench.example/index/northwind-example.html"'));
  assert.ok(!/https?:\/\//.test(renderBadgeSvg({ site: "Plain", score: 50, grade: "D", epoch: 0, expires: "2027-01-20" }).replace("http://www.w3.org/2000/svg", "")));
  assert.equal(badgeColor("A"), "#16a34a");
  assert.equal(badgeColor("?"), "#475569");
  // Injection + unsafe URL scheme: all fields escaped, non-http(s)/relative verifyUrl dropped.
  const nasty = renderBadgeSvg({
    label: `' onload='alert(1)`, site: `"><script>alert(1)</script>`, score: 99,
    grade: `"><img src=x onerror=alert(1)>`, epoch: `"><b>`, expires: `"><i>`,
    verifyUrl: `https://x.test/"><script>alert(1)</script>`,
  });
  assert.ok(!nasty.includes("<script") && !nasty.includes("<img") && !nasty.includes("<b>") && !nasty.includes("<i>"));
  assert.ok(nasty.includes("&apos; onload=&apos;alert(1)") && nasty.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  for (const bad of ["javascript:alert(1)", "data:text/html,<script>", " JaVaScRiPt:alert(1)", "/ok\nalert(1)"]) {
    assert.equal(renderBadgeSvg({ verifyUrl: bad }).includes("javascript:"), false);
    assert.equal(renderBadgeSvg({ verifyUrl: bad }).includes("<a href"), false, `unsafe verifyUrl accepted: ${bad}`);
  }
  assert.ok(renderBadgeSvg({ verifyUrl: "/index/x.html" }).includes('href="/index/x.html"'));
});

test("canonical JSON is order-independent and certificate JSON is stable", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), canonicalJson({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }));
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(canonicalJson({ z: -0, a: 1.0, u: "é😀", arr: [[{ b: 2, a: 1 }], [3]] }), '{"a":1,"arr":[[{"a":1,"b":2}],[3]],"u":"é😀","z":0}');
  assert.equal(canonicalJson(JSON.parse('{"a":1,"a":2}')), '{"a":2}');
  const keys = generateIssuerKeyPair();
  const { snapshot, cid } = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  const payload = buildCertificatePayload({ epoch: 0, subject: SEED, score: snapshot.score, grade: snapshot.grade, rank: 1, rankedCount: 1, snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z" });
  const cert = createCertificate({ payload, privateKeyPem: keys.privateKeyPem });
  const json = certificateToJson(cert);
  assert.ok(json.endsWith("\n"));
  assert.deepEqual(JSON.parse(json), cert);
  const reparsed = createCertificate({ payload: JSON.parse(JSON.stringify(payload)), privateKeyPem: keys.privateKeyPem });
  assert.equal(reparsed.signature.value, cert.signature.value);
});

const FIXED_NOW = new Date("2026-12-22T00:00:00.000Z");
function signedFixture() {
  const keys = generateIssuerKeyPair();
  const { snapshot, cid } = snapshotFromReport({ report: GOOD_REPORT, html: GOOD_HTML, seed: SEED });
  const payload = buildCertificatePayload({
    epoch: 0, subject: SEED, score: snapshot.score, grade: snapshot.grade, rank: 1, rankedCount: 1,
    snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z",
  });
  const certificate = signIndexCertificate(payload, keys.privateKeyPem);
  return { keys, snapshot, cid, payload, certificate };
}

test("canonical JSON keeps a literal __proto__ key as own data, so signatures cannot be extended", () => {
  const clean = JSON.parse('{"a":1}');
  const withProto = JSON.parse('{"a":1,"__proto__":{"admin":true}}');
  assert.equal(canonicalJson(clean), '{"a":1}');
  assert.notEqual(canonicalJson(clean), canonicalJson(withProto));
  assert.ok(canonicalJson(withProto).includes("__proto__"));
  const { keys, certificate } = signedFixture();
  const injected = JSON.parse(JSON.stringify(certificate));
  Object.defineProperty(injected.payload, "__proto__", { value: { admin: true }, enumerable: true, writable: true, configurable: true });
  assert.equal(verifyCertificate(injected, keys.publicKeyPem, { now: FIXED_NOW }).ok, false);
});

test("certificate verification requires keyId, canonical signature, Ed25519 key, valid time and unexpired TTL", () => {
  const { keys, certificate } = signedFixture();
  const missingKeyId = structuredClone(certificate);
  delete missingKeyId.signature.keyId;
  const noKeyId = verifyCertificate(missingKeyId, keys.publicKeyPem, { now: FIXED_NOW });
  assert.equal(noKeyId.ok, false);
  assert.ok(noKeyId.reasons.some((r) => /keyId/.test(r)));
  const malformed = structuredClone(certificate);
  malformed.signature.value = "!!!not-base64url!!!";
  assert.equal(verifyCertificate(malformed, keys.publicKeyPem, { now: FIXED_NOW }).ok, false);
  const padded = structuredClone(certificate);
  padded.signature.value = certificate.signature.value.slice(0, -1) + "=";
  assert.equal(verifyCertificate(padded, keys.publicKeyPem, { now: FIXED_NOW }).ok, false);
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPem = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
  const rsaResult = verifyCertificate(certificate, rsaPem, { now: FIXED_NOW });
  assert.equal(rsaResult.ok, false);
  assert.ok(rsaResult.reasons.some((r) => /Ed25519/.test(r)));
  assert.equal(verifyCertificate(certificate, keys.publicKeyPem, { now: "2026-12-22T00:00:00.000Z" }).ok, true);
  const badNow = verifyCertificate(certificate, keys.publicKeyPem, { now: "not-a-date" });
  assert.equal(badNow.ok, false);
  assert.ok(badNow.reasons.some((r) => /valid timestamp/.test(r)));
  const beforeIssue = verifyCertificate(certificate, keys.publicKeyPem, { now: new Date("2026-12-20T00:00:00.000Z"), requireUnexpired: false });
  assert.equal(beforeIssue.ok, false);
  assert.ok(beforeIssue.reasons.some((r) => /future/.test(r)));
  assert.equal(verifyCertificate(certificate, keys.publicKeyPem, { now: new Date("2027-02-01T00:00:00.000Z") }).ok, false);
  assert.equal(verifyCertificate(certificate, keys.publicKeyPem, { now: new Date("2027-02-01T00:00:00.000Z"), requireUnexpired: false }).ok, true);
});

test("createCertificate rejects a non-Ed25519 private key", () => {
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  assert.throws(() => createCertificate({ payload: { a: 1 }, privateKeyPem }), /Ed25519/);
});

test("index certificate binds subject url and ruleset id/version", () => {
  const { keys, snapshot, cid, payload, certificate } = signedFixture();
  assert.equal(verifyIndexCertificate({ certificate, snapshot, publicKeyPem: keys.publicKeyPem, now: FIXED_NOW }).ok, true);
  const urlPayload = buildCertificatePayload({
    epoch: 0, subject: { ...SEED, url: "https://evil.example/" }, score: snapshot.score, grade: snapshot.grade,
    rank: 1, rankedCount: 1, snapshotCid: cid, htmlSha256: snapshot.html.sha256, issuedAt: "2026-12-21T06:00:00.000Z",
  });
  const urlCert = signIndexCertificate(urlPayload, keys.privateKeyPem);
  const urlRes = verifyIndexCertificate({ certificate: urlCert, snapshot, publicKeyPem: keys.publicKeyPem, now: FIXED_NOW });
  assert.equal(urlRes.ok, false);
  assert.ok(urlRes.reasons.some((r) => /subject\.url/.test(r)));
  const versionCert = signIndexCertificate({ ...payload, ruleset: { ...payload.ruleset, version: "9.9.9" } }, keys.privateKeyPem);
  const versionRes = verifyIndexCertificate({ certificate: versionCert, snapshot, publicKeyPem: keys.publicKeyPem, now: FIXED_NOW });
  assert.equal(versionRes.ok, false);
  assert.ok(versionRes.reasons.some((r) => /id\/version/.test(r)));
});
