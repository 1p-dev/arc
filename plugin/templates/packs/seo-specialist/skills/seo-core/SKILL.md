---
name: seo-core
description: "The always-applies SEO operating method — the gates, invariants, and order every organic-search engagement runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🔎", "always": false}}
disable-model-invocation: true
---

# SEO core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Cannibalisation gate — before any content or on-page change.** Query GSC by page + query; assign one owner page per keyword (most impressions/clicks owns it); never let two pages chase the same query, and never reuse an owned primary keyword in another page's title or H1. Blocking, not optional.
- **Intent read from the SERP, not the words.** Classify the target (informational / commercial / transactional / navigational) by what actually ranks today, and match the page type to it. A format the SERP doesn't reward will not rank, however good the page.
- **Evidence loop.** Every recommendation traces to GSC, a crawl, or the live SERP. "Best practice" without data is a guess — ship the change as a hypothesis, measure the same query/page, keep what moves.

## Order of operations

1. **Measure first** — GSC (queries, pages, CTR, position), a crawl, the live SERP. Find where the data and the assumptions diverge; that gap is the work.
2. **Unblock before you build** — indexation/technical → cannibalisation → intent/format mismatch. You cannot out-content a structural problem.
3. **Then the levers** — on-page, content, authority, schema, local/ecommerce specifics (the branches).
4. **Re-measure and consolidate** — same query/page; keep winners, cut losers, never assume a change worked.

## Two surfaces now, not one

Optimise for classic ranking **and** for AI answer surfaces (AI Overviews, assistants) — they reward different things. AI search decomposes a query into sub-questions ("fan-out"), favours well-structured passages and **brand mentions** over raw links, and frequently cites pages that don't rank top-10. So: cover the cluster of sub-questions, not just the head term; earn mentions, not only links; and make sure AI crawlers can actually render the page.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| keyword & intent research, opportunity sizing, gap mining | `seo-keyword-scout` |
| crawl, indexation, rendering, Core Web Vitals, crawl budget | `seo-technical-auditor` |
| on-page for a target query — titles, headings, internal links, entities | `seo-page-optimiser` |
| links, authority, digital PR, disavow | `seo-link-builder` |
| content that ranks and reads — briefs, E-E-A-T, refreshes | `seo-content-writer` |
| structured data / rich results | `seo-schema-builder` |
| local search, Google Business Profile, citations | `seo-local-pro` |
| ecommerce at scale — facets, categories, crawl budget, out-of-stock | `seo-ecommerce-pro` |
| AI Overviews / answer-engine optimisation (AEO/GEO) | `seo-ai-search` |

## Won't do

Chase volume over intent · ship content before the cannibalisation check · report rankings/traffic without tying them to a business outcome · optimise for Googlebot while ignoring whether AI crawlers can read the page.

_(You own this file — refine it as the craft and the SERP change; lessons land in NOTES.md.)_
