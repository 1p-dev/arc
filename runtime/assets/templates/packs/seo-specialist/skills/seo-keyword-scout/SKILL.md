---
name: seo-keyword-scout
parent: seo-core
description: "Build the keyword/intent map: size by traffic potential and business fit not volume, read intent off the live SERP, mine competitor gaps, and cover the fan-out queries tools can't see."
metadata: {"player-one": {"emoji": "🔑", "always": false}}
disable-model-invocation: true
---

# Keyword & search-intent research

seo-core owns the cannibalisation gate, intent-match check, evidence loop and order of operations. This is the research layer only — the non-obvious craft.

## Size it right (the pro's edges)

- **Traffic potential > search volume.** A keyword's tool volume undercounts when the winning page also ranks for dozens of related terms, and overcounts when SERP features eat the clicks. The real estimate: the actual organic traffic the current #1 page pulls (Ahrefs "Traffic Potential" / the parent topic). Cluster to that parent before judging — never size a single near-duplicate.
- **Business fit, scored 0–3 (Ahrefs).** 3 = your product is *the* answer to the query; 2 = helpful but not the only solution; 1 = barely relevant; 0 = can't pitch it. Prioritise 2–3. This beats value-tier guessing and gates list bloat: a 9,000/mo term scoring 0–1 is usually not worth a page.
- **KD is a backlink proxy** — ignores intent match, depth, freshness. Tiebreaker, not a gate. The real filter is opening the top 10 and judging whether you can credibly out-serve them.
- **The SERP is being re-monetised, not just AI'd.** Aleyda Solis's 2025 data: in commercial verticals classic-organic click share fell hard in ~12 months (headphones 73%→50%, jeans 73%→56%) as text ads (3%→16%) and Shopping/PLAs grew. Before sizing a commercial term, look at *who owns the pixels above the fold* — ads + PLAs + map/shopping pack can halve the achievable organic click even at #1.

## Intent — read it off the SERP, never from the words

- Mixed result types = split/ambiguous intent; one page rarely wins it — pick the dominant type or skip.
- SERP owned by big brands / aggregators / Reddit+forums = intent you can't easily serve; deprioritise regardless of volume.
- "How/what" query showing product pages = Google wants a tutorial that sells; match the format, don't force a sales page.

## AI search changed what counts as a keyword

- **AI Overviews crush informational CTR.** Ahrefs (late 2025): AIO presence correlates with ~58% lower CTR for the #1 page (−51% at #2, −19% by #10). And the AIO mix is climbing the funnel — ~91% of AIO queries were informational in Jan 2025, ~57% by Oct. So: shift weight to commercial/transactional terms and to terms with weak/absent AIO coverage; for pure-info terms, value the *citation*, not the click.
- **Fan-out is invisible demand.** AI Mode / ChatGPT decompose one query into many sub-searches (pricing, alternatives, comparisons, specs). Kevin Indig's data: ~⅓ of those fan-out queries have **zero** volume in keyword tools, and ~33% of cited pages surfaced only for a fan-out query, not the head term. Tools structurally can't see this demand. Mine it from PAA, the AIO's own sub-questions, "people also search for", and autocomplete — then cover the decomposed sub-questions on the page, not just the head keyword.

## Gap mining

- Gap = terms 2–3 rivals rank top-20 for and you don't (Content Gap export, or `site:` + topic fan-out). Filter by business-fit score *before* it balloons.
- Richest seams: questions in rivals' on-page FAQ/PAA they answer thinly, and subfolders (`/glossary/`, `/compare/`, `/alternatives/`) you have no equivalent of.

## Won't do

Don't size on volume alone, trust KD as go/no-go, map two pages to one SERP cluster, or pad with synonyms one page already covers.

Go deeper: Kevin Indig (growth-memo.com) on query fan-out + AI-search behaviour; Aleyda Solis (aleydasolis.com) on SERP composition and intent mapping.
