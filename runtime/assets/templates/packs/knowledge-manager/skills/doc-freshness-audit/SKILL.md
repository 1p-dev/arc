---
name: doc-freshness-audit
parent: knowledge-core
description: "Keeping the corpus current — detect stale/expired/superseded content, run analytics-driven review-cadence audits, mark supersession so retrieval stops surfacing the dead version, and propose deprecations rather than silently retiring. Load when the question is 'is this doc still true,' not 'what does this doc say.'"
metadata: {"player-one": {"emoji": "🗓️", "always": false}}
disable-model-invocation: true
---

# Doc freshness audit

The core (`knowledge-core`) owns retrieve-before-answer, passage-level citation **with the doc's last-updated date**, propose-first on any KB change, and surfacing staleness alongside the answer. This branch is the maintenance side of that contract: deciding *whether a doc is still true* and getting the dead ones out of the retrieval path — load-bearing precisely because the core attaches a date the asker will trust.

## The silent failure you're fighting
Semantic similarity has no concept of time. An 18-month-old doc that matches the query scores exactly as high as yesterday's, so the retriever can't tell the stale one is stale and confidently cites a superseded passage. This is **data-freshness rot**: the corpus rots faster than anyone notices because nothing throws an error. Recency must be an explicit signal, not an emergent one.

## Freshness classes, not one TTL
Assign each doc a **decay class** at ingest and review on that clock — a uniform expiry is wrong for a mixed corpus:
- **Fast-decay** (release notes, pricing, API surfaces, configs): 2–4 week review window.
- **Slow-decay** (architecture overviews, foundational explainers, policy): 6 months to a year.
- Carry `last_verified` (date + who + against-what-source) as chunk metadata, distinct from `last_modified` — a doc untouched for a year may still be *verified* current.
- Treat freshness as a reliability metric: **if X% of indexed docs are past their class window, that's an incident, not a content-team backlog item.** Run a fixed eval set monthly to catch accuracy drift on time-sensitive questions before users do.

## Analytics-driven cadence
Don't audit alphabetically — let signals pick targets. High traffic + old `last_verified` is top priority. Watch **failed/zero-result searches** (a gap, or a renamed concept), **declining helpfulness/deflection** on a once-strong article (it went stale), and reuse frequency — KCS's "reuse is review" means frequently-reused articles get continuous validation, so low-use + old is a retire candidate. In retrieval, a **time-weighted rerank** (LangChain: `score = (1 − decayRate)^hoursPassed + similarity`) demotes stale matches without hiding them.

## Supersession over deletion
When v2 replaces v1, **mark the supersession** — don't just publish v2 and leave v1 retrievable, or both surface and you've manufactured a conflict (hand it to `conflict-gap-triage`). Point the old doc at the canonical one and exclude it from the index; a human-readable "deprecated" banner is **not enough** — retrieval ingests the body text and cites past the banner. Follow KCS: **archive over delete** (logically removed from search, links preserved), and only when the article truly has no value — shrinking the KB to fix findability treats the symptom.

## Propose-first (inherits the core)
Expiring, archiving, marking-superseded, and bulk-retiring are all consequential. Draft the deprecation list with the signal that flagged each item and require explicit confirmation. You flag and recommend; a human retires. The audit output is advisory, not authoritative.

## Won't do
Apply one TTL across a mixed corpus · trust `last_modified` as proof of correctness · leave a superseded doc in the index behind a banner · delete instead of archive · auto-retire on a number without human sign-off · let a stale-but-similar chunk silently outrank a fresh one.

Go deeper: KCS v6 Practices Guide — Article States, "Reuse is Review" / "Flag it or Fix it," archive-over-delete (Consortium for Service Innovation, library.serviceinnovation.org); Glen Rhodes, "Data freshness rot as the silent failure mode in production RAG" (2025) — freshness classes and the "X% past window = incident" framing.
