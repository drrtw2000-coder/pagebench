/**
 * PageBench end-to-end runner: fetch raw page -> analyze raw HTML/GEO/vendors ->
 * optional deep CDP pass (overflow selectors, tap targets, contrast, screenshots) -> report object.
 */
import { fetchPage } from "./fetch.mjs";
import { analyzePage } from "./analyzer.mjs";
import { runCdpAudit } from "./cdp.mjs";

function buildDeepFindings(cdp) {
  const findings = [];
  let score = 100;
  if (!cdp || !cdp.ok) return { score: null, findings: [{ severity: "info", msg: "Deep browser pass unavailable." }], cdp: null };
  const m = cdp.mobile || {};
  const of = Number(m.overflowPx) || 0;
  if (of > 2) {
    const selectors = (m.overflowSelectors || []).slice(0, 3).map((o) => `${o.selector} (right=${o.right}px)`).join("; ");
    findings.push({ severity: of > 20 ? "high" : "medium", msg: `Mobile page overflows horizontally by ${of}px (viewport 390px)${selectors ? `. Likely cause: ${selectors}` : ""}.` });
    score -= of > 20 ? 22 : 12;
  }
  const taps = Number(m.tapTargetCount) || 0;
  if (taps > 0) {
    const sample = (m.tapTargets || []).slice(0, 3).map((t) => `${t.selector} (${t.width}x${t.height})`).join("; ");
    findings.push({ severity: taps >= 5 ? "medium" : "low", msg: `${taps} mobile tap target(s) are smaller than 44x44px${sample ? `: ${sample}` : ""}.` });
    score -= Math.min(12, taps * 2);
  }
  const contrast = Number(m.contrastCount) || 0;
  if (contrast > 0) {
    const worst = (m.contrastSamples || []).slice().sort((a, b) => a.ratio - b.ratio)[0];
    findings.push({ severity: contrast >= 5 ? "medium" : "low", msg: `${contrast} text element(s) fail WCAG AA contrast${worst ? `; worst: ${worst.ratio}:1 (needs ${worst.need}:1) on ${worst.selector}` : ""}.` });
    score -= Math.min(12, contrast * 2);
  }
  if (m.foldCtaFound === false) { findings.push({ severity: "medium", msg: "No visible call-to-action in the 390x844 mobile first screen." }); score -= 10; }
  const loadMs = (cdp.timings && cdp.timings.loadMs) || 0;
  if (loadMs > 5000) { findings.push({ severity: "medium", msg: `Page load takes ${(loadMs / 1000).toFixed(1)}s in headless Chrome.` }); score -= 12; }
  else if (loadMs > 3000) { findings.push({ severity: "low", msg: `Page load takes ${(loadMs / 1000).toFixed(1)}s in headless Chrome.` }); score -= 6; }
  const transferKB = (cdp.network && cdp.network.transferKB) || 0;
  if (transferKB > 4096) { findings.push({ severity: "medium", msg: `Heavy first load: ${(transferKB / 1024).toFixed(1)} MB transferred across ${cdp.network.requests} requests.` }); score -= 10; }
  else if (transferKB > 2048) { findings.push({ severity: "low", msg: `Page weight ${(transferKB / 1024).toFixed(1)} MB across ${cdp.network.requests} requests.` }); score -= 5; }
  if ((cdp.consoleErrors || []).length) { findings.push({ severity: "low", msg: `${cdp.consoleErrors.length} JavaScript console error(s) on load: ${cdp.consoleErrors[0].slice(0, 120)}` }); score -= 4; }
  if ((cdp.images && cdp.images.broken > 0)) { findings.push({ severity: "medium", msg: `${cdp.images.broken} broken image(s) detected by the browser.` }); score -= 8; }
  if (!findings.length) findings.push({ severity: "info", msg: "Deep browser pass found no layout, tap-target, contrast or weight leaks." });
  return { score: Math.max(0, Math.min(100, score)), findings };
}

/**
 * Audit one URL. Options: { deep = true, shots = true, outDir = null, timeoutMs = 20000 }.
 */
export async function auditUrl(url, options = {}) {
  const fetched = await fetchPage(url, { timeoutMs: options.timeoutMs || 20000, siteAssets: options.siteAssets || null });
  let cdp = null;
  if (options.deep !== false) {
    cdp = await runCdpAudit(fetched.finalUrl || fetched.url, { outDir: options.outDir || null, shots: options.shots !== false });
  }
  const network = cdp && cdp.ok ? { requests: (cdp.network && cdp.network.urls) || [] } : null;
  const renderedText = cdp && cdp.ok ? cdp.renderedText : null;
  const report = analyzePage({
    url: fetched.finalUrl || fetched.url,
    html: fetched.html,
    headers: fetched.headers,
    robotsTxt: fetched.robotsTxt,
    llmsTxt: fetched.llmsTxt,
    network,
    renderedText,
    fetchedAt: fetched.fetchedAt,
    status: fetched.status,
    latencyMs: fetched.latencyMs,
  });
  report.requestedUrl = fetched.url;
  report.httpStatus = cdp && cdp.ok && cdp.httpStatus ? cdp.httpStatus : fetched.status;
  report.finalUrl = (cdp && cdp.ok && cdp.finalUrl) || fetched.finalUrl || fetched.url;
  report.mode = renderedText != null ? "deep-cdp" : "raw-html";
  if (cdp) {
    const deep = buildDeepFindings(cdp);
    const { renderedText: _rt, ...safeCdp } = cdp;
    report.deep = { ...deep, cdp: safeCdp };
    if (renderedText != null && report.scores) {
      // Overall score blends raw analysis with deep browser findings when available.
      const deepScore = deep.score == null ? null : deep.score;
      if (deepScore != null) report.scores.overall = Math.round(report.scores.overall * 0.65 + deepScore * 0.35);
      report.scores.deep = deepScore;
      report.scores.cdp = deepScore;
    }
  }
  return report;
}
