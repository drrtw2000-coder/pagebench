/**
 * Hosted/edge scan pipeline: safe fetch -> raw analysis -> report object + interactive HTML/Markdown.
 * Shared by the Cloudflare Worker, the local dev server and tests.
 */
import { fetchEdgePage } from "./edge-fetch.mjs";
import { ScanError } from "./ssrf.mjs";
import { analyzePage } from "./analyzer.mjs";
import { renderReportHtml, renderReportMarkdown, grade } from "./report.mjs";

/**
 * Scan a public URL in raw-HTML edge mode (no Chrome).
 * Returns { report, reportHtml, reportMarkdown }.
 */
export async function scanUrlEdge(inputUrl, options = {}) {
  const fetched = await fetchEdgePage(inputUrl, options);
  const report = analyzePage({
    url: fetched.finalUrl,
    html: fetched.html,
    headers: fetched.headers,
    robotsTxt: fetched.robotsTxt,
    llmsTxt: fetched.llmsTxt,
    fetchedAt: fetched.fetchedAt,
    status: fetched.status,
    latencyMs: fetched.latencyMs,
  });
  report.requestedUrl = fetched.requestedUrl;
  report.httpStatus = fetched.status;
  report.finalUrl = fetched.finalUrl;
  report.mode = "raw-html-edge";
  report.engine = "pagebench-edge";
  report.edge = true;
  report.scores.grade = grade(report.scores.overall);
  report.limits = {
    deepBrowserPass: false,
    note: "Edge scan inspects raw HTML, robots.txt and llms.txt. Run `npx pagebench <url>` locally for the Chrome CDP pass (mobile overflow, tap targets, contrast, transfer weight, screenshots).",
  };
  const reportHtml = renderReportHtml(report, { brand: "PageBench" });
  const reportMarkdown = renderReportMarkdown(report);
  return { report, reportHtml, reportMarkdown };
}

export { ScanError };
