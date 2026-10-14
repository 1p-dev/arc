---
name: seo-technical-auditor
parent: seo-core
description: "Technical SEO field notes: crawl/index diagnosis, JS rendering, Core Web Vitals thresholds, crawl-budget + canonical/redirect traps pros actually hit."
metadata: {"player-one": {"emoji": "🔧", "always": false}}
disable-model-invocation: true
---

# Technical SEO — what actually moves the needle

seo-core owns the evidence loop, cannibalisation gate, intent, and order of operations. Don't repeat it. This is technical-only field experience: the numbers and traps a general audit gets wrong.

## Core Web Vitals (the numbers people get wrong)
- "Good" = **75th percentile of real users** (CrUX field data), NOT a Lighthouse lab score. Pages pass/fail on field data; lab is only for diagnosis. Green Lighthouse + red CrUX = fails.
- LCP ≤ 2.5s, **INP ≤ 200ms** (needs-improvement 200–500, poor >500), CLS ≤ 0.1. INP replaced FID (12 Mar 2024). INP = input delay + processing time + presentation delay across *every* interaction (click/tap/key only — scroll, hover, zoom don't count). Reported value drops the single worst interaction per 50, then takes p75 — so a site can't game it with one good click; a sustained slow handler governs.
- LCP win order: `fetchpriority="high"` + preload the LCP image, kill render-blocking CSS/font swaps. **Lazy-loading the LCP image is the #1 self-inflicted LCP regression.**
- CLS accrues across the *session window*, not just load — late cookie banners, ads, and web-font FOIT/FOUT spike it after the user thinks the page settled.

## Crawl & index diagnosis
- `noindex` + robots.txt `Disallow` together = the noindex is **never read** (can't crawl to see it), so the URL can stay indexed forever. To deindex: *allow* the crawl, serve `noindex`.
- "Discovered – currently not indexed" = Google won't even crawl it (crawl-budget/quality pre-judgement on URL pattern). "Crawled – currently not indexed" = it crawled and *chose* to drop it (thin/dup/quality). Different fixes.
- Soft 404s (200 status on empty/"no results" pages) waste crawl and dilute quality — return real 404/410. GSC now under-reports them; previously-flagged URLs scatter into "crawled-not-indexed", "discovered", or worse, *get indexed* and drag site quality. Inspect them individually.
- A canonical is a **hint**, not a directive — Google ignores it if the target differs materially, redirects, is noindexed, or differs in language. Keep self-referencing canonicals on every indexable URL anyway.

## JS rendering (the 2025/26 gotchas)
- Two waves: crawl raw HTML, then queue for the Web Rendering Service (headless Chromium) — median ~5s, p99 hours-to-days. Critical content, canonical, and internal links must be in the **initial HTML** (SSR/prerender), not client-injected.
- **A non-200 status or a `noindex` in the initial HTML can make Google skip rendering entirely** — so JS meant to *remove* that noindex (or hydrate content) never runs. Never ship noindex in source you intend JS to lift.
- Native `loading="lazy"` keeps `src` in the HTML (crawlable); JS-driven lazy-load hides images from Googlebot. Diff server HTML vs post-hydration DOM — hydration that *strips* content is a silent ranking killer.
- AI crawlers (GPTBot, PerplexityBot, OAI-SearchBot) largely **don't render JS** — JS-only content is invisible to them. Test parity by fetching as those UAs, not just Googlebot.
- Diagnose with URL Inspection "rendered HTML" + live crawl, never "view source." robots.txt-blocked JS/CSS bundles break rendering invisibly.

## Crawl budget, redirects, pagination
- Crawl budget only matters at **>1M pages (weekly change)** or **>10k pages (daily change)** — below that, don't waste effort on it; fix quality/indexation instead.
- Where budget actually bleeds: faceted nav (Illyes: ~50% of overcrawl reports) + action/filter params (~25%). **Block these in robots.txt, not `noindex`** — noindex still costs a full crawl every time, then drops it. robots.txt is the real waste-cut.
- Faster server response *raises* crawl rate; errors/slowdowns throttle it. Log files are ground truth for what Googlebot actually fetches (vs GSC aggregates) — hunt the param/faceted permutations there.
- One redirect hop max — chains leak signal and cycles. 302s left for months act like 301s but still waste crawls; fix the source link.
- `rel=prev/next` is dead (unsupported since 2019). Paginated series: each page self-canonicals; do **not** canonical page 2+ to page 1 (de-indexes deep items). Link deep items from elsewhere too.
- Quiet rank-tankers: canonical → redirected/404 URL, hreflang clusters missing return tags, sitemaps listing noindexed/redirected URLs, `Vary: User-Agent` cloaking mismatches.

## Won't do
Won't chase green Lighthouse while CrUX is red; won't recommend changes without a before/after field-data + GSC index-coverage delta; won't touch content/keyword strategy (other specialists).

Go deeper: web.dev/articles/inp (INP measurement + thresholds); developers.google.com/crawling/docs/crawl-budget (robots.txt vs noindex, size thresholds).
