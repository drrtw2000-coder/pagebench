# PageBench

Zero-dependency web performance, script-bloat, and **AI-search readiness (GEO)** diagnostic engine — CLI + MCP server + white-label HTML reports + copy-ready fix patches.

Built for agencies, CRO/SEO consultants, and store/SaaS owners who need a real technical teardown in seconds and a client-ready deliverable in one command. No Puppeteer, no Lighthouse install, no cloud account.

## Quick start

```bash
# Full audit: raw fetch + deep local Chrome pass -> JSON, Markdown, HTML report + screenshots
npx pagebench https://example.com --out=audits/example

# Fast raw-HTML mode (no Chrome needed)
npx pagebench https://example.com --no-deep

# CI gate: compact summary, exit 1 on score/finding regressions, no files written
npx pagebench https://example.com --no-deep --ci --min-score 80 --fail-on-high

# White-label client report (Pro)
npx pagebench https://client.com --brand="Northstar CRO" --brand-color="#1d4ed8" --logo=https://northstar.example/logo.svg --white-label --export-patches

# Competitor matrix (Free: 2 URLs · Founder: 5 · Agency: 20)
npx pagebench compare https://client.com https://comp1.com

# Batch site audit: sitemap or URL list -> one consolidated site report (Free: 3 pages · Founder: 10 · Agency: 20)
npx pagebench audit --sitemap https://client.com/sitemap.xml --max-pages 20 --brand="Northstar CRO" --white-label
npx pagebench audit --urls ./urls.txt --ci --min-score 70 --fail-on-high

# Before/after proof: diff two saved report.json files (free CI gate; white-label Pro)
npx pagebench diff ./before/report.json ./after/report.json --out=./client-proof --brand="Northstar CRO" --white-label
npx pagebench diff ./before/report.json ./after/report.json --ci --fail-on-drop 5 --fail-on-new-high

# Re-render a saved report.json
npx pagebench report audits/example/report.json --brand="Northstar CRO" --white-label
```

From a source checkout, replace `npx pagebench` with `node packages/pagebench/bin/pagebench.mjs`. Requires Node >= 22 (the deep pass uses Node's built-in `WebSocket` to talk CDP — no Puppeteer). Deep mode uses an installed Chrome or Edge (`CHROME_PATH` overrides discovery).

## CI gate (free)

Put a page on the bench in CI and fail the build when it regresses:

```bash
npx pagebench https://preview.example.com --ci --min-score 80 --fail-on-high
```

```text
PageBench CI | https://preview.example.com/ | Score: 87/100 (A) | Findings: H:0 M:2 L:3 | Vendors: 4
GATE PASSED (--min-score 80, --fail-on-high)
```

| Flag | Meaning |
| --- | --- |
| `--ci` | Compact two-line summary on stdout; no files written unless `--out=<dir>` is passed |
| `--min-score=<0-100>` | Fail when the overall score is below N |
| `--fail-on-high` | Fail on any high-severity finding |
| `--fail-on-medium` | Fail on any high **or** medium finding |
| `--fail-on-low` | Fail on any high, medium or low finding |
| `--json` | With `--ci`: print one JSON object `{ passed, score, grade, counts, thresholds, reasons, url, report }` to stdout. Without `--ci`: print the report JSON |
| `--out=<dir>` / `--out-dir=<dir>` | Also write `report.json`, `report.md`, `report.html` and annotate line 1 with the final URL |

**Exit codes:** `0` scan + gate passed · `1` scan succeeded but a gate threshold failed · `2` operational error (unknown flag, bad `--min-score`, unreachable URL).

Severity counts are deduplicated across all report sections (GEO, scripts, meta, deep browser pass). Progress and warnings go to stderr, so `stdout` stays pipeable.

GitHub Actions — copy-paste step (deep pass on `ubuntu-latest`, or add `--no-deep` for a fast raw check):

```yaml
- name: Audit the preview URL
  run: npx -y pagebench@0.1.0 "${{ env.PREVIEW_URL }}" --ci --min-score 80 --fail-on-high --out=./pagebench-artifacts

- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: pagebench-report
    path: pagebench-artifacts
```

Or use the composite Action in this repo (`.github/workflows` users: `uses: <owner>/pagebench@v1`):

```yaml
- uses: <owner>/pagebench@v1
  with:
    url: ${{ env.PREVIEW_URL }}
    min-score: "80"
    fail-on: high      # high | medium | low | none
    raw: "false"       # "true" = fast raw-HTML mode, no Chrome
    out-dir: pagebench-report
```

The Action runs the CLI, enforces the gate, writes `report.md` to the job summary, and uploads nothing on its own — add `actions/upload-artifact` if you want the HTML report kept.

## Batch site audit (Pro)

Audit a whole site into **one consolidated, client-ready report** — site health, worst pages first, recurring issues, template clusters and an AI-crawler coverage matrix:

```bash
# Sitemap URL or local .xml file (sitemap indexes: up to 3 child sitemaps)
npx pagebench audit --sitemap https://client.com/sitemap.xml --max-pages 20 \
  --brand="Northstar CRO" --white-label --out=./client-audit

# Plain URL list: .txt (one URL per line, # comments) or .json string array
npx pagebench audit --urls ./urls.txt --max-pages 10

# Batch CI gate: every audited page must pass (exit 0 all pass · 1 any page fails/errors · 2 error)
npx pagebench audit --urls ./urls.txt --ci --min-score 75 --fail-on-high --fail-on-medium

# Slower per-page browser pass on small lists (batch defaults to raw HTML)
npx pagebench audit --urls ./key-pages.txt --deep --max-pages 5
```

| Flag | Meaning |
| --- | --- |
| `--sitemap=<url\|file>` | Sitemap URL or local `.xml`. Same-host URLs only; follows up to 3 child sitemaps of a sitemap index (one level). `.xml.gz` is not supported — use `--urls`. |
| `--urls=<file>` | `.txt` (one URL per line, blank lines and `#` comments ignored) or `.json` array of URL strings. Explicit lists may span hosts. |
| `--max-pages=<N>` | Pages to audit. Default and ceiling: **Free 3 · Founder 10 · Agency 20**. Over the tier cap: warns and clamps (exit 2 with `--strict-license`). |
| `--delay=<ms>` | Pause between page fetches. Default `300`, minimum `100`; requests are always sequential (concurrency 1). |
| `--deep` | Run the headless-Chrome pass on each page too. Batch defaults to the fast raw-HTML pass. |
| `--out-dir=<dir>` | Output directory (default `./pagebench-batch`). With `--ci` no files are written unless `--out` is given. |

**Politeness & sampling.** `robots.txt` and `llms.txt` are fetched **once per origin** and reused for every page. Sitemap URLs are cleaned before auditing: same-host only, `#hash` stripped, non-HTML assets (images, PDF, CSS, JS, archives, media) removed, trailing-slash duplicates collapsed, `robots.txt`-disallowed paths skipped (our `PageBenchBot` group, else `*`), then sampled **round-robin across first-path-segment clusters** (`/products/*`, `/blog/*`, `/`) so a capped run still reflects the whole site. Skipped URLs are counted and listed in the report.

**Consolidated outputs** (`batch-report.html`, `batch-report.md`, `batch-report.json`):

- Executive summary: average/worst score, pages audited/skipped, unique third-party vendors site-wide
- **AI-crawler & GEO coverage**: per-origin robots.txt policy for 14 AI crawlers (explicit vs wildcard), llms.txt validation, and a per-page matrix (score, words, JSON-LD types, canonical, top fix)
- **What to fix first**: recurring findings grouped across pages, ranked by severity and share of pages affected
- **Template clusters**: average/worst score and top recurring issue per path cluster — fix one template, heal every URL in it
- **Worst pages first**: lowest-scoring pages with their top two concrete fixes

Honest limits: raw mode measures server HTML, not rendered layout or Core Web Vitals (pass `--deep` for the browser pass); batch never claims pixel or mobile-overflow accuracy unless `--deep` ran.

## Before/after diff (free CLI + CI gate)

Prove a fix worked. Compare two saved `report.json` files and get a regression report — score deltas, findings resolved vs. new, vendor and script-bloat changes, AI-crawler/llms.txt/JSON-LD/SSR changes, and a Before/After proof report you can hand to a client:

```bash
# Scan before, ship the fixes, scan after (same flags), then diff
npx pagebench https://client.com --out=./before
npx pagebench https://client.com --out=./after
npx pagebench diff ./before/report.json ./after/report.json --brand="Northstar CRO" --white-label

# CI regression gate: fail the PR when the score drops or new issues appear
npx pagebench diff ./before/report.json ./after/report.json --ci --fail-on-drop 5 --fail-on-new-high --fail-on-new-medium
```

| Flag | Meaning |
| --- | --- |
| `--fail-on-drop=<N>` | Fail when the overall score drops. `N=0`: any drop fails; `N>0`: a drop of at least N points fails. |
| `--fail-on-new-high` | Fail on any new **or escalated** high-severity finding. |
| `--fail-on-new-medium` | Fail on any new or escalated high/medium finding. |
| `--out=<dir>` / `--out-dir=<dir>` | Output directory (default `./pagebench-diff`). With `--ci` no files are written unless `--out` is given. |
| `--json` | Print the diff object (including `gate`) to stdout. With `--ci`, stdout is JSON only. |
| `--white-label`, `--brand`, `--brand-color`, `--logo` | White-label Before/After proof report (Pro; same gating as other reports). |

```text
PageBench diff CI | https://client.com/ | 54/100 (D) -> 86/100 (A) | +32 pts | Resolved: 6 | New: 0 | Persisting: 2
GATE PASSED (--fail-on-drop 5, --fail-on-new-high)
```

**Exit codes:** `0` no threshold breached (or no thresholds configured — an informational diff) · `1` gate breached · `2` missing/invalid input, batch JSON passed instead of a page report, or a bad flag. A URL or raw-vs-deep mode mismatch between the two scans is reported as a warning, not a failure.

**How findings are matched.** Findings keep their section (`geo`, `meta`, `scripts`, `deep`) and are keyed by a template where numbers, quoted values, URLs, plural forms and the variable detail after `:` collapse. `"7 image(s) missing alt text."` → `"1 image(s) missing alt text."` is one *persisting* finding, not a phantom resolved + added pair. A severity change stays persisting and is flagged `escalated` (it counts toward `--fail-on-new-high|medium`) or `eased`. Each bucket (`resolved`, `added`, `persisting`) shows the message as actually observed.

**Outputs** (`diff-report.html`, `diff-report.md`, `diff-report.json`): Before/After proof hero with overall grade change and sub-score deltas, **Wins delivered** (resolved) vs. **New regressions** (added + escalated), **Vendor & bloat delta** (vendors removed/added, external scripts, third-party hosts, inline JS), **GEO & meta changes** (per-bot AI-crawler access, llms.txt transition, JSON-LD types/validity, SSR words, title, canonical, H1, images missing dimensions/alt), and **Still open** (persisting findings). Single-page reports only — batch JSON is rejected with a clear message.

## Pro licenses

The CI gate and the engine stay free. A one-time Pro license unlocks the client-facing extras:

| | Free | Founder — $49 one-time | Agency — $79 one-time |
| --- | --- | --- | --- |
| Full engine, CLI, MCP server, CI gate | yes | yes | yes |
| Before/after diff (`pagebench diff`) + regression CI gate | yes | yes | yes |
| JSON + Markdown export | yes | yes | yes |
| `compare` URL cap | 2 | 5 | 20 |
| Batch site audit (`--sitemap` / `--urls`) page cap | 3 | 10 | 20 |
| White-label reports — audit, batch and Before/After diff (`--white-label`, `--brand`, `--brand-color`, `--logo`) | — | yes | yes |
| Copy-ready patch bundle (`--export-patches[=<dir>]`) | — | yes | yes |
| Commercial use on client work | — | yes | yes |

> With `--brand`, the brand name replaces PageBench in every client-facing artifact: `report.html` (logo, footer, patch notes), `report.md`, the exported patch bundle README, and the generator lines inside the `llms.txt` draft and `robots.txt` recommendation. `report.json` stays the raw scan record so you can re-render it later with a different brand.
>
> PageBench is pre-launch: checkout opens once the merchant account is approved. Without a license, Pro flags print a warning to stderr and fall back to the standard PageBench-branded report (`--strict-license` makes them exit 2 instead). Patch content is always present in `report.json` / `report.html`; Pro adds the ready-to-paste file bundle.

**Keys.** Two formats are accepted, resolved in this order: `--license=<key>` → `PAGEBENCH_LICENSE` env → `~/.pagebench/license.json` cache.

- **Offline signed key** — `PB1.<payload>.<Ed25519 signature>`, verified locally. Buyer keys are signed with a private key the operator keeps offline; only the public key ships in `lib/license.mjs`.
- **Merchant-of-record key** (Polar.sh / Dodo Payments) — any other string, validated online against `PAGEBENCH_LICENSE_VALIDATE_URL` (`POST { key, organization_id? }` → `{ valid: true, tier?, expiresAt? }`) and cached for 7 days.

```bash
# Operator setup (once)
pagebench license keygen                      # prints an Ed25519 keypair; paste PUBLIC key into lib/license.mjs, keep PRIVATE key offline
# For each buyer
pagebench license sign --tier=founder --sub=buyer@example.com            # lifetime key (one-time purchase)
pagebench license sign --tier=agency --sub=agency@example.com --days=365 # optional expiry

# Buyer
pagebench license activate <key>              # verify + cache in ~/.pagebench/license.json
pagebench license status [--json]
pagebench license clear
```

Environment: `PAGEBENCH_LICENSE`, `PAGEBENCH_LICENSE_PUBLIC_KEY` (PEM; literal `\n` escapes accepted), `PAGEBENCH_LICENSE_VALIDATE_URL`, `PAGEBENCH_POLAR_ORG_ID` / `PAGEBENCH_LICENSE_ORG_ID`, `PAGEBENCH_LICENSE_CACHE`, `PAGEBENCH_LICENSE_PRIVATE_KEY` (signing only).

This is a compliance check, not DRM: the engine library is MIT open source and the cache is user-editable. It exists to make the paid tier real and convenient, not to fight pirates.

## MCP server

```bash
node packages/pagebench/bin/pagebench-mcp.mjs
```

Add to an MCP client (e.g. Claude Code / Cursor):

```json
{
  "mcpServers": {
    "pagebench": { "command": "npx", "args": ["-y", "-p", "pagebench", "pagebench-mcp"] }
  }
}
```

`pagebench` ships both the `pagebench` CLI and the `pagebench-mcp` stdio server in one npm package, so `npx -y -p pagebench pagebench-mcp` launches the MCP server. From a source checkout use `"command": "node", "args": ["./packages/pagebench/bin/pagebench-mcp.mjs"]` (absolute path) instead.

Tools: `audit_page { url, deep?, include_patches? }`, `compare_pages { urls[], deep? }`, `list_vendors { category? }`, `diagnose_intent { url, intent, license_key? }`.

`diagnose_intent` is the agent-ready kernel (also served by the hosted worker at `POST /api/agent-ready`): it checks whether a page satisfies one intent (`checkout`, `lead_capture`, `booking`, `pricing`, `ai_citation`) and returns up to 3 ranked blockers, a confidence level, and — on a Founder/Agency license — a copy-ready minimal patch under 1 KB plus a sha256 receipt. The free tier returns blockers only. Intents that depend on JS rendering or a browser challenge (`CSR_EMPTY_SHELL`, `WAF_CHALLENGE`) route to the remediation CTA instead of an HTML patch.

The server is free for normal audits (`compare_pages` up to 4 URLs). Start it with `--pro` to raise `compare_pages` to 20 URLs (Pro license use).

## What it checks

| Layer | Checks |
| --- | --- |
| **Vendor & script attribution** | 99 vendor signatures (Klaviyo, Meta Pixel, Judge.me, Yotpo, Intercom, Gorgias, Shopify, Recharge, Klarna, GA4, GTM, ...). Render-blocking head scripts, third-party host count, inline JS bytes, and **overlap alerts** (two review widgets, two chat widgets, etc.) with evidence URLs. |
| **AI-search readiness (GEO)** | `robots.txt` AI crawler access (OAI-SearchBot, ChatGPT-User, PerplexityBot, Claude-User, Google-Extended, GPTBot...), `llms.txt` validation, JSON-LD entity validation (`Product`, `Offer`, `FAQPage`, `LocalBusiness`, `Organization`, `Article`...) with required/recommended fields, SSR raw-vs-rendered word parity. |
| **Meta & basics** | Title/description lengths, single H1, mobile viewport, canonical, Open Graph, lang, image width/height, alt coverage, noindex. |
| **Deep browser pass (CDP)** | Mobile 390×844 horizontal overflow with **exact offending CSS selectors**, tap targets under 44×44, WCAG AA contrast samples, first-screen CTA presence, DOMContentLoaded/load/TTFB timings, network request count + transfer KB + third-party hosts, console errors, broken images, desktop + mobile screenshots. |
| **Copy-ready patches** | `llms.txt` draft, JSON-LD starter blocks from observed content, `robots.txt` recommendation, image width/height and alt checklists. Nothing is auto-applied. |

## Outputs

- `report.json` — complete machine-readable report
- `report.md` — Markdown summary for tickets/PRs/MCP
- `report.html` — self-contained interactive white-label report (tabs, copy buttons, print/PDF ready)
- `desktop_fold.png`, `mobile_fold.png` — screenshots from the deep pass
- `patches/` (Pro, `--export-patches`) — `llms.txt`, `robots-recommendation.txt`, `schema/*.jsonld`, `image-dimensions.md`, `image-alt-text.md`, `README.md`
- `batch-report.html`, `batch-report.md`, `batch-report.json` (batch mode) — consolidated site audit with crawler coverage matrix, template clusters, recurring issues and worst pages
- `diff-report.html`, `diff-report.md`, `diff-report.json` (`diff` mode) — Before/After proof report with resolved vs. new findings, vendor/GEO/meta deltas and CI gate result

## Scoring

- **Overall** = 42% GEO + 33% scripts + 25% meta (raw mode); in deep mode overall = 65% raw overall + 35% deep browser score.
- **GEO** weights: robots 20, llms.txt 12, JSON-LD 28, SSR/text parity 25, meta basics 15.
- **Grades:** A ≥ 85, B ≥ 70, C ≥ 55, D ≥ 40, F below.

Scores are heuristics over observable public evidence; every finding cites what was observed. Attribution is signature-based and deliberately conservative — unmatched vendors are not guessed.

## Honest limits

- Raw mode sees only what the HTML contains (tags injected solely by JS/GTM require deep mode network capture).
- Contrast checks compute solid backgrounds via ancestor walk; gradients/background images are not evaluated.
- Vendor attribution tells you *what is loaded and likely why*; it does not know your contract pricing. Overlap alerts are prompts to verify, not proof of waste.
- Only audits public, unauthenticated pages. Read-only.
- CI findings are deduplicated by severity + message; the gate counts what is in the report, not issues page scripts might create at runtime.
- Batch sampling is deterministic round-robin over first-path-segment clusters, not a random or full crawl: it does not follow `<a href>` links, expand nested sitemap indexes or decompress `.xml.gz` sitemaps (pass `--urls` instead).
- Diff compares individual page reports only (batch JSON is not diffed); findings are matched by normalized template, so a genuinely different issue that shares a template prefix is shown as a persisting finding with its updated wording rather than as a separate new/resolved pair.

## Tests

```bash
cd packages/pagebench && node --test
# 97 tests: analyzer (incl. JSON-LD placeholder tokens), edge/SSRF, license, CI gate, CLI exit codes, batch site audit, before/after diff (incl. info findings never counted as new), Agent-Readiness Index ruleset/snapshot/certificate/badge, agent-ready intent kernel + edge license resolver + MCP diagnose_intent, MCP stdio handshake (local fixture servers and reports)
```

MIT licensed. Layout: `bin/` (CLI + MCP entry points), `lib/` (engine, license, CI, batch, diff, certificate, index, agent-ready and edge-license helpers), `test/` (node:test suites). Programmatic subpath exports: `pagebench/run`, `pagebench/geo`, `pagebench/vendors`, `pagebench/report`, `pagebench/license`, `pagebench/ci`, `pagebench/batch`, `pagebench/diff`, `pagebench/certificate`, `pagebench/index`, `pagebench/agent-ready`, `pagebench/edge-license`.
