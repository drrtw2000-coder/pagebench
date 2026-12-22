/**
 * PageBench consolidated batch-site report renderers: a self-contained, white-label
 * HTML deliverable and a Markdown summary. No external assets; print-friendly.
 */
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const escMd = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
const sevClass = (s) => ({ high: "sev-high", medium: "sev-med", low: "sev-low", info: "sev-info" }[s] || "sev-info");
const polClass = (s) => ({ allowed: "pol-ok", blocked: "pol-bad", partial: "pol-part", unspecified: "pol-none" }[s] || "pol-none");

function gradeOf(score) {
  if (score == null) return "-";
  if (score >= 85) return "A";
  if (score >= 70) return "B";
  if (score >= 55) return "C";
  if (score >= 40) return "D";
  return "F";
}

function hexColor(v) {
  return /^#[0-9a-f]{3,8}$/i.test(String(v || "")) ? String(v) : "#0f766e";
}

function shortPath(url) {
  try { const u = new URL(url); return (u.pathname === "/" ? "/" : u.pathname.replace(/\/+$/, "")) + (u.search || ""); }
  catch { return String(url || ""); }
}

export function batchBrand(opts = {}) {
  const raw = opts.brand || null;
  const base = typeof raw === "string" ? { name: raw } : (raw || {});
  const pro = !!(opts.whiteLabel || opts.pro);
  const customName = !!(base.name || opts.brand);
  return {
    pro,
    name: base.name || "PageBench",
    customName,
    showBrand: pro ? customName : true,
    accent: hexColor(opts.brandColor || base.accent),
    logoUrl: opts.logoUrl || base.logoUrl || "",
    footer: pro ? (base.footer || "") : (base.footer || `Prepared with ${base.name || "PageBench"}`),
  };
}

function sourceLabel(summary) {
  const src = summary.source || {};
  if (src.type === "sitemap") return `Sitemap: ${src.value}`;
  return `URL list: ${src.value}`;
}

function modeLabel(summary) {
  return summary.mode === "raw+deep-cdp" ? "Raw HTML + deep browser pass" : "Raw HTML pass (no browser)";
}

function skipSummary(summary) {
  const map = (summary.totals && summary.totals.skippedByReason) || {};
  return Object.entries(map).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`).join(" · ");
}

function policyCounts(origin) {
  const bots = (origin && origin.robots && origin.robots.bots) || [];
  const counts = { allowed: 0, blocked: 0, partial: 0, unspecified: 0 };
  for (const b of bots) counts[b.status] = (counts[b.status] || 0) + 1;
  return counts;
}

function headline(summary) {
  const t = summary.totals;
  if (!t.audited) return "No pages could be audited in this pass.";
  const parts = [];
  parts.push(`Audited ${t.audited} of ${summary.caps.selected} sampled page${t.audited === 1 ? "" : "s"} (from ${t.discovered} discovered URL${t.discovered === 1 ? "" : "s"}): average score ${t.avgScore}/100 (${gradeOf(t.avgScore)}).`);
  if (t.worst) parts.push(`The weakest page is ${shortPath(t.worst.url)} at ${t.worst.score}/100 (${t.worst.grade}).`);
  if (summary.recurring.length) {
    const top = summary.recurring[0];
    parts.push(`The most widespread issue is "${top.sample}" on ${top.pages} of ${top.of} pages.`);
  }
  if (t.uniqueVendors.length) parts.push(`Third-party vendors detected site-wide: ${t.uniqueVendors.join(", ")}.`);
  return parts.join(" ");
}

/** Render the consolidated, white-label-ready HTML batch report. */
export function renderBatchHtml(summary, opts = {}) {
  const b = batchBrand(opts);
  const t = summary.totals;
  const host = (() => { try { return new URL(summary.pages[0] && (summary.pages[0].url || summary.pages[0].requestedUrl) || "https://site").hostname.replace(/^www\./, ""); } catch { return "site"; } })();
  const ok = (summary.pages || []).filter((p) => !p.error);
  const failed = (summary.pages || []).filter((p) => p.error);
  const sortedOk = ok.slice().sort((a, b2) => a.score - b2.score);
  const worstShown = sortedOk.slice(0, 5);
  const date = String(summary.generatedAt || "").slice(0, 10);
  const avgGrade = t.avgScore != null ? gradeOf(t.avgScore) : "-";

  const recurringRows = (summary.recurring || []).map((r) => `<tr>
    <td>${esc(r.sample)}</td>
    <td><span class="badge ${sevClass(r.severity)}">${esc(r.severity)}</span></td>
    <td class="num">${r.pages} / ${r.of}</td>
    <td><span class="bar"><i style="width:${Math.max(0, Math.min(100, r.pct))}%"></i></span><span class="muted small"> ${r.pct}%</span></td>
  </tr>`).join("");

  const clusterRows = (summary.clusters || []).map((c) => `<tr>
    <td><code>${esc(c.label)}</code></td>
    <td class="num">${c.pages}</td>
    <td class="num">${c.avgScore} <span class="muted small">${gradeOf(c.avgScore)}</span></td>
    <td class="num">${c.worstScore}</td>
    <td>${c.topIssue ? `<span class="badge ${sevClass(c.topIssue.severity)}">${esc(c.topIssue.severity)}</span> ${esc(c.topIssue.sample)} <span class="muted small">(${c.topIssue.pages} page${c.topIssue.pages === 1 ? "" : "s"})</span>` : '<span class="muted">-</span>'}</td>
  </tr>`).join("");

  const originBlocks = (summary.origins || []).map((o) => {
    const pc = policyCounts(o);
    const botRows = (o.robots.bots || []).map((bot) => `<tr>
      <td><strong>${esc(bot.name)}</strong></td>
      <td>${esc(bot.operator)}</td>
      <td>${esc(bot.purpose)}</td>
      <td>${esc(bot.tier)}</td>
      <td><span class="pill ${polClass(bot.status)}">${esc(bot.status)}</span></td>
      <td class="muted">${esc(bot.group === "none" ? "-" : bot.group)}</td>
    </tr>`).join("");
    const llmsPill = o.llms.present
      ? `<span class="pill ${o.llms.valid ? "pol-ok" : "pol-part"}">llms.txt ${o.llms.valid ? "valid" : "present, needs review"}</span>`
      : '<span class="pill pol-none">llms.txt missing</span>';
    const llmsIssues = o.llms.present && !o.llms.valid && (o.llms.issues || []).length
      ? `<ul class="issues">${o.llms.issues.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`
      : "";
    return `<div class="origin">
      <div class="origin-head"><strong>${esc(o.origin)}</strong><span class="pill ${o.robots.present ? "pol-ok" : "pol-none"}">robots.txt ${o.robots.present ? "found" : "missing"}</span>${llmsPill}</div>
      <p class="muted small">AI crawler access from robots.txt: ${pc.allowed} allowed · ${pc.partial} partial · ${pc.blocked} blocked · ${pc.unspecified} unspecified${o.robots.present && o.robots.sitemaps && o.robots.sitemaps.length ? ` · sitemap declared in robots.txt: ${esc(o.robots.sitemaps[0])}` : ""}</p>
      ${llmsIssues}
      <div class="scroll"><table>
        <thead><tr><th>Crawler</th><th>Operator</th><th>Purpose</th><th>Tier</th><th>Access</th><th>Rule source</th></tr></thead>
        <tbody>${botRows}</tbody>
      </table></div>
    </div>`;
  }).join("");

  const matrixRows = (summary.pages || []).map((p) => {
    if (p.error) {
      return `<tr><td><a href="${esc(p.requestedUrl || p.url)}">${esc(shortPath(p.requestedUrl || p.url))}</a></td><td colspan="8"><span class="badge sev-high">error</span> ${esc(p.error)}</td></tr>`;
    }
    const jsonLd = p.jsonLd.present
      ? `<span class="badge ${p.jsonLd.valid ? "sev-ok" : "sev-med"}">${p.jsonLd.valid ? "valid" : "check"}</span> ${esc((p.jsonLd.types || []).slice(0, 3).join(", ") || "-")}`
      : '<span class="muted">none</span>';
    const canon = !p.canonical
      ? '<span class="muted">missing</span>'
      : (p.canonicalOk ? '<span class="badge sev-ok">ok</span>' : '<span class="badge sev-med">mismatch</span>');
    const g = p.grade || gradeOf(p.score);
    return `<tr>
      <td><a href="${esc(p.url)}" title="${esc(p.url)}">${esc(shortPath(p.url))}</a>${p.title ? `<div class="muted small">${esc(p.title.slice(0, 72))}</div>` : ""}</td>
      <td class="num"><strong>${p.score}</strong> <span class="g g-${esc(g)}">${esc(g)}</span></td>
      <td class="num">${p.scores.geo}</td>
      <td class="num">${p.scores.scripts}</td>
      <td class="num">${p.scores.meta}</td>
      <td class="num">${p.words}</td>
      <td>${jsonLd}</td>
      <td>${canon}</td>
      <td>${esc(p.topFixes[0] || "-")}</td>
    </tr>`;
  }).join("");

  const worstRows = worstShown.map((p) => {
    const fixes = (p.topFixes || []).map((msg) => {
      const f = (p.findings || []).find((x) => x.msg === msg);
      return `<li>${f ? `<span class="badge ${sevClass(f.severity)}">${esc(f.severity)}</span> ` : ""}${esc(msg)}</li>`;
    }).join("");
    const g = p.grade || gradeOf(p.score);
    return `<tr>
      <td><a href="${esc(p.url)}" title="${esc(p.url)}">${esc(shortPath(p.url))}</a>${p.title ? `<div class="muted small">${esc(p.title.slice(0, 72))}</div>` : ""}</td>
      <td class="num"><strong>${p.score}</strong> <span class="g g-${esc(g)}">${esc(g)}</span></td>
      <td><ul class="fixes">${fixes || "<li>-</li>"}</ul></td>
    </tr>`;
  }).join("");

  const failBlock = failed.length ? `<section>
    <h2>Pages that could not be fetched</h2>
    <div class="scroll"><table><thead><tr><th>Page</th><th>Error</th></tr></thead><tbody>${failed.map((p) => `<tr><td><a href="${esc(p.requestedUrl || p.url)}">${esc(p.requestedUrl || p.url)}</a></td><td>${esc(p.error)}</td></tr>`).join("")}</tbody></table></div>
  </section>` : "";

  const skippedList = (summary.skipped || []).map((s) => `<li><code>${esc(s.url)}</code> <span class="muted">- ${esc(s.reason)}</span></li>`).join("");
  const skippedBlock = summary.skippedTotal
    ? `<details><summary>URLs not audited (${summary.skippedTotal})</summary><ul class="skipped">${skippedList}</ul>${summary.skippedTotal > (summary.skipped || []).length ? `<p class="muted small">Showing first ${(summary.skipped || []).length} of ${summary.skippedTotal}.</p>` : ""}</details>`
    : "";

  const logo = b.showBrand && b.logoUrl
    ? `<img class="logo" src="${esc(b.logoUrl)}" alt="${esc(b.name)}">`
    : "";
  const brandMark = b.showBrand && !b.logoUrl
    ? `<div class="brand">${esc(b.name)}${b.pro && b.customName ? "" : "<span>.</span>"}</div>`
    : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Site audit - ${esc(host)}</title>
<style>
:root{--ink:#111827;--muted:#6b7280;--line:#e5e7eb;--bg:#f8fafc;--card:#ffffff;--accent:${b.accent};--hi:#b91c1c;--me:#b45309;--lo:#1d4ed8;--ok:#047857}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:var(--ink);background:var(--bg)}
a{color:inherit;text-decoration-color:#9ca3af;text-underline-offset:2px}a:hover{color:var(--accent)}
.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 60px}
header.top{display:flex;justify-content:space-between;gap:16px;align-items:flex-end;border-bottom:2px solid var(--ink);padding-bottom:16px;margin-bottom:20px}
.brand{font-weight:800;letter-spacing:-.02em;font-size:18px}.brand span{color:var(--accent)}.logo{height:28px;max-width:220px;display:block;margin-bottom:6px}
h1{font-size:30px;line-height:1.15;letter-spacing:-.03em;margin:4px 0 4px}
h2{font-size:19px;margin:0 0 10px;letter-spacing:-.01em}
.muted{color:var(--muted)}.small{font-size:12.5px}
.meta{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--muted);font-size:13px;margin-top:4px}
.note{border-left:3px solid var(--accent);padding:8px 14px;background:#f0fdfa;border-radius:0 8px 8px 0;font-size:13.5px;margin:0 0 18px}
section{margin:26px 0 0}
.hero{display:grid;grid-template-columns:repeat(5,1fr);gap:0;border:1px solid var(--line);border-radius:12px;background:var(--card);overflow:hidden}
.stat{padding:16px 18px;border-right:1px solid var(--line)}.stat:last-child{border-right:0}
.stat strong{display:block;font-size:30px;line-height:1.1;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.stat strong small{font-size:14px;font-weight:600;color:var(--muted);letter-spacing:0}
.stat span{display:block;font-size:12.5px;color:var(--muted);margin-top:4px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:14px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;font-weight:600;color:var(--muted);white-space:nowrap}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr:last-child td{border-bottom:0}
.badge{display:inline-block;font-size:11px;font-weight:700;padding:2px 7px;border-radius:999px;white-space:nowrap}
.sev-high{background:#fee2e2;color:var(--hi)}.sev-med{background:#fef3c7;color:var(--me)}.sev-low{background:#dbeafe;color:var(--lo)}.sev-info{background:#e5e7eb;color:#374151}.sev-ok{background:#d1fae5;color:#065f46}
.g{display:inline-block;font-size:11.5px;font-weight:700;padding:1px 6px;border-radius:6px;background:#f1f5f9;color:#334155}
.g-A{background:#d1fae5;color:#065f46}.g-B{background:#e0f2fe;color:#075985}.g-C{background:#fef3c7;color:#92400e}.g-D,.g-F{background:#fee2e2;color:#991b1b}
.pill{display:inline-block;font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:999px;background:#e5e7eb;color:#374151}
.pol-ok{background:#d1fae5;color:#065f46}.pol-bad{background:#fee2e2;color:#991b1b}.pol-part{background:#fef3c7;color:#92400e}.pol-none{background:#e5e7eb;color:#4b5563}
.bar{display:inline-block;width:110px;height:6px;border-radius:999px;background:#e5e7eb;vertical-align:middle;overflow:hidden}
.bar i{display:block;height:100%;background:var(--accent)}
code{font:12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;background:#f1f5f9;padding:1px 5px;border-radius:5px}
.origin{border:1px solid var(--line);border-radius:12px;background:var(--card);padding:14px 16px;margin-bottom:12px}
.origin-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:4px}
.issues{margin:6px 0 8px;padding-left:18px;font-size:13px;color:#92400e}
ul.fixes{margin:0;padding-left:16px}ul.fixes li{margin:2px 0}
ul.skipped{margin:8px 0 0;padding-left:18px;font-size:12.5px}
details{margin-top:10px}summary{cursor:pointer;font-weight:600;font-size:13.5px}
.method{font-size:13px;color:var(--muted);line-height:1.6}
footer{margin-top:28px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
@media(max-width:860px){.hero{grid-template-columns:repeat(2,1fr)}.stat{border-bottom:1px solid var(--line)}.stat:nth-child(2n){border-right:0}}
@media print{body{background:#fff}.wrap{max-width:none}.card,.origin,.hero{border-color:#ddd;page-break-inside:avoid}details{display:block}}
</style></head><body><div class="wrap">
<header class="top">
  <div>${logo}${brandMark}<h1>Site audit - ${esc(host)}</h1><div class="meta"><span>${esc(sourceLabel(summary))}</span><span>${t.audited} page${t.audited === 1 ? "" : "s"} audited</span><span>${esc(modeLabel(summary))}</span><span>${esc(date)}</span></div></div>
  <div class="small muted">${esc(b.footer)}</div>
</header>
<div class="note"><strong>How to read this:</strong> ${esc(headline(summary))} Pages were sampled round-robin across path clusters so the sample reflects the whole site rather than one template. Every number comes from a read-only pass over public HTML.</div>
<section class="hero">
  <div class="stat"><strong>${t.avgScore != null ? t.avgScore : "-"}<small>/100 · ${esc(avgGrade)}</small></strong><span>Average score</span></div>
  <div class="stat"><strong>${t.worst ? t.worst.score : "-"}<small>/100 · ${t.worst ? esc(t.worst.grade) : "-"}</small></strong><span>Worst page${t.worst ? ` · ${esc(shortPath(t.worst.url))}` : ""}</span></div>
  <div class="stat"><strong>${t.audited}<small> of ${summary.caps.selected}</small></strong><span>Pages audited${t.errors ? ` · ${t.errors} failed` : ""}</span></div>
  <div class="stat"><strong>${t.uniqueVendors.length}</strong><span>Third-party vendors site-wide</span></div>
  <div class="stat"><strong>${t.skipped}</strong><span>URLs skipped (robots, cap, assets)</span></div>
</section>
<section>
  <h2>What to fix first</h2>
  <div class="card scroll">
    ${recurringRows ? `<table><thead><tr><th>Recurring issue</th><th>Severity</th><th class="num">Pages</th><th>Share of audited pages</th></tr></thead><tbody>${recurringRows}</tbody></table>` : '<p class="muted">No recurring issues were detected across the audited pages.</p>'}
  </div>
</section>
<section>
  <h2>Template clusters</h2>
  <div class="card scroll">
    ${clusterRows ? `<table><thead><tr><th>Path cluster</th><th class="num">Pages</th><th class="num">Avg score</th><th class="num">Worst</th><th>Top recurring issue</th></tr></thead><tbody>${clusterRows}</tbody></table>` : '<p class="muted">No template clusters available.</p>'}
    <p class="method" style="margin:10px 0 0">Fixing one repeated template issue usually heals every URL in its cluster at once.</p>
  </div>
</section>
<section>
  <h2>AI crawler &amp; GEO coverage</h2>
  ${originBlocks || '<p class="muted">No origin metadata available.</p>'}
  <div class="card scroll" style="margin-top:12px">
    <table>
      <thead><tr><th>Page</th><th class="num">Overall</th><th class="num">GEO</th><th class="num">Scripts</th><th class="num">Meta</th><th class="num">Words</th><th>JSON-LD</th><th>Canonical</th><th>Top fix</th></tr></thead>
      <tbody>${matrixRows}</tbody>
    </table>
  </div>
</section>
<section>
  <h2>Worst pages first</h2>
  <div class="card scroll">
    ${worstRows ? `<table><thead><tr><th>Page</th><th class="num">Score</th><th>Priority fixes</th></tr></thead><tbody>${worstRows}</tbody></table>` : '<p class="muted">No pages were audited successfully.</p>'}
  </div>
</section>
${failBlock}
<section>
  <h2>Method &amp; skipped URLs</h2>
  <div class="card">
    <p class="method" style="margin-top:0">Sampled ${summary.caps.selected} of ${t.discovered} discovered URL${t.discovered === 1 ? "" : "s"} (${t.eligible} eligible after URL hygiene, ${t.allowed} allowed by robots.txt), round-robin across ${(summary.clusters || []).length} template cluster${(summary.clusters || []).length === 1 ? "" : "s"}. Pages were fetched sequentially (one request at a time) with a polite delay; robots.txt and llms.txt were fetched once per origin.</p>
    <p class="method">${summary.mode === "raw+deep-cdp" ? "Each page received a raw HTML pass plus a headless-Chrome deep browser pass (layout overflow, tap targets, contrast, weight)." : "This pass analysed the raw server HTML that search and AI crawlers see first: it does not measure rendered layout, mobile overflow, tap targets, contrast or Core Web Vitals. Run with --deep for the browser pass."} Scores: overall = 42% AI-search readiness + 33% script/bloat hygiene + 25% meta fundamentals. Read-only: nothing was changed on the site.</p>
    ${skipSummary(summary) ? `<p class="method">Skipped: ${esc(skipSummary(summary))}.</p>` : ""}
    ${skippedBlock}
  </div>
</section>
<footer><span>${esc(b.footer)}</span><span>${t.audited} page${t.audited === 1 ? "" : "s"} · ${esc(date)} · ${esc(modeLabel(summary))}</span></footer>
</div></body></html>`;
}

/** Render the consolidated Markdown batch report. */
export function renderBatchMarkdown(summary, opts = {}) {
  const b = batchBrand(opts);
  const t = summary.totals;
  const host = (() => { try { return new URL(summary.pages[0] && (summary.pages[0].url || summary.pages[0].requestedUrl) || "https://site").hostname.replace(/^www\./, ""); } catch { return "site"; } })();
  const ok = (summary.pages || []).filter((p) => !p.error);
  const failed = (summary.pages || []).filter((p) => p.error);
  const sortedOk = ok.slice().sort((a, b2) => a.score - b2.score);
  const lines = [];
  lines.push(`# Site audit - ${host}`, "");
  lines.push(`${sourceLabel(summary)} · ${t.audited} pages audited · ${modeLabel(summary)} · ${String(summary.generatedAt || "").slice(0, 10)}`, "");
  lines.push(headline(summary), "");
  lines.push("## Summary", "");
  lines.push(`- Average score: **${t.avgScore != null ? t.avgScore : "-"}/100** (${t.avgScore != null ? gradeOf(t.avgScore) : "-"})`);
  lines.push(`- Worst page: ${t.worst ? `${shortPath(t.worst.url)} - **${t.worst.score}/100 (${t.worst.grade})**` : "-"}`);
  lines.push(`- Pages audited: ${t.audited} of ${summary.caps.selected} sampled (${t.errors} failed, ${t.skipped} skipped)`);
  lines.push(`- Third-party vendors site-wide: ${t.uniqueVendors.length ? t.uniqueVendors.join(", ") : "none detected"}`);
  lines.push(`- JSON-LD: ${t.jsonLdValidPages} of ${t.audited} pages valid · Canonical ok: ${t.canonicalOkPages} of ${t.audited}`, "");

  lines.push("## What to fix first", "");
  if (summary.recurring.length) {
    lines.push("| Severity | Recurring issue | Pages |", "| --- | --- | --- |");
    for (const r of summary.recurring.slice(0, 15)) lines.push(`| ${r.severity} | ${escMd(r.sample)} | ${r.pages} / ${r.of} (${r.pct}%) |`);
  } else lines.push("No recurring issues were detected across the audited pages.");
  lines.push("");

  lines.push("## Template clusters", "");
  if (summary.clusters.length) {
    lines.push("| Path cluster | Pages | Avg score | Worst | Top recurring issue |", "| --- | ---: | ---: | ---: | --- |");
    for (const c of summary.clusters) lines.push(`| \`${escMd(c.label)}\` | ${c.pages} | ${c.avgScore} | ${c.worstScore} | ${c.topIssue ? `[${c.topIssue.severity}] ${escMd(c.topIssue.sample)} (${c.topIssue.pages})` : "-"} |`);
  } else lines.push("No template clusters available.");
  lines.push("");

  lines.push("## AI crawler & GEO coverage", "");
  for (const o of summary.origins || []) {
    const pc = policyCounts(o);
    lines.push(`### ${o.origin}`, "");
    lines.push(`- robots.txt: ${o.robots.present ? "found" : "missing"} (${pc.allowed} allowed · ${pc.partial} partial · ${pc.blocked} blocked · ${pc.unspecified} unspecified)`);
    lines.push(`- llms.txt: ${o.llms.present ? (o.llms.valid ? "valid" : `present, needs review${o.llms.issues.length ? ` (${o.llms.issues.join("; ")})` : ""}`) : "missing"}`, "");
    if (o.robots.bots && o.robots.bots.length) {
      lines.push("| Crawler | Operator | Purpose | Tier | Access | Source |", "| --- | --- | --- | --- | --- | --- |");
      for (const bot of o.robots.bots) lines.push(`| ${bot.name} | ${escMd(bot.operator)} | ${escMd(bot.purpose)} | ${bot.tier} | ${bot.status} | ${bot.group === "none" ? "-" : bot.group} |`);
      lines.push("");
    }
  }
  if (!(summary.origins || []).length) lines.push("No origin metadata available.", "");

  lines.push("### Per-page matrix", "");
  lines.push("| Page | Score | GEO | Scripts | Meta | Words | JSON-LD | Canonical | Top fix |", "| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |");
  for (const p of summary.pages || []) {
    if (p.error) { lines.push(`| ${escMd(shortPath(p.requestedUrl || p.url))} | - | - | - | - | - | - | - | ERROR: ${escMd(p.error)} |`); continue; }
    const jl = p.jsonLd.present ? `${p.jsonLd.types.slice(0, 3).join(", ") || "present"}${p.jsonLd.valid ? "" : " (check)"}` : "none";
    const can = !p.canonical ? "missing" : (p.canonicalOk ? "ok" : "mismatch");
    lines.push(`| ${escMd(shortPath(p.url))} | ${p.score} (${p.grade}) | ${p.scores.geo} | ${p.scores.scripts} | ${p.scores.meta} | ${p.words} | ${escMd(jl)} | ${can} | ${escMd(p.topFixes[0] || "-")} |`);
  }
  lines.push("");

  lines.push("## Worst pages first", "");
  for (const p of sortedOk.slice(0, 5)) {
    lines.push(`### ${shortPath(p.url)} - ${p.score}/100 (${p.grade})`, "");
    lines.push(p.url, "");
    if (p.topFixes.length) for (const fix of p.topFixes) {
      const f = (p.findings || []).find((x) => x.msg === fix);
      lines.push(`- ${f ? `[${f.severity}] ` : ""}${fix}`);
    } else lines.push("- No priority fixes detected.");
    lines.push("");
  }
  if (!sortedOk.length) lines.push("No pages were audited successfully.", "");

  if (failed.length) {
    lines.push("## Pages that could not be fetched", "");
    for (const p of failed) lines.push(`- ${p.requestedUrl || p.url} - ${p.error}`);
    lines.push("");
  }

  lines.push("## Method & skipped URLs", "");
  lines.push(`Sampled ${summary.caps.selected} of ${t.discovered} discovered URLs (${t.eligible} eligible after URL hygiene, ${t.allowed} allowed by robots.txt), round-robin across ${(summary.clusters || []).length} template clusters. Pages were fetched sequentially with a polite delay; robots.txt and llms.txt were fetched once per origin.`);
  if (summary.mode === "raw+deep-cdp") lines.push("Each page received a raw HTML pass plus a headless-Chrome deep browser pass.");
  else lines.push("Raw HTML pass only: this report does not measure rendered layout, mobile overflow, tap targets, contrast or Core Web Vitals (run with --deep for the browser pass).");
  lines.push("Scores: overall = 42% AI-search readiness + 33% script/bloat hygiene + 25% meta fundamentals. Read-only: nothing was changed on the site.", "");
  if (skipSummary(summary)) lines.push(`Skipped: ${skipSummary(summary)}.`, "");
  if (summary.skippedTotal) {
    for (const s of summary.skipped || []) lines.push(`- \`${s.url}\` - ${s.reason}`);
    if (summary.skippedTotal > (summary.skipped || []).length) lines.push(`- ... and ${summary.skippedTotal - (summary.skipped || []).length} more`);
    lines.push("");
  }
  if (b.footer) lines.push("---", "", b.footer, "");
  return lines.join("\n");
}
