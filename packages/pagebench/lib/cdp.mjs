/**
 * PageBench deep browser pass via zero-dependency Chrome DevTools Protocol.
 * Uses the user's installed Chrome/Edge (set CHROME_PATH to override).
 *
 * Collects what raw-HTML analysis cannot see:
 *  - mobile horizontal-overflow exact offending selectors
 *  - tap targets smaller than 44x44 (mobile)
 *  - low-contrast text samples (WCAG AA heuristic)
 *  - rendered text (for SSR parity vs raw HTML)
 *  - network waterfall requests + transfer bytes
 *  - desktop + mobile screenshots
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findBrowser() {
  const env = process.env.CHROME_PATH || process.env.BROWSER_PATH;
  const candidates = [
    env,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch {} }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.waiters = []; this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")); } catch { return; }
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.handlers.get(msg.method) || []) { try { fn(msg.params); } catch {} }
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const w = this.waiters[i];
          if (w.methods.includes(msg.method)) { this.waiters.splice(i, 1); clearTimeout(w.timer); w.resolve({ method: msg.method, params: msg.params }); }
        }
      }
    });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (e) { this.pending.delete(id); reject(e); }
    });
  }
  waitAny(methods, timeoutMs) {
    return new Promise((resolve) => {
      const w = { methods, resolve, timer: null };
      w.timer = setTimeout(() => { const i = this.waiters.indexOf(w); if (i > -1) this.waiters.splice(i, 1); resolve(null); }, timeoutMs);
      this.waiters.push(w);
    });
  }
}

const MOBILE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

/**
 * Run the deep CDP pass. Returns { ok, ...metrics, screenshots:{desktopFold,mobileFold}, error? }.
 * Screenshots are written into outDir (if provided).
 */
export async function runCdpAudit(url, { outDir = null, timeoutMs = 15000, shots = true } = {}) {
  const browserPath = findBrowser();
  if (!browserPath) return { ok: false, error: "No Chrome/Edge binary found. Set CHROME_PATH." };
  let chromeProc = null, tmpDir = null, cdp = null;
  const cleanup = () => {
    try { if (cdp && cdp.ws) cdp.ws.close(); } catch {}
    cdp = null;
    try { if (chromeProc && !chromeProc.killed) chromeProc.kill("SIGKILL"); } catch {}
    chromeProc = null;
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); } catch {} tmpDir = null; }
  };
  try {
    const port = await freePort();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pagebench-cdp-"));
    chromeProc = spawn(browserPath, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-extensions", "--mute-audio",
      "--hide-scrollbars", "--disable-features=Translate,MediaRouter",
      `--remote-debugging-port=${port}`, `--user-data-dir=${tmpDir}`, "about:blank",
    ], { stdio: "ignore", windowsHide: true });

    let wsUrl = null;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (r.ok) { const list = await r.json(); const p = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl); if (p) { wsUrl = p.webSocketDebuggerUrl; break; } }
      } catch {}
      await sleep(150);
    }
    if (!wsUrl) throw new Error("Timed out waiting for Chrome DevTools endpoint");
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WebSocket connect timeout")), 8000);
      ws.addEventListener("open", () => { clearTimeout(t); resolve(); });
      ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("WebSocket error")); });
    });
    cdp = new CDP(ws);
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Runtime.enable");

    const net = { requests: 0, failed: 0, bytes: 0, urls: [], thirdPartyHosts: {} };
    let docStatus = 0;
    const consoleErrors = [];
    const originHost = (() => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } })();
    cdp.on("Network.responseReceived", (p) => {
      net.requests++;
      const u = p.response && p.response.url;
      if (!docStatus && p.type === "Document" && p.response) docStatus = p.response.status;
      if (u && /^https?:/i.test(u)) {
        net.urls.push(u);
        try { const h = new URL(u).hostname.replace(/^www\./, ""); if (h !== originHost) net.thirdPartyHosts[h] = (net.thirdPartyHosts[h] || 0) + 1; } catch {}
      }
    });
    cdp.on("Network.loadingFinished", (p) => { net.bytes += Number(p.encodedDataLength) || 0; });
    cdp.on("Network.loadingFailed", () => { net.failed++; });
    cdp.on("Runtime.exceptionThrown", (p) => {
      const det = p.exceptionDetails || {};
      const msg = (det.exception && (det.exception.description || det.exception.value)) || det.text || "exception";
      consoleErrors.push(String(msg).split("\n")[0]);
    });

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "eval failed");
      return r.result ? r.result.value : undefined;
    };
    const shotsOut = {};

    // Desktop pass
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const settle = cdp.waitAny(["Page.loadEventFired", "Page.domContentEventFired"], timeoutMs);
    try { await cdp.send("Page.navigate", { url }); } catch {}
    await settle;
    await sleep(1200);

    const desktop = await evalJs(`(() => {
      const nav = performance.getEntriesByType('navigation')[0] || {};
      return {
        finalUrl: location.href,
        title: document.title || '',
        renderedText: ((document.body && document.body.innerText) || '').slice(0, 60000),
        timings: { ttfbMs: Math.max(0, Math.round((nav.responseStart || 0) - (nav.startTime || 0))), loadMs: Math.round(nav.loadEventEnd || performance.now()), dclMs: Math.round(nav.domContentLoadedEventEnd || 0) },
        images: (() => { const imgs = Array.from(document.querySelectorAll('img')); return { total: imgs.length, broken: imgs.filter(i => i.complete && i.naturalWidth === 0).length, missingDims: imgs.filter(i => !i.getAttribute('width') || !i.getAttribute('height')).length }; })(),
        hasForm: document.querySelectorAll('form').length > 0,
        hasCalculator: /estimat|calculator|calculate|instant quote/i.test(document.documentElement.outerHTML) || document.querySelectorAll('input[type=range]').length > 0,
      };
    })()`).catch(() => ({}));

    if (shots && outDir) {
      try {
        const s = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "desktop_fold.png"), Buffer.from(s.data, "base64"));
        shotsOut.desktopFold = "desktop_fold.png";
      } catch {}
    }

    // Mobile pass
    let mobile = {};
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await cdp.send("Emulation.setUserAgentOverride", { userAgent: MOBILE_UA });
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      await sleep(900);
      mobile = await evalJs(`(() => {
        const vw = window.innerWidth;
        const de = document.documentElement;
        const overflowPx = Math.max(0, Math.round(Math.max(de.scrollWidth, document.body ? document.body.scrollWidth : 0) - vw));
        const cssPath = (el) => {
          if (!el || el.nodeType !== 1) return '';
          if (el.id) return '#' + el.id;
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && parts.length < 5 && cur !== document.body) {
            let sel = cur.tagName.toLowerCase();
            if (cur.id) { sel = '#' + cur.id; parts.unshift(sel); break; }
            const cls = (cur.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
            if (cls.length) sel += '.' + cls.join('.');
            const parent = cur.parentElement;
            if (parent) { const sibs = Array.from(parent.children).filter(c => c.tagName === cur.tagName); if (sibs.length > 1) sel += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')'; }
            parts.unshift(sel);
            cur = cur.parentElement;
          }
          return parts.join(' > ');
        };
        const overflowers = [];
        if (overflowPx > 1) {
          const all = Array.from(document.querySelectorAll('body *'));
          for (const el of all) {
            const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) continue;
            if (r.right > vw + 1 || r.left < -1) {
              // keep the deepest/leaf-most offenders with meaningful size
              overflowers.push({ selector: cssPath(el), right: Math.round(r.right), left: Math.round(r.left), width: Math.round(r.width), text: (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 60) });
            }
          }
        }
        const overflowSorted = overflowers
          .filter(o => o.width >= 24)
          .sort((a, b) => Math.max(b.right - vw, -b.left) - Math.max(a.right - vw, -a.left))
          .slice(0, 8);
        const tapTargets = [];
        for (const el of Array.from(document.querySelectorAll('a[href], button, input[type=submit], input[type=button], [role=button]'))) {
          const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
          if (r.width < 44 || r.height < 44) tapTargets.push({ selector: cssPath(el), width: Math.round(r.width), height: Math.round(r.height), text: ((el.innerText || el.value || el.getAttribute('aria-label') || '')).trim().slice(0, 40) });
        }
        // contrast heuristic on visible text elements (incomplete text-node wrapping, flags obvious failures only)
        const parseColor = (c) => { const m = c && c.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null; };
        const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
        const bgOf = (el) => { let cur = el; while (cur && cur.nodeType === 1) { const c = parseColor(getComputedStyle(cur).backgroundColor); if (c && c.a > 0.05) return c; cur = cur.parentElement; } return { r: 255, g: 255, b: 255, a: 1 }; };
        const contrast = [];
        for (const el of Array.from(document.querySelectorAll('p, a, button, li, h1, h2, h3, span')).slice(0, 250)) {
          const r = el.getBoundingClientRect(); if (r.width < 4 || r.height < 4) continue;
          const txt = (el.innerText || '').trim(); if (!txt) continue;
          const cs = getComputedStyle(el); const fg = parseColor(cs.color); if (!fg) continue;
          const bg = bgOf(el); const l1 = lum(fg), l2 = lum(bg); const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          const size = parseFloat(cs.fontSize) || 16; const bold = (parseInt(cs.fontWeight, 10) || 400) >= 700;
          const large = size >= 24 || (bold && size >= 18.66);
          const need = large ? 3 : 4.5;
          if (ratio < need && cs.opacity !== '0') contrast.push({ selector: cssPath(el), ratio: Math.round(ratio * 100) / 100, need, fontSize: Math.round(size), text: txt.slice(0, 50) });
        }
        // fold CTA
        const ctaRe = /book|quote|call|start|get|buy|schedule|free|demo|contact|estimate|order|shop|calculat|size|save|try|reserve|apply|sign.?up|subscribe/i;
        let foldCta = null;
        for (const el of Array.from(document.querySelectorAll('a, button, input[type=submit]'))) {
          const r = el.getBoundingClientRect(); if (r.width < 40 || r.height < 24 || r.top >= 844 || r.bottom <= 0) continue;
          const label = ((el.innerText || el.value || '') + ' ' + (el.getAttribute('href') || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
          if (ctaRe.test(label) || (el.getAttribute('href') || '').startsWith('tel:')) { foldCta = (el.innerText || el.value || '').trim().slice(0, 60); break; }
        }
        return {
          overflowPx, docHeightPx: Math.round(de.scrollHeight),
          overflowSelectors: overflowSorted,
          tapTargetCount: tapTargets.length, tapTargets: tapTargets.slice(0, 10),
          contrastCount: contrast.length, contrastSamples: contrast.slice(0, 8),
          foldCtaFound: !!foldCta, foldCtaText: foldCta || '',
        };
      })()`).catch(() => ({}));
    } catch (e) { mobile = { error: String(e.message || e) }; }

    if (shots && outDir) {
      try {
        const s = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "mobile_fold.png"), Buffer.from(s.data, "base64"));
        shotsOut.mobileFold = "mobile_fold.png";
      } catch {}
    }

    return {
      ok: true,
      httpStatus: docStatus || 0,
      finalUrl: desktop.finalUrl || url,
      renderedText: desktop.renderedText || "",
      timings: desktop.timings || {},
      images: desktop.images || {},
      hasForm: !!desktop.hasForm,
      hasCalculator: !!desktop.hasCalculator,
      mobile,
      network: { requests: net.requests, failed: net.failed, transferKB: Math.round(net.bytes / 1024), thirdPartyHosts: Object.entries(net.thirdPartyHosts).sort((a, b) => b[1] - a[1]).slice(0, 20), urls: net.urls.slice(0, 120) },
      consoleErrors: consoleErrors.slice(0, 20),
      screenshots: shotsOut,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    cleanup();
  }
}
