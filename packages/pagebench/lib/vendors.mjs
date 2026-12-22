/**
 * PageBench vendor signature database.
 * Attribution is signature-based: domains and script-URL patterns observed in the
 * page HTML or network waterfall. It is deliberately conservative — a vendor is only
 * reported when a known host or asset path matches, never guessed from page copy.
 * Categories drive the "what is this costing you?" guidance in reports.
 */
export const VENDORS = [
  // Platforms / CDNs
  { vendor: "Shopify", category: "platform", domains: ["cdn.shopify.com", "shopifycloud", "myshopify.com"], note: "Storefront platform assets (theme JS/CSS, shop-js)." },
  { vendor: "Shop Pay", category: "payment", domains: ["shop.app"], note: "Shop Pay accelerated checkout." },
  { vendor: "BigCommerce", category: "platform", domains: ["bigcommerce.com", "cdn11.bigcommerce.com"] },
  { vendor: "WooCommerce", category: "platform", patterns: ["woocommerce"] },
  { vendor: "WordPress", category: "platform", patterns: ["/wp-content/", "/wp-includes/"] },
  { vendor: "Squarespace", category: "platform", domains: ["static1.squarespace.com", "squarespace.com"] },
  { vendor: "Wix", category: "platform", domains: ["parastorage.com", "wixstatic.com"] },
  { vendor: "Webflow", category: "platform", domains: ["website-files.com", "webflow.com"] },

  // Tag managers / analytics
  { vendor: "Google Tag Manager", category: "analytics", domains: ["googletagmanager.com"], patterns: ["gtm.js", "gtag/js"], note: "Container that can load many other tags; audit what fires inside." },
  { vendor: "Google Analytics 4", category: "analytics", domains: ["google-analytics.com"], patterns: ["gtag/js?id=G-", "gtag('config', 'G-"] },
  { vendor: "Segment", category: "analytics", domains: ["cdn.segment.com", "api.segment.io"] },
  { vendor: "PostHog", category: "analytics", domains: ["posthog.com", "i.posthog.com", "us.i.posthog.com", "eu.i.posthog.com"] },
  { vendor: "Mixpanel", category: "analytics", domains: ["cdn.mixpanel.com", "api-js.mixpanel.com"] },
  { vendor: "Amplitude", category: "analytics", domains: ["cdn.amplitude.com", "api.amplitude.com"] },
  { vendor: "Heap", category: "analytics", domains: ["heapanalytics.com"] },
  { vendor: "Adobe Analytics", category: "analytics", domains: ["omtrdc.net", "2o7.net", "adobedtm.com"] },
  { vendor: "Plausible", category: "analytics", domains: ["plausible.io"] },
  { vendor: "Fathom", category: "analytics", domains: ["usefathom.com", "cdn.usefathom.com"] },

  // Session replay / heatmaps
  { vendor: "Microsoft Clarity", category: "heatmaps", domains: ["clarity.ms"] },
  { vendor: "Hotjar", category: "heatmaps", domains: ["static.hotjar.com", "script.hotjar.com", "in.hotjar.com"] },
  { vendor: "FullStory", category: "heatmaps", domains: ["fullstory.com", "edge.fullstory.com"] },
  { vendor: "Lucky Orange", category: "heatmaps", domains: ["luckyorange.com", "cdn.luckyorange.com"] },
  { vendor: "Mouseflow", category: "heatmaps", domains: ["cdn.mouseflow.com"] },
  { vendor: "Crazy Egg", category: "heatmaps", domains: ["script.crazyegg.com", "crazyegg.com"] },

  // Ads / pixels
  { vendor: "Meta Pixel", category: "ads", domains: ["connect.facebook.net", "facebook.com/tr", "facebook.net"], patterns: ["fbevents.js"], note: "Meta advertising pixel and Conversions API browser events." },
  { vendor: "TikTok Pixel", category: "ads", domains: ["analytics.tiktok.com", "business-api.tiktok.com"] },
  { vendor: "Pinterest Tag", category: "ads", domains: ["ct.pinterest.com", "s.pinimg.com/ct"] },
  { vendor: "Snap Pixel", category: "ads", domains: ["sc-static.net", "tr.snapchat.com"], patterns: ["scevent.min.js"] },
  { vendor: "LinkedIn Insight", category: "ads", domains: ["snap.licdn.com", "px.ads.linkedin.com"] },
  { vendor: "Reddit Pixel", category: "ads", domains: ["redditstatic.com", "alb.reddit.com"], patterns: ["ads/pixel.js"] },
  { vendor: "Google Ads", category: "ads", domains: ["googleadservices.com", "googlesyndication.com", "doubleclick.net"], patterns: ["AW-", "conversion.js"] },
  { vendor: "Microsoft Ads UET", category: "ads", domains: ["bat.bing.com", "uetq"] },
  { vendor: "Criteo", category: "ads", domains: ["static.criteo.net", "dis.criteo.com"] },
  { vendor: "Taboola", category: "ads", domains: ["cdn.taboola.com", "trc.taboola.com"] },

  // Support / chat
  { vendor: "Intercom", category: "support", domains: ["widget.intercom.io", "intercomcdn.com", "intercom.io", "intercomassets.com"] },
  { vendor: "Gorgias", category: "support", domains: ["gorgias.chat", "config.gorgias.help", "gorgias.help"] },
  { vendor: "Tidio", category: "support", domains: ["code.tidio.co", "tidio.co"] },
  { vendor: "Zendesk Chat", category: "support", domains: ["static.zdassets.com", "ekr.zdassets.com", "zopim.com", "zdassets.com"] },
  { vendor: "LiveChat", category: "support", domains: ["cdn.livechatinc.com", "secure.livechatinc.com"] },
  { vendor: "Crisp", category: "support", domains: ["client.crisp.chat"] },
  { vendor: "Tawk.to", category: "support", domains: ["embed.tawk.to"] },
  { vendor: "Freshchat", category: "support", domains: ["wchat.freshchat.com", "freshchat.com"] },
  { vendor: "Drift", category: "support", domains: ["js.driftt.com", "drift.com"] },
  { vendor: "HubSpot", category: "marketing", domains: ["js.hs-scripts.com", "js.hsforms.net", "forms.hubspot.com", "js.hubspot.com", "hs-analytics.net", "hubspot.com"] },
  { vendor: "Kustomer", category: "support", domains: ["cdn.kustomerapp.com"] },
  { vendor: "Help Scout", category: "support", domains: ["beacon-v2.helpscout.net", "helpscout.net"] },

  // Email/SMS marketing
  { vendor: "Klaviyo", category: "marketing", domains: ["static.klaviyo.com", "klaviyo.js", "klaviyo.com"] },
  { vendor: "Mailchimp", category: "marketing", domains: ["chimpstatic.com", "mailchimp.com"] },
  { vendor: "Attentive", category: "marketing", domains: ["attentivemobile.com", "cdn.attentivemobile.com"] },
  { vendor: "Postscript", category: "marketing", domains: ["postscript.io", "cdn.postscript.io"] },
  { vendor: "Omnisend", category: "marketing", domains: ["omnisrc.com", "omnisend.com"] },
  { vendor: "SMSBump", category: "marketing", domains: ["smsbump.com"] },
  { vendor: "ManyChat", category: "marketing", domains: ["manychat.com", "widget.manychat.com"] },

  // Reviews / UGC
  { vendor: "Judge.me", category: "reviews", domains: ["judge.me", "cdn.judge.me"] },
  { vendor: "Yotpo", category: "reviews", domains: ["yotpo.com", "staticw2.yotpo.com", "cdn-widgetsrepository.yotpo.com"] },
  { vendor: "Okendo", category: "reviews", domains: ["okendo.io", "cdn.okendo.io"] },
  { vendor: "Stamped.io", category: "reviews", domains: ["stamped.io", "cdn.stamped.io"] },
  { vendor: "Loox", category: "reviews", domains: ["loox.io", "static.loox.io"] },
  { vendor: "Trustpilot", category: "reviews", domains: ["trustpilot.com", "widget.trustpilot.com"] },
  { vendor: "Bazaarvoice", category: "reviews", domains: ["bazaarvoice.com", "apps.bazaarvoice.com"] },
  { vendor: "PowerReviews", category: "reviews", domains: ["powerreviews.com"] },

  // Loyalty / subscriptions / retention
  { vendor: "Smile.io", category: "loyalty", domains: ["smile.io", "cdn.smile.io"] },
  { vendor: "LoyaltyLion", category: "loyalty", domains: ["loyaltylion.com", "cdn.loyaltylion.net"] },
  { vendor: "Recharge", category: "subscriptions", domains: ["rechargeapps.com", "cdn.rechargeapps.com", "rechargepayments.com"] },
  { vendor: "Skio", category: "subscriptions", domains: ["skio.com", "cdn.skio.com"] },
  { vendor: "Loop Returns", category: "returns", domains: ["loopreturns.com", "cdn.loopreturns.com"] },
  { vendor: "AfterShip", category: "shipping", domains: ["aftership.com", "cdn.aftership.com"] },
  { vendor: "Route", category: "shipping", domains: ["route.com", "cdn.route.com"] },

  // Payments / BNPL
  { vendor: "Klarna", category: "payment", domains: ["klarna.com", "x.klarnacdn.net", "klarnacdn.net"] },
  { vendor: "Afterpay / Clearpay", category: "payment", domains: ["afterpay.com", "portal.afterpay.com"] },
  { vendor: "Affirm", category: "payment", domains: ["affirm.com", "cdn-assets.affirm.com"] },
  { vendor: "Sezzle", category: "payment", domains: ["sezzle.com", "widget.sezzle.com"] },
  { vendor: "PayPal", category: "payment", domains: ["paypal.com", "paypalobjects.com"] },
  { vendor: "Stripe", category: "payment", domains: ["js.stripe.com", "stripe.com"] },

  // Search / merchandising / personalization
  { vendor: "Algolia", category: "merchandising", domains: ["algolia.net", "algolianet.com", "cdn.jsdelivr.net/npm/algoliasearch"] },
  { vendor: "Searchanise", category: "merchandising", domains: ["searchanise.com", "snsearch.com"] },
  { vendor: "Nosto", category: "personalization", domains: ["nosto.com", "cdn.nosto.com"] },
  { vendor: "Rebuy", category: "personalization", domains: ["rebuyengine.com", "cdn.rebuyengine.com"] },
  { vendor: "Privy", category: "marketing", domains: ["privy.com", "cdn.privy.com"] },
  { vendor: "Justuno", category: "marketing", domains: ["justuno.com", "cdn.justuno.com"] },
  { vendor: "Optimizely", category: "experimentation", domains: ["optimizely.com", "cdn.optimizely.com"] },
  { vendor: "VWO", category: "experimentation", domains: ["visualwebsiteoptimizer.com", "vwo.com", "dev.visualwebsiteoptimizer.com"] },

  // Consent
  { vendor: "OneTrust", category: "consent", domains: ["cookielaw.org", "onetrust.com", "cdn.cookielaw.org"] },
  { vendor: "Cookiebot", category: "consent", domains: ["cookiebot.com", "consent.cookiebot.com"] },
  { vendor: "Osano", category: "consent", domains: ["osano.com", "cmp.osano.com"] },
  { vendor: "Termly", category: "consent", domains: ["termly.io", "app.termly.io"] },

  // Error monitoring / RUM
  { vendor: "Sentry", category: "observability", domains: ["sentry-cdn.com", "browser.sentry-cdn.com", "ingest.sentry.io"] },
  { vendor: "New Relic", category: "observability", domains: ["js-agent.newrelic.com", "bam.nr-data.net", "nr-data.net"] },
  { vendor: "Datadog RUM", category: "observability", domains: ["browser-intake-datadoghq.com", "datadoghq.com"] },
  { vendor: "Cloudflare Insights", category: "observability", domains: ["cloudflareinsights.com", "static.cloudflareinsights.com"] },

  // Media / forms / scheduling / CDNs
  { vendor: "Wistia", category: "media", domains: ["fast.wistia.com", "wistia.com", "wistia.net"] },
  { vendor: "Vimeo", category: "media", domains: ["player.vimeo.com", "vimeo.com"] },
  { vendor: "YouTube Embed", category: "media", domains: ["youtube.com", "youtube-nocookie.com", "ytimg.com"] },
  { vendor: "Typeform", category: "forms", domains: ["typeform.com", "embed.typeform.com"] },
  { vendor: "Calendly", category: "scheduling", domains: ["calendly.com", "assets.calendly.com"] },
  { vendor: "Google Fonts", category: "cdn", domains: ["fonts.googleapis.com", "fonts.gstatic.com"] },
  { vendor: "jsDelivr", category: "cdn", domains: ["cdn.jsdelivr.net"] },
  { vendor: "Unpkg", category: "cdn", domains: ["unpkg.com"] },
  { vendor: "cdnjs", category: "cdn", domains: ["cdnjs.cloudflare.com"] },
];

const HOST_INDEX = [];
for (const v of VENDORS) {
  for (const d of v.domains || []) HOST_INDEX.push({ ...v, token: d.toLowerCase() });
}
const PATTERN_INDEX = [];
for (const v of VENDORS) {
  for (const p of v.patterns || []) PATTERN_INDEX.push({ ...v, token: p.toLowerCase() });
}

/** Return the vendor entry for a URL or inline script text, or null. */
export function matchVendor(text) {
  if (!text) return null;
  const s = String(text).toLowerCase();
  // 1) host/domain tokens (longest token first so cdn.jsdelivr.net/npm/algolia wins over jsdelivr)
  let best = null;
  for (const h of HOST_INDEX) {
    if (s.includes(h.token) && (!best || h.token.length > best.token.length)) best = h;
  }
  if (best) return best;
  // 2) known asset path patterns
  for (const p of PATTERN_INDEX) if (s.includes(p.token)) return p;
  return null;
}

// Shopify's own storefront runtime/CDN files are the platform, not a third-party app tag.
// Stores serve the same runtime from their custom domain under /cdn/shopifycloud/ (observed on
// allbirds.com), so match the path on any host. Merchant-uploaded /s/files/ assets (theme JS,
// app files) are the store's own code, not a named vendor either. App extensions under
// cdn.shopify.com/extensions/ are deliberately NOT excluded: those are installed third-party apps.
const SHOPIFY_CORE_RE = /(?:\/cdn\/shopifycloud\/|cdn\.shopify\.com\/shopifycloud\/|cdn\.shopify\.com\/storefront\/|cdn\.shopify\.com\/s\/files\/|trekkie|shop_events_listener|monorail-edge\.shopifysvc\.com|\/assets\/theme(?:[.\-_]|$))/i;

/** True for platform-owned core assets (currently Shopify theme/runtime) that should not be flagged as app bloat. */
export function isPlatformCoreAsset(url) {
  return SHOPIFY_CORE_RE.test(String(url || ""));
}

/**
 * Attribute external script/link URLs (and inline script bodies) to vendors.
 * Returns per-vendor aggregates and unmatched third-party hosts.
 */
export function attributeVendors({ scripts = [], requests = [] } = {}) {
  const map = new Map();
  const add = (v, kind, detail) => {
    if (!v) return;
    const cur = map.get(v.vendor) || { vendor: v.vendor, category: v.category, note: v.note || "", hits: { scripts: 0, requests: 0, inline: 0 }, details: [] };
    cur.hits[kind] = (cur.hits[kind] || 0) + 1;
    if (detail && cur.details.length < 5) cur.details.push(detail.slice(0, 160));
    map.set(v.vendor, cur);
  };
  for (const s of scripts) {
    if (!s.inline && isPlatformCoreAsset(s.src)) continue;
    const v = matchVendor(s.src || s.code || "");
    if (v) add(v, s.inline ? "inline" : "scripts", s.src || (s.code || "").slice(0, 120));
  }
  for (const r of requests) {
    const v = matchVendor(r.url || r);
    if (v) add(v, "requests", r.url || r);
  }
  return [...map.values()].sort((a, b) => (b.hits.requests + b.hits.scripts + b.hits.inline) - (a.hits.requests + a.hits.scripts + a.hits.inline));
}

export function vendorDomains() {
  return [...new Set(VENDORS.flatMap((v) => v.domains || []))];
}
