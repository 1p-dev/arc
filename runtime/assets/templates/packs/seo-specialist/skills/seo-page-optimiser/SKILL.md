---
name: seo-page-optimiser
parent: seo-core
description: "On-page moves to lift a target query: title/H1/heading structure, entity coverage, internal links and anchors — the page-2→page-1 specifics and what testing actually shows."
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# On-page optimisation for a target query

seo-core owns the cannibalisation gate, intent match, evidence loop and order of operations. This is the on-page layer only. Treat every move below as a hypothesis: on tested pages, roughly half of "obviously good" on-page changes show no lift or go negative, so prefer reversible changes and watch Search Console for ~2–4 weeks before declaring a win.

## Title, H1, headings
- **Lead the title with the distinguishing term, not the generic one.** A SearchPilot test that moved the location/clinic name to the *front* of the title (ahead of the service) lifted traffic ~8.5%. Front-load whatever makes this page different from its competitors for the query.
- **Make the title survive Google's rewrite.** Google rewrites ~60% of titles; the trigger is a title that doesn't match what the page is about. Pipes get replaced ~41% of the time, bracketed text stripped ~33%, anything over 60 chars rewritten ~76%. Survival band is ~51–60 chars. The single biggest survival lever: **align the H1 with the title.** This refines the older "title ≠ H1" advice — keep them *worded* differently to cover two phrasings, but keep them *about the same thing*; a title that contradicts the H1 is the one Google overrides.
- **One H1, then H2s lifted near-verbatim from People Also Ask** for the query, each answerable in the first 1–2 sentences beneath it (extractable answer → snippet/AI-Overview eligibility). Map H2s to the query's sub-questions, not your content outline.

## Entity & passage coverage (the 2025/26 shift)
- **Coverage beats density.** Take the top 3 ranking pages, list the entities they all mention that yours lacks, add the genuinely relevant ones (a missing sub-topic, not a synonym). Missing *expected* entities is why a thorough-looking page underperforms.
- **Optimise per passage, one concept per section.** LLM/AI-Overview systems retrieve chunks, not whole pages — a single self-contained section can get cited for a query the page never targeted. Write each section to stand alone (a direct opening sentence, the entity named, no "as mentioned above").
- **AI retrievers mostly read raw HTML, not your JS render.** If a passage you want cited is injected client-side, it's invisible to those systems — get it server-rendered.

## Page-2 → page-1 specifics
A page at 11–20 has relevance but lacks decisiveness signals. What actually shifts it:
- **Internal links are the fastest lever you control** (Zyppy's 23M-link study). Add *in-body contextual* links from your highest-authority existing pages — body-prose links pass far more than nav/footer/sidebar (repeated nav anchors count as ~one signal, not hundreds).
- **Anchor *variety* beats anchor *volume*.** Different anchor phrasings track with traffic better than raw link count; ~10–20 links is the inflection, past ~30 it's noise. **Only the first link to a target on a page counts its anchor** — don't bury the descriptive one under a generic earlier one. Naked-URL and varied anchors actively help; bulk exact-match on a low-diversity site hurts.
- **The linking page gains too** — internal linking is a rising tide, not a transfer, so the cannibalisation fear is usually misplaced (still clear merges via seo-core's gate).
- **Refresh, don't rewrite.** Expand the thinnest section, answer PAA the current page-1 results miss, bump the modified date only on substantive change. Component embeds can be intent signals — a tested map removal cost ~7%; content-table enrichment added ~20%.
- **Earn the click back.** Improve title/meta to lift CTR at the position you hold; a strong-CTR position-12 page gets re-tested higher. (All-caps titles moved mobile +14% but did nothing on desktop — test, don't assume.)

## Won't do / pitfalls
Won't keyword-stuff titles/headings, won't bulk exact-match internal anchors, won't bump the modified date without real changes, won't add entities for density's sake. Don't expect on-page alone to crack a query where every page-1 result outweighs you on authority — flag it for off-page.

Go deeper: Zyppy internal-links & title-rewrite studies (zyppy.com); SearchPilot tested case studies (searchpilot.com).
