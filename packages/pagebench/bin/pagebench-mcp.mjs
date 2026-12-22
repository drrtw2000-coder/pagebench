#!/usr/bin/env node
/**
 * PageBench MCP server (stdio JSON-RPC 2.0, zero dependencies).
 * Exposes PageBench audits to AI coding agents (Claude Code, Cursor, Windsurf, etc.).
 *
 * Add to an MCP client config:
 *   { "mcpServers": { "pagebench": { "command": "node", "args": ["<path>/bin/pagebench-mcp.mjs"] } } }
 */
import readline from "node:readline";
import { auditUrl } from "../lib/run.mjs";
import { renderReportMarkdown } from "../lib/report.mjs";
import { VENDORS } from "../lib/vendors.mjs";
import { fetchEdgePage } from "../lib/edge-fetch.mjs";
import { ScanError } from "../lib/ssrf.mjs";
import { diagnoseIntent, isIntent, INTENTS, PAGEBENCH_CHECKOUT } from "../lib/agent-ready.mjs";
import { resolveLicense } from "../lib/license.mjs";

const VERSION = "0.1.0";
const SERVER_INFO = { name: "pagebench", version: VERSION };
// Pass --pro to raise compare_pages from 4 to 20 URLs (honest flag; the MCP server stays free for normal audits).
const PRO = process.argv.includes("--pro");
const COMPARE_MAX = PRO ? 20 : 4;

const TOOLS = [
  {
    name: "audit_page",
    description: "Audit a public web page for AI-search (GEO) readiness (robots.txt AI-bot blocks, llms.txt, JSON-LD schema gaps, SSR parity), third-party script/vendor bloat (Klaviyo, Meta Pixel, Intercom, etc.) and meta hygiene. Optionally runs a deep Chrome CDP pass for mobile overflow selectors, tap targets, contrast and screenshots. Read-only; returns scores, prioritized findings and copy-ready patches (llms.txt, JSON-LD, robots.txt).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public page URL (http/https)." },
        deep: { type: "boolean", description: "Run local Chrome CDP pass (default false in MCP for speed).", default: false },
        include_patches: { type: "boolean", description: "Include generated llms.txt/JSON-LD/robots patches in the response.", default: true },
      },
      required: ["url"],
    },
  },
  {
    name: "compare_pages",
    description: `Compare 2-${COMPARE_MAX} public pages side by side on GEO, script bloat and meta scores, listing shared/different vendors.`,
    inputSchema: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, minItems: 2, maxItems: COMPARE_MAX, description: `2-${COMPARE_MAX} public URLs.` },
        deep: { type: "boolean", default: false },
      },
      required: ["urls"],
    },
  },
  {
    name: "list_vendors",
    description: "List known third-party vendors in the PageBench signature database, optionally filtered by category (platform, payment, analytics, heatmaps, ads, support, marketing, reviews, loyalty, subscriptions, returns, shipping).",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional category filter, e.g. 'reviews'." },
      },
    },
  },
  {
    name: "diagnose_intent",
    description: "Diagnose whether one page is ready for a specific commercial intent: checkout, lead_capture, booking, pricing or ai_citation. Returns ready, confidence (static_html), unverifiedChecks and at most 3 prioritized blockers. A Founder/Agency license key (license_key argument, PAGEBENCH_LICENSE env or local license cache) also unlocks a minimal <1 KB patch and a sha256 receipt.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public page URL (http/https)." },
        intent: { type: "string", enum: [...INTENTS], description: "Commercial intent to diagnose." },
        license_key: { type: "string", description: "Optional PageBench license key (PB1 offline key or Polar key) to unlock minimalPatch + receipt." },
      },
      required: ["url", "intent"],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function callTool(name, args = {}) {
  if (name === "audit_page") {
    const report = await auditUrl(args.url, { deep: !!args.deep, shots: false, timeoutMs: 20000 });
    const summary = {
      url: report.finalUrl,
      mode: report.mode,
      scores: report.scores,
      title: report.title,
      geoFindings: (report.geo && report.geo.findings) || [],
      scriptFindings: (report.scripts && report.scripts.findings) || [],
      deepFindings: (report.deep && report.deep.findings) || [],
      metaFindings: (report.meta && report.meta.detail && report.meta.detail.findings) || [],
      vendors: ((report.scripts && report.scripts.vendors) || []).map((v) => `${v.vendor} (${v.categoryLabel || v.category})`),
      overlaps: ((report.scripts && report.scripts.overlaps) || []).map((o) => `${o.vendors.join(" + ")}: ${o.idea}`),
    };
    let text = "```json\n" + JSON.stringify(summary, null, 2) + "\n```";
    if (args.include_patches !== false) {
      const md = renderReportMarkdown(report);
      const idx = md.indexOf("## Patches available");
      if (idx >= 0) text += "\n\n" + md.slice(idx).replace("## Patches available", "## Copy-ready patches").trimEnd();
    }
    return { content: [{ type: "text", text }] };
  }
  if (name === "compare_pages") {
    const urls = Array.isArray(args.urls) ? args.urls : [];
    if (urls.length < 2) throw new Error("urls must contain at least 2 URLs");
    const out = [];
    for (const u of urls.slice(0, COMPARE_MAX)) {
      try {
        const r = await auditUrl(u, { deep: !!args.deep, shots: false, timeoutMs: 20000 });
        out.push({ url: r.finalUrl, overall: r.scores.overall, geo: r.scores.geo, scripts: r.scores.scripts, meta: r.scores.meta, vendors: ((r.scripts && r.scripts.vendors) || []).map((v) => v.vendor), topFindings: ([...(r.geo.findings || []), ...(r.scripts.findings || [])].filter((f) => f.severity === "high").slice(0, 3).map((f) => f.msg)) });
      } catch (e) { out.push({ url: u, error: String(e.message || e) }); }
    }
    return { content: [{ type: "text", text: "```json\n" + JSON.stringify(out, null, 2) + "\n```" }] };
  }
  if (name === "list_vendors") {
    const cat = String(args.category || "").toLowerCase();
    const rows = VENDORS.filter((v) => !cat || v.category === cat);
    const byCat = {};
    for (const v of rows) (byCat[v.category] ||= []).push(v.vendor);
    return { content: [{ type: "text", text: "```json\n" + JSON.stringify({ total: rows.length, categories: byCat }, null, 2) + "\n```" }] };
  }
  if (name === "diagnose_intent") {
    const url = String(args.url || "").trim();
    if (!url) throw new Error("url is required");
    const intent = String(args.intent || "").trim();
    if (!isIntent(intent)) throw new Error(`intent must be one of: ${INTENTS.join(", ")}`);
    let tier = "free";
    try {
      if (args.license_key) {
        const lic = await resolveLicense({ flagKey: String(args.license_key), skipOnline: false });
        tier = lic && (lic.tier === "founder" || lic.tier === "agency") ? lic.tier : "free";
      } else {
        const lic = await resolveLicense({});
        tier = lic && (lic.tier === "founder" || lic.tier === "agency") ? lic.tier : "free";
      }
    } catch {
      tier = "free";
    }
    try {
      const page = await fetchEdgePage(url, { allowLocal: true, timeoutMs: 8000, totalMs: 12000 });
      const diagnosis = await diagnoseIntent({
        url: page.finalUrl || page.requestedUrl || url,
        intent,
        html: page.html,
        robotsTxt: page.robotsTxt,
        llmsTxt: page.llmsTxt,
        status: page.status,
        headers: page.headers,
        tier,
      });
      return { content: [{ type: "text", text: "```json\n" + JSON.stringify(diagnosis, null, 2) + "\n```" }] };
    } catch (e) {
      if (e instanceof ScanError && e.blocked) {
        return {
          content: [{
            type: "text",
            text: "```json\n" + JSON.stringify({
              ok: false,
              blocked: true,
              intent,
              error: { code: e.code || "TARGET_BLOCKED", message: e.message, blocked: true, provider: e.provider || "", upstreamStatus: e.upstreamStatus ?? null },
              cta: { type: "remediation_pack", priceUsd: 149, url: PAGEBENCH_CHECKOUT.remediation },
              cliHint: `npx pagebench audit ${url}`,
            }, null, 2) + "\n```",
          }],
        };
      }
      throw e;
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (!method) return;
  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: (params && params.protocolVersion) || "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO } });
    } else if (method === "notifications/initialized") {
      // no response
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      try {
        const result = await callTool(params && params.name, (params && params.arguments) || {});
        send({ jsonrpc: "2.0", id, result });
      } catch (e) {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${String(e.message || e)}` }], isError: true } });
      }
    } else if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (e) {
    if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e) } });
  }
});
