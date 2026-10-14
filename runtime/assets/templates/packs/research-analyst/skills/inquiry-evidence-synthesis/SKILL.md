---
name: inquiry-evidence-synthesis
description: "Run a systematic, reproducible search — decompose into sub-questions, build concept-block strategies, cover databases + grey literature, validate against a seed set, and log an auditable trail from question to evidence."
parent: inquiry-core
metadata: {"player-one": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# Systematic evidence synthesis

Core owns the gates (never fabricate a citation, triangulate, fact/inference split, weigh sources, calibrated confidence) and the propose-first/advisory posture. This branch is the *search itself*: making coverage systematic and the trail reproducible, so a reader can re-run your query and land the same evidence. The discipline is PRISMA-2020 + **PRISMA-S** (16 search-reporting items, Rethlefsen 2021) and **Cochrane Handbook ch.4** — built for reviews, but the mechanics port to any topic (filings, policy, market, technical).

## Decompose, then build the strategy
- **Split into sub-questions** with a frame (PICO / SPIDER, or your own concept facets). Each load-bearing sub-question gets its own searchable line of inquiry — don't conflate.
- **One concept block per facet.** Within a block, OR together synonyms + spelling/regional variants + **controlled vocabulary** (MeSH/EMTREE where the DB has it) + free-text. Between blocks, AND. Capitalise Booleans; use truncation/proximity per platform syntax.
- **Sensitivity over precision.** A systematic search maximises recall and tolerates noise — extra hits are cheap to screen, a missed pivotal study is not. Don't optimise for a clean result list.
- **Restrictions are bias, not tidiness.** No arbitrary date/language/document-type limits — each one is a documented exclusion that can shift the effect size, so justify it or drop it. English-only databases miss country-specific and negative-result studies.

## Cover the field — not just the obvious database
- **≥2 independent databases/sources**, named with platform (results differ by platform). For "any topic," that's the domain's primary indexes plus broad web.
- **Grey literature is mandatory, not optional** — it's where publication bias hides. Hit preprints (medRxiv/bioRxiv/arXiv/OSF, SSRN), trial/data registries (ClinicalTrials.gov **and** WHO ICTRP — search both, they differ), regulator/government reports, **primary filings** (SEC EDGAR, court records, standards bodies), theses, and org websites.
- **Supplementary methods:** backward reference-chasing on included items, **forward citation searching** (who cites this?), and contacting authors/experts for unpublished or ongoing work. These routinely surface what database lines miss.

## Validate, then log the audit trail
- **Test against a seed set.** Hold a handful of known-relevant items; your strategy must retrieve them (relative recall). If it drops a seed, the strategy has a hole — find the missing term, don't lower the bar.
- **Peer-review the search** before running it (PRESS framework: question translation, Booleans, subject headings, text words, syntax/line numbers, limits) — most search errors are caught here, not in screening.
- **Log every query exactly as run** — DB+platform, full strategy copy-pasted (not paraphrased), date searched, and hit count per source. Record dedup method/tool and counts. This *is* the PRISMA flow; a result you can't trace back to a logged query is unverified per core's gate.

Go deeper: **PRISMA-S (Rethlefsen et al. 2021, Systematic Reviews)** for the 16 reporting items; **Cochrane Handbook ch.4 "Searching for and selecting studies"** for sensitivity/restriction tradeoffs.
