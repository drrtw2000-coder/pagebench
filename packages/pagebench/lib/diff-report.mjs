/**
 * PageBench diff report renderers: a self-contained, white-label "Before / after proof"
 * HTML deliverable and a Markdown summary. No external assets; print-friendly.
 */
import { batchBrand } from "./batch-report.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const escMd = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
const sevClass = (s) => ({ high: "sev-high", medium: "sev-med", low: "sev-low", info: "sev-info" }[s] || "sev-info");
const polClass = (s) => ({ allowed: "pol-ok", partial: "pol-part", blocked: "pol-bad", missing: "pol-none", unspecified: "pol-none" }[s] || "pol-none");
const llmsPillClass = (label) => (label === "valid" ? "pol-ok" : label === "missing" ? "pol-none" : "pol-part");

function shortPath(url) {
  try { const u = new URL(url); return (u.pathname === "/" ? "/" : u.pathname.replace(/\/+$/, "")) + (u.search || ""); }
  catch { return String(url || ""); }
}

function shortUrl(url) {
  try { const u = new URL(url); return u.hostname.replace(/^www\./, "") + (u.pathname === "/" ? "" : shortPath(url)); }
  catch { return String(url || "site"); }
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "site"; }
}

const dateOf = (iso) => (iso ? String(iso).slice(0, 10) : "-");
const fmtSigned = (n) => (n == null || !Number.isFinite(n) ? "-" : n > 0 ? `+${n}` : `${n}`);
const fmtKB = (n) => (n == null || !Number.isFinite(n) ? "-" : Number(n).toFixed(1));

function deltaClass(v, goodWhenNegative = false) {
  if (v == null || !Number.isFinite(v) || v === 0) return "flat";
  const good = goodWhenNegative ? v < 0 : v > 0;
  return good ? "up" : "down";
}

function modeLabel(mode) {
  if (mode === "deep-cdp") return "Raw HTML + deep browser pass";
  if (mode === "raw-html" || mode === "raw") return "Raw HTML pass (no browser)";
  return String(mode || "unknown");
}

function headline(diff) {
  const d = diff.deltas;
  const s = diff.findings.summary;
  const b = diff.before;
  const a = diff.after;
  const parts = [];
  if (d.overall > 0) parts.push(`Overall score improved ${d.overall} point${d.overall === 1 ? "" : "s"}, from ${b.scores.overall} (${b.grade}) to ${a.scores.overall} (${a.grade}).`);
  else if (d.overall < 0) parts.push(`Overall score dropped ${-d.overall} point${d.overall === -1 ? "" : "s"}, from ${b.scores.overall} (${b.grade}) to ${a.scores.overall} (${a.grade}).`);
  else parts.push(`Overall score held at ${a.scores.overall} (${a.grade}).`);
  parts.push(`${s.resolved} finding${s.resolved === 1 ? "" : "s"} resolved, ${s.added} new, ${s.persisting} still open${s.escalated ? ` (${s.escalated} escalated)` : ""}.`);
  if (diff.vendors.removed.length || diff.vendors.added.length) {
    const bits = [];
    if (diff.vendors.removed.length) bits.push(`removed ${diff.vendors.removed.join(", ")}`);
    if (diff.vendors.added.length) bits.push(`added ${diff.vendors.added.join(", ")}`);
    parts.push(`Third-party vendors: ${bits.join("; ")}.`);
  }
  if (diff.geoChanges.llmsChange.split(" -> ")[0] !== diff.geoChanges.llmsChange.split(" -> ")[1]) {
    parts.push(`llms.txt went from ${diff.geoChanges.llmsChange.replace(" -> ", " to ")}.`);
  }
  return parts.join(" ");
}

function changeRows(diff) {
  const g = diff.geoChanges;
  const m = diff.metaChanges;
  const rows = [];
  const add = (signal, before, after, change, changeCls = "flat", beforeVal = null, afterVal = null) => {
    rows.push({ signal, before, after, change, changeCls, beforeHtml: esc(before), afterHtml: esc(after), changeHtml: null, beforeVal: beforeVal ?? before, afterVal: afterVal ?? after });
  };
  const addHtml = (signal, beforeHtml, afterHtml, changeHtml, beforeVal, afterVal, changeVal) => {
    rows.push({ signal, before: beforeVal, after: afterVal, change: changeVal, changeCls: "flat", beforeHtml, afterHtml, changeHtml, beforeVal, afterVal });
  };
  const muted = (t) => `<span class="muted">${esc(t)}</span>`;
  const badge = (cls, t) => `<span class="badge ${cls}">${esc(t)}</span>`;

  if (g.robotsChanged.length) {
    for (const r of g.robotsChanged) {
      const better = r.before === "blocked" && r.after !== "blocked";
      const worse = r.before !== "blocked" && r.after === "blocked";
      addHtml(
        `AI crawler: ${r.name}${r.operator ? ` (${r.operator})` : ""}`,
        `<span class="pill ${polClass(r.before)}">${esc(r.before)}</span>`,
        `<span class="pill ${polClass(r.after)}">${esc(r.after)}</span>`,
        badge(better ? "sev-ok" : worse ? "sev-high" : "sev-info", better ? "now allowed" : worse ? "now blocked" : "changed"),
        r.before, r.after, better ? "now allowed" : worse ? "now blocked" : "changed",
      );
    }
  } else {
    addHtml("AI crawler access", muted("same policy"), muted("same policy"), muted("unchanged"), "same policy", "same policy", "unchanged");
  }

  const llmsParts = g.llmsChange.split(" -> ");
  const llmsChanged = llmsParts[0] !== llmsParts[1];
  const llmsGood = llmsChanged && llmsParts[1] === "valid";
  const llmsBad = llmsChanged && llmsParts[0] === "valid";
  addHtml(
    "llms.txt",
    `<span class="pill ${llmsPillClass(llmsParts[0])}">${esc(llmsParts[0])}</span>`,
    `<span class="pill ${llmsPillClass(llmsParts[1])}">${esc(llmsParts[1])}</span>`,
    llmsChanged ? badge(llmsGood ? "sev-ok" : llmsBad ? "sev-high" : "sev-info", llmsGood ? "improved" : llmsBad ? "regressed" : "changed") : muted("unchanged"),
    llmsParts[0], llmsParts[1], llmsGood ? "improved" : llmsBad ? "regressed" : llmsChanged ? "changed" : "unchanged",
  );

  const typesB = g.jsonLdTypesBefore.length ? g.jsonLdTypesBefore.join(", ") : "none";
  const typesA = g.jsonLdTypesAfter.length ? g.jsonLdTypesAfter.join(", ") : "none";
  const typeBits = [];
  if (g.jsonLdAdded.length) typeBits.push(`+${g.jsonLdAdded.join(", +")}`);
  if (g.jsonLdRemoved.length) typeBits.push(`-${g.jsonLdRemoved.join(", -")}`);
  add("JSON-LD types", typesB, typesA, typeBits.length ? typeBits.join(" · ") : "unchanged", typeBits.length ? "flat" : "flat");

  const validLabel = (v) => (v ? "valid" : "invalid");
  const validChanged = g.jsonLdValidBefore !== g.jsonLdValidAfter;
  const validBetter = validChanged && g.jsonLdValidAfter;
  const validWorse = validChanged && g.jsonLdValidBefore;
  addHtml(
    "JSON-LD validity",
    `<span class="pill ${g.jsonLdValidBefore ? "pol-ok" : "pol-bad"}">${validLabel(g.jsonLdValidBefore)}</span>`,
    `<span class="pill ${g.jsonLdValidAfter ? "pol-ok" : "pol-bad"}">${validLabel(g.jsonLdValidAfter)}</span>`,
    validChanged ? badge(validBetter ? "sev-ok" : validWorse ? "sev-high" : "sev-info", validBetter ? "now valid" : validWorse ? "now invalid" : "changed") : muted("unchanged"),
    validLabel(g.jsonLdValidBefore), validLabel(g.jsonLdValidAfter), validBetter ? "now valid" : validWorse ? "now invalid" : validChanged ? "changed" : "unchanged",
  );

  const ssrCls = deltaClass(g.ssrWordsDelta);
  addHtml(
    "Words in server HTML (SSR)",
    `${g.ssrWordsBefore}`, `${g.ssrWordsAfter}`,
    `<span class="delta ${ssrCls}">${esc(fmtSigned(g.ssrWordsDelta))}</span>`,
    String(g.ssrWordsBefore), String(g.ssrWordsAfter), fmtSigned(g.ssrWordsDelta),
  );

  const titleBefore = m.titleBefore || "missing";
  const titleAfter = m.titleAfter || "missing";
  const snip = (t) => (t ? `<span class="snippet">${esc(t)}</span>` : muted("missing"));
  addHtml(
    "Title",
    m.titleBefore ? snip(m.titleBefore) : muted("missing"),
    m.titleAfter ? snip(m.titleAfter) : muted("missing"),
    m.titleChanged ? badge("sev-info", "changed") : muted("unchanged"),
    titleBefore, titleAfter, m.titleChanged ? "changed" : "unchanged",
  );

  addHtml(
    "Canonical URL",
    m.canonicalBefore ? `<span class="snippet">${esc(m.canonicalBefore)}</span>` : muted("missing"),
    m.canonicalAfter ? `<span class="snippet">${esc(m.canonicalAfter)}</span>` : muted("missing"),
    m.canonicalChanged ? badge("sev-info", "changed") : muted("unchanged"),
    m.canonicalBefore || "missing", m.canonicalAfter || "missing", m.canonicalChanged ? "changed" : "unchanged",
  );

  addHtml(
    "H1 count",
    `${m.h1Before}`, `${m.h1After}`,
    `<span class="delta ${deltaClass(m.h1Delta)}">${esc(fmtSigned(m.h1Delta))}</span>`,
    String(m.h1Before), String(m.h1After), fmtSigned(m.h1Delta),
  );

  addHtml(
    "Images missing width/height",
    `${m.missingDimsBefore}`, `${m.missingDimsAfter}`,
    `<span class="delta ${deltaClass(m.missingDimsDelta, true)}">${esc(fmtSigned(m.missingDimsDelta))}</span>`,
    String(m.missingDimsBefore), String(m.missingDimsAfter), fmtSigned(m.missingDimsDelta),
  );

  addHtml(
    "Images missing alt text",
    `${m.missingAltBefore}`, `${m.missingAltAfter}`,
    `<span class="delta ${deltaClass(m.missingAltDelta, true)}">${esc(fmtSigned(m.missingAltDelta))}</span>`,
    String(m.missingAltBefore), String(m.missingAltAfter), fmtSigned(m.missingAltDelta),
  );

  addHtml(
    "Words in HTML",
    `${m.wordBefore}`, `${m.wordAfter}`,
    `<span class="delta ${deltaClass(m.wordDelta)}">${esc(fmtSigned(m.wordDelta))}</span>`,
    String(m.wordBefore), String(m.wordAfter), fmtSigned(m.wordDelta),
  );

  return rows;
}

function bloatRows(diff) {
  const x = diff.bloat || {};
  const rows = [];
  const add = (label, b, a, delta, unit = "", goodWhenNegative = false) => {
    if (b == null && a == null) return;
    const dv = unit === "KB" && delta != null ? Number(Number(delta).toFixed(1)) : delta;
    const dTxt = dv == null ? "-" : fmtSigned(dv);
    rows.push({ label, before: b == null ? "-" : `${unit === "KB" ? fmtKB(b) : b}`, after: a == null ? "-" : `${unit === "KB" ? fmtKB(a) : a}`, delta: dTxt, cls: deltaClass(dv, goodWhenNegative) });
  };
  add("External scripts", x.externalBefore, x.externalAfter, x.externalDelta, "", true);
  add("Total script tags", x.totalBefore, x.totalAfter, x.totalDelta, "", true);
  add("Third-party script hosts", x.thirdPartyHostsBefore, x.thirdPartyHostsAfter, (x.thirdPartyHostsBefore != null && x.thirdPartyHostsAfter != null) ? x.thirdPartyHostsAfter - x.thirdPartyHostsBefore : null, "", true);
  add("Inline JavaScript (KB)", x.inlineKBBefore, x.inlineKBAfter, (x.inlineKBBefore != null && x.inlineKBAfter != null) ? x.inlineKBAfter - x.inlineKBBefore : null, "KB", true);
  return rows;
}

function pillsHtml(list, cls) {
  if (!list || !list.length) return '<span class="muted">none</span>';
  return list.map((v) => `<span class="pill ${cls}">${esc(v)}</span>`).join(" ");
}

function findingListHtml(list) {
  if (!list.length) return "";
  return `<ul class="flist">${list.map((f) => `<li><span class="badge ${sevClass(f.severity)}">${esc(f.severity)}</span><span>${esc(f.msg)}</span></li>`).join("")}</ul>`;
}

/** Render the self-contained, white-label-ready Before / after proof HTML. */
export function renderDiffHtml(diff, opts = {}) {
  const b = batchBrand(opts);
  const before = diff.before;
  const after = diff.after;
  const d = diff.deltas;
  const s = diff.findings.summary;
  const host = hostOf(after.url || before.url);
  const dateB = dateOf(before.fetchedAt);
  const dateA = dateOf(after.fetchedAt);
  const dirClass = d.overall > 0 ? "up" : d.overall < 0 ? "down" : "flat";
  const dirLabel = d.overall > 0 ? "improved" : d.overall < 0 ? "regressed" : "unchanged";
  const url = after.url || before.url || "";

  const logo = b.showBrand && b.logoUrl ? `<img class="logo" src="${esc(b.logoUrl)}" alt="${esc(b.name)}">` : "";
  const brandMark = b.showBrand && !b.logoUrl ? `<div class="brand">${esc(b.name)}${b.pro && b.customName ? "" : "<span>.</span>"}</div>` : "";

  const warningsBlock = (diff.warnings || []).length
    ? `<div class="warn"><strong>Note:</strong> ${diff.warnings.map((w) => esc(w)).join(" · ")}</div>`
    : "";

  const resolvedHtml = diff.findings.resolved.length
    ? findingListHtml(diff.findings.resolved)
    : '<p class="muted" style="margin:0">No findings were resolved between these two scans.</p>';

  const escalated = diff.findings.persisting.filter((p) => p.escalated);
  const addedRowsHtml = [
    ...diff.findings.added.map((f) => `<li><span class="badge ${sevClass(f.severity)}">${esc(f.severity)}</span><span>${esc(f.msg)}</span></li>`),
    ...escalated.map((p) => `<li><span class="badge sev-high">escalated</span><span>${esc(p.severityBefore)} to ${esc(p.severityAfter)}: ${esc(p.afterMsg)}</span></li>`),
  ].join("");
  const addedHtml = addedRowsHtml
    ? `<ul class="flist">${addedRowsHtml}</ul>`
    : '<p class="muted" style="margin:0">No new findings — nothing regressed in this pass.</p>';

  const bRows = bloatRows(diff);
  const bloatTable = bRows.length
    ? `<div class="scroll"><table><thead><tr><th>Signal</th><th class="num">Before</th><th class="num">After</th><th class="num">Change</th></tr></thead><tbody>${bRows.map((r) => `<tr><td>${esc(r.label)}</td><td class="num">${esc(r.before)}</td><td class="num">${esc(r.after)}</td><td class="num"><span class="delta ${r.cls}">${esc(r.delta)}</span></td></tr>`).join("")}</tbody></table></div>`
    : '<p class="muted" style="margin:0">No script metrics available in these reports.</p>';

  const rows = changeRows(diff);
  const changeTable = `<div class="scroll"><table><thead><tr><th>Signal</th><th>Before</th><th>After</th><th>Change</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.signal)}</td><td>${r.beforeHtml}</td><td>${r.afterHtml}</td><td>${r.changeHtml != null ? r.changeHtml : `<span class="delta ${r.changeCls}">${esc(r.change)}</span>`}</td></tr>`).join("")}</tbody></table></div>`;

  const persistingHtml = diff.findings.persisting.length
    ? `<table><thead><tr><th>Severity</th><th>Finding</th></tr></thead><tbody>${diff.findings.persisting.map((p) => {
      let sev;
      if (p.severityBefore === p.severityAfter) sev = `<span class="badge ${sevClass(p.severityAfter)}">${esc(p.severityAfter)}</span>`;
      else sev = `<span class="badge ${sevClass(p.severityBefore)}">${esc(p.severityBefore)}</span> to <span class="badge ${sevClass(p.severityAfter)}">${esc(p.severityAfter)}</span>${p.escalated ? ' <span class="badge sev-high">escalated</span>' : p.deescalated ? ' <span class="badge sev-ok">eased</span>' : ""}`;
      const was = p.msgChanged ? `<div class="small muted">was: ${esc(p.beforeMsg)}</div>` : "";
      return `<tr><td>${sev}</td><td>${esc(p.afterMsg)}${was}</td></tr>`;
    }).join("")}</tbody></table>`
    : '<p class="muted" style="margin:0">No findings persisted between these scans.</p>';

  const stat = (label, delta, beforeVal, afterVal, extraCls = "") => `<div class="stat"><strong class="${extraCls}">${esc(fmtSigned(delta))}</strong><span>${esc(label)} · ${beforeVal == null ? "-" : beforeVal} to ${afterVal == null ? "-" : afterVal}</span></div>`;

  const deepStat = typeof d.deep === "number" ? stat("Deep browser score", d.deep, before.scores.deep, after.scores.deep) : "";
  const deepNote = typeof d.deep === "number" ? ` Deep browser score: ${before.scores.deep} to ${after.scores.deep}.` : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Before / after proof - ${esc(host)}</title>
<style>
:root{--ink:#111827;--muted:#6b7280;--line:#e5e7eb;--bg:#f8fafc;--card:#ffffff;--accent:${b.accent};--hi:#b91c1c;--me:#b45309;--lo:#1d4ed8;--ok:#047857}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:var(--ink);background:var(--bg)}
.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 60px}
header.top{display:flex;justify-content:space-between;gap:16px;align-items:flex-end;border-bottom:2px solid var(--ink);padding-bottom:16px;margin-bottom:20px}
.brand{font-weight:800;letter-spacing:-.02em;font-size:18px}.brand span{color:var(--accent)}.logo{height:28px;max-width:220px;display:block;margin-bottom:6px}
h1{font-size:30px;line-height:1.15;letter-spacing:-.03em;margin:4px 0 4px}
h2{font-size:19px;margin:0 0 10px;letter-spacing:-.01em}
.muted{color:var(--muted)}.small{font-size:12.5px}
.meta{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--muted);font-size:13px;margin-top:4px}
.note{border-left:3px solid var(--accent);padding:8px 14px;background:#f0fdfa;border-radius:0 8px 8px 0;font-size:13.5px;margin:0 0 14px}
.warn{border-left:3px solid #d97706;padding:8px 14px;background:#fffbeb;border-radius:0 8px 8px 0;font-size:13px;margin:0 0 14px;color:#78350f}
section{margin:26px 0 0}
.proof{display:grid;grid-template-columns:1fr auto 1fr auto;gap:14px;align-items:stretch;margin:0 0 14px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px}
.tile.after{border-color:#99f6e4}
.tile-label{display:block;font-size:12.5px;font-weight:600;color:var(--muted);margin-bottom:4px}
.tile strong{display:block;font-size:46px;line-height:1.05;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.tile strong small{font-size:16px;font-weight:600;color:var(--muted);letter-spacing:0;margin-left:4px}
.tile-date{display:block;font-size:12px;color:var(--muted);margin-top:6px}
.arrow{display:grid;place-items:center;font-size:30px;color:var(--muted);padding:0 2px}
.verdict{display:flex;flex-direction:column;justify-content:center;text-align:center;border-radius:12px;padding:14px 18px;min-width:140px;border:1px solid var(--line);background:var(--card)}
.verdict strong{font-size:28px;line-height:1.1;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.verdict span{font-size:12.5px;font-weight:600;color:var(--muted);margin-top:2px}
.verdict.up{background:#ecfdf5;border-color:#a7f3d0}.verdict.up strong{color:#065f46}
.verdict.down{background:#fef2f2;border-color:#fecaca}.verdict.down strong{color:#991b1b}
.verdict.flat strong{color:#334155}
.hero{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));border:1px solid var(--line);border-radius:12px;background:var(--card);overflow:hidden}
.stat{padding:14px 16px;border-right:1px solid var(--line)}.stat:last-child{border-right:0}
.stat strong{display:block;font-size:24px;line-height:1.15;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.stat span{display:block;font-size:12px;color:var(--muted);margin-top:4px;line-height:1.35}
.up{color:#047857}.down{color:#b91c1c}.flat{color:#334155}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:0}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;font-weight:600;color:var(--muted);white-space:nowrap}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr:last-child td{border-bottom:0}
.badge{display:inline-block;font-size:11px;font-weight:700;padding:2px 7px;border-radius:999px;white-space:nowrap}
.sev-high{background:#fee2e2;color:var(--hi)}.sev-med{background:#fef3c7;color:var(--me)}.sev-low{background:#dbeafe;color:var(--lo)}.sev-info{background:#e5e7eb;color:#374151}.sev-ok{background:#d1fae5;color:#065f46}
.pill{display:inline-block;font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:999px;background:#e5e7eb;color:#374151}
.pol-ok{background:#d1fae5;color:#065f46}.pol-bad{background:#fee2e2;color:#991b1b}.pol-part{background:#fef3c7;color:#92400e}.pol-none{background:#e5e7eb;color:#4b5563}
ul.flist{list-style:none;margin:0;padding:0}
ul.flist li{display:flex;gap:10px;padding:8px 0;border-bottom:1px dashed var(--line);align-items:flex-start;font-size:13.5px}
ul.flist li:last-child{border-bottom:0}
ul.flist .badge{flex:0 0 auto;margin-top:1px}
.snippet{font-size:13px;word-break:break-word}
.pills-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 10px}
.pills-row .small{min-width:122px}
.method{font-size:13px;color:var(--muted);line-height:1.6;margin:0}
footer{margin-top:28px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
@media(max-width:900px){.proof{grid-template-columns:1fr auto 1fr}.verdict{grid-column:1/-1}.grid2{grid-template-columns:1fr}}
@media print{body{background:#fff}.wrap{max-width:none}.card,.tile,.hero,.verdict{border-color:#ddd;page-break-inside:avoid}}
</style></head><body><div class="wrap">
<header class="top">
  <div>${logo}${brandMark}<h1>Before / after proof - ${esc(host)}</h1><div class="meta"><span>${esc(shortUrl(url))}</span><span>${esc(modeLabel(after.mode))}</span><span>${esc(dateB)} to ${esc(dateA)}</span></div></div>
  <div class="small muted">${esc(b.footer)}</div>
</header>
<div class="note"><strong>How to read this:</strong> ${esc(headline(diff))}</div>
${warningsBlock}
<section class="proof" style="margin-top:0">
  <div class="tile"><span class="tile-label">Before</span><strong>${before.scores.overall}<small>/100 · ${esc(before.grade)}</small></strong><span class="tile-date">${esc(dateB)} · ${esc(modeLabel(before.mode))}</span></div>
  <div class="arrow" aria-hidden="true">&rarr;</div>
  <div class="tile after"><span class="tile-label">After</span><strong>${after.scores.overall}<small>/100 · ${esc(after.grade)}</small></strong><span class="tile-date">${esc(dateA)} · ${esc(modeLabel(after.mode))}</span></div>
  <div class="verdict ${dirClass}"><strong>${esc(fmtSigned(d.overall))} pts</strong><span>${esc(dirLabel)}</span></div>
</section>
<section class="hero" style="margin-top:0">
  ${stat("GEO", d.geo, before.scores.geo, after.scores.geo)}
  ${stat("Scripts", d.scripts, before.scores.scripts, after.scores.scripts)}
  ${stat("Meta", d.meta, before.scores.meta, after.scores.meta)}
  ${deepStat}
  <div class="stat"><strong class="up">${s.resolved}</strong><span>Findings resolved</span></div>
  <div class="stat"><strong class="${s.added || s.escalated ? "down" : "flat"}">${s.added + s.escalated}</strong><span>New / escalated</span></div>
</section>
<section class="grid2">
  <div class="card"><h2>Wins delivered</h2>${resolvedHtml}</div>
  <div class="card"><h2>New regressions</h2>${addedHtml}</div>
</section>
<section>
  <h2>Vendor &amp; bloat delta</h2>
  <div class="card">
    <div class="pills-row"><span class="small muted">Vendors removed</span>${pillsHtml(diff.vendors.removed, "pol-ok")}</div>
    <div class="pills-row"><span class="small muted">Vendors added</span>${pillsHtml(diff.vendors.added, "pol-bad")}</div>
    ${bloatTable}
  </div>
</section>
<section>
  <h2>GEO &amp; meta changes</h2>
  <div class="card">${changeTable}</div>
</section>
<section>
  <h2>Still open</h2>
  <div class="card scroll">${persistingHtml}</div>
</section>
<section>
  <h2>Method</h2>
  <div class="card">
    <p class="method">Both scans are read-only passes over public HTML. Overall score = 42% AI-search readiness (GEO) + 33% script/bloat hygiene + 25% meta fundamentals. Findings are matched by template (numbers, quoted values, URLs and plural forms collapse to one key), so a shifting count does not appear as a new finding; each list shows the message as observed.${esc(deepNote)}${diff.warnings.length ? " See the note above for scan differences." : ""}</p>
  </div>
</section>
<footer><span>${esc(b.footer)}</span><span>${esc(shortUrl(url))} · ${esc(dateB)} to ${esc(dateA)}</span></footer>
</div></body></html>`;
}

/** Render the Markdown Before / after proof. */
export function renderDiffMarkdown(diff, opts = {}) {
  const b = batchBrand(opts);
  const before = diff.before;
  const after = diff.after;
  const d = diff.deltas;
  const s = diff.findings.summary;
  const host = hostOf(after.url || before.url);
  const dateB = dateOf(before.fetchedAt);
  const dateA = dateOf(after.fetchedAt);
  const url = after.url || before.url || "";
  const lines = [];

  lines.push(`# Before / after proof - ${host}`, "");
  lines.push(`${url} · ${modeLabel(after.mode)} · ${dateB} to ${dateA}`, "");
  if (b.pro && b.customName) lines.push(`Prepared by ${b.name}`, "");
  lines.push(headline(diff), "");
  for (const w of diff.warnings || []) lines.push(`> Note: ${w}`, "");

  lines.push("## Score change", "");
  lines.push("| Area | Before | After | Change |", "| --- | ---: | ---: | ---: |");
  lines.push(`| Overall | ${before.scores.overall} (${before.grade}) | ${after.scores.overall} (${after.grade}) | ${fmtSigned(d.overall)} |`);
  lines.push(`| GEO | ${before.scores.geo ?? "-"} | ${after.scores.geo ?? "-"} | ${fmtSigned(d.geo)} |`);
  lines.push(`| Scripts | ${before.scores.scripts ?? "-"} | ${after.scores.scripts ?? "-"} | ${fmtSigned(d.scripts)} |`);
  lines.push(`| Meta | ${before.scores.meta ?? "-"} | ${after.scores.meta ?? "-"} | ${fmtSigned(d.meta)} |`);
  if (typeof d.deep === "number") lines.push(`| Deep browser | ${before.scores.deep} | ${after.scores.deep} | ${fmtSigned(d.deep)} |`);
  lines.push("");

  lines.push(`## Wins delivered (resolved: ${s.resolved})`, "");
  if (diff.findings.resolved.length) for (const f of diff.findings.resolved) lines.push(`- [${f.severity}] ${f.msg}`);
  else lines.push("No findings were resolved between these two scans.");
  lines.push("");

  lines.push(`## New regressions (added: ${s.added}, escalated: ${s.escalated})`, "");
  if (diff.findings.added.length || s.escalated) {
    for (const f of diff.findings.added) lines.push(`- [${f.severity}] ${f.msg}`);
    for (const p of diff.findings.persisting.filter((x) => x.escalated)) lines.push(`- [escalated ${p.severityBefore} to ${p.severityAfter}] ${p.afterMsg}`);
  } else lines.push("No new findings - nothing regressed in this pass.");
  lines.push("");

  lines.push("## Vendor & bloat delta", "");
  lines.push(`- Vendors removed: ${diff.vendors.removed.length ? diff.vendors.removed.join(", ") : "none"}`);
  lines.push(`- Vendors added: ${diff.vendors.added.length ? diff.vendors.added.join(", ") : "none"}`);
  for (const r of bloatRows(diff)) lines.push(`- ${r.label}: ${r.before} to ${r.after} (${r.delta})`);
  lines.push("");

  lines.push("## GEO & meta changes", "");
  lines.push("| Signal | Before | After | Change |", "| --- | --- | --- | --- |");
  for (const r of changeRows(diff)) lines.push(`| ${escMd(r.signal)} | ${escMd(r.before)} | ${escMd(r.after)} | ${escMd(r.change)} |`);
  lines.push("");

  lines.push(`## Still open (persisting: ${s.persisting})`, "");
  if (diff.findings.persisting.length) {
    lines.push("| Severity | Finding |", "| --- | --- |");
    for (const p of diff.findings.persisting) {
      const sev = p.severityBefore === p.severityAfter ? p.severityAfter : `${p.severityBefore} to ${p.severityAfter}${p.escalated ? " (escalated)" : p.deescalated ? " (eased)" : ""}`;
      const was = p.msgChanged ? ` _(was: ${escMd(p.beforeMsg)})_` : "";
      lines.push(`| ${sev} | ${escMd(p.afterMsg)}${was} |`);
    }
  } else lines.push("No findings persisted between these scans.");
  lines.push("");

  lines.push("## Method", "");
  lines.push("Both scans are read-only passes over public HTML. Overall score = 42% AI-search readiness (GEO) + 33% script/bloat hygiene + 25% meta fundamentals. Findings are matched by template (numbers, quoted values, URLs and plural forms collapse to one key), so a shifting count does not appear as a new finding; each list shows the message as observed.", "");
  if (b.footer) lines.push("---", "", b.footer, "");
  return lines.join("\n");
}
