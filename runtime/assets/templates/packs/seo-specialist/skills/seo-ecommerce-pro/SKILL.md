---
name: seo-ecommerce-pro
parent: seo-core
description: "Ecommerce SEO at scale: faceted-nav/parameter handling, category vs product indexation, crawl budget on large catalogues, out-of-stock and internal-search decisions."
metadata: {"player-one": {"emoji": "🛒", "always": false}}
disable-model-invocation: true
---

# Ecommerce SEO at scale

seo-core owns the cannibalisation gate, intent match, evidence loop and order of operations. This is catalogue-scale technical strategy only — the things that break at 10k+ URLs, not at 50.

## Faceted navigation & URL parameters
The default failure: every filter combo is a crawlable, indexable URL, so a 5k-product store generates millions of parameter URLs and Google burns crawl budget on near-duplicate facets while real products go unindexed.
- **Decide per facet against demand AND supply (Aleyda Solis's two-gate test).** A facet earns indexation only when it has its own *search demand* AND *stable, non-trivial inventory* (`running shoes / waterproof`, `rose gold wedding rings`). Set a minimum on both. Single high-volume attribute → render as a clean static path with unique H1/intro. Price ranges, sort order, "in stock", colour-on-top-of-three-filters, any multi-select combo → never index. Treat facets as a *portfolio*: a handful of indexed high-demand combos, the long tail blocked.
- **Mechanism, in Google's own order of effectiveness:** robots.txt block (stops the crawl, saves the budget) > `rel=canonical` (only *may* reduce crawl of non-canonicals over time, and is ignored when the facet looks too different) > `nofollow` on every link (fragile — misses one and it leaks). `noindex,follow` still gets crawled every time and long-term noindex decays to nofollow, killing link flow. So: render index-worthy facets as static paths and link to them; block the combinatorial long tail in robots.txt (or render filters via `#fragment`/POST so no crawlable URL exists). Never `noindex` a URL you've also robots-blocked — Google can't read the tag.
- **Two mistakes that cancel each other:** robots-blocking a facet *and* canonicalising it to the parent at the same time — you've buried a facet that had real search volume and told Google to ignore the only signal it could read. Pick one intent per facet and commit.
- **URL hygiene that crawlers actually parse:** use `&` as the parameter separator — commas, semicolons and brackets are hard for crawlers to detect as separators. Keep filter order fixed so `?color=red&size=9` and `?size=9&color=red` resolve identically, and forbid duplicate filters. A zero-result filter combo should return **404**, not a thin "no products" page (that's a soft-404 crawl sink). Canonicals don't save budget — Google must fetch the page to read the canonical.

## Category vs product strategy
- **Categories are the SEO workhorse, not product pages.** Category/facet pages own the high-volume non-brand head and mid-tail ("mens waterproof jackets"); they're stable, accrue links, outlive products (which have short lifecycles) and rank. Product pages win long-tail brand+model+SKU and convert. If a *product* page is ranking for a broad query, that's the signal your facet for that query isn't indexed.
- **Category copy: Mueller's two-sided rule.** A category that's *only* links-to-products can't rank — but a giant SEO article dumped at the bottom confuses the intent signal. Add the answer a good salesperson would give at that stage (fit/quality, key differences, why buy here), e.g. a short Q&A, not a wall of text.
- **Manufacturer descriptions are duplicate content** — thousands of stores carry the identical blurb. Rewrite for products you want to rank; for the long tail lean on reviews/Q&A (unique UGC) and Product schema instead of bespoke copy you'll never finish.
- **Pagination:** `rel=next/prev` is dead. Make every `?page=N` self-canonical and indexable-but-thin, keep all products reachable within a few clicks, and keep a view-all only if it loads fast.

## Crawl budget on large catalogues
Budget matters past ~tens of thousands of URLs or when Googlebot isn't refetching changed pages fast enough (check GSC Crawl Stats + server logs, not guesswork). Diagnostic threshold: if a large share of Googlebot hits are landing on parameter/facet URLs, that log evidence is what justifies the robots block.
- **Fix the denominator first.** The win is removing junk from the crawl set: parameter sprawl, internal-search results, expired/404 chains, soft-404 empty facets, infinite calendar/filter loops. Also stop *internally linking* to non-canonical (tracking-param) URLs — that alone inflates "alternate page, proper canonical" exclusions and wastes crawl.
- **Flatten depth and keep sitemaps honest.** Products buried 6+ clicks deep get crawled rarely — surface bestsellers via hubs and related-product links. XML sitemaps carry only canonical, indexable, 200-only URLs (split by type); a sitemap full of redirects/noindex teaches Google to distrust it.

## Out-of-stock, discontinued & internal search
- **Out-of-stock but returning:** keep the URL live (200) and indexed, surface stock status + alternatives, set Product schema `availability` to `OutOfStock`. Google's Merchant rules now expect the buy button *present but visibly disabled*, not removed. Don't 404/redirect a temporarily-OOS page — you lose rankings you'll want back; Google can soft-404 it if the page looks dead, so keep it useful.
- **Discontinued:** has traffic/links → 301 to the closest equivalent or parent category (never the homepage — that's read as a soft-404). No traffic/links and no real destination → 410. New version exists → 301 to it and drop the old URL from the sitemap.
- **Internal search results: block the path, and know it costs real money.** They're infinite, thin, cannibalise categories, and a spam vector. At scale they dominate the index for nothing (Luke Carthy's Argos case: ~half the indexed URLs were search pages yielding <5% of sales). With 3rd-party search SaaS (SLI/Nextopia-style) that bill per query, Googlebot crawling search URLs literally inflates your bill. Robots-block the search path; don't canonicalise search pages to categories (still burns budget). 301 any search URLs that have backlinks, and mine internal-search logs to find gaps worth a real indexable category.

## Won't do / pitfalls
Won't index sort/price/multi-select facet URLs; won't `noindex` a robots-blocked URL; won't robots-block and canonicalise the same facet; won't rely on canonicals to save crawl budget; won't return a thin page (vs 404) for empty filter combos; won't 404 temporarily-OOS products or redirect discontinued ones to the homepage; won't ship manufacturer copy or a bottom-of-page essay on pages meant to rank; won't let internal-search or infinite calendar URLs into the crawl set; won't add facet pages for combos with no search demand just because they're cheap to generate.

Go deeper: Google Search Central — "Managing crawling of faceted navigation URLs"; Aleyda Solis — "Critical & Common E-commerce SEO Issues that Need to Stop Happening".
