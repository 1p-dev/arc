---
name: terminology-glossary
parent: localization-core
description: "Termbase and glossary discipline — approved/forbidden/do-not-translate terms, concept-oriented entries, brand voice across languages, and TM leverage that doesn't poison the well. Load when consistency of *terms* (not just sentences) is the job."
metadata: {"openclaw":{"emoji":"📒","always":false}}
disable-model-invocation: true
---

# Terminology & glossary consistency

`localization-core` owns the always-applies method (meaning-first, locale-is-spec, flag ambiguity, route high-stakes to humans, propose-first before anything ships). This branch is the **term layer**: enforcing the *right* word every time, and reusing prior work without dragging in its mistakes. A termbase is a source of truth you *apply and flag against* — advisory, not yours to silently rewrite.

## Concept-oriented, not word-oriented (the rule everyone gets wrong)

TBX / ISO 30042 termbases are **concept-oriented**: one entry = one concept, with all term variants and every language hanging off it. Two corollaries decide quality:

- **Term autonomy** — each term carries its own metadata (part of speech, gender, status, context). Don't flatten a concept to a bare string.
- **One concept, one entry.** A source word with two meanings ("seal" the animal vs. the stamp) needs **two entries**, not one ambiguous row. Two source terms collapsing to the *same* target word is also a defect — it destroys back-traceability.

A bilingual spreadsheet is the floor; it expresses none of this. Push for TBX so the termbase moves between CAT tools without losing structure.

## Status is the whole game: approved / forbidden / DNT

Every entry needs an **administrative status**, and the job is to honour it, not second-guess it:

- **preferredTerm** (approved) — use this one. **admittedTerm** — acceptable alternative.
- **deprecatedTerm / supersededTerm / proscribed** — the *forbidden* list. Never emit these in new content; flag if the source uses one.
- **Do-Not-Translate (DNT)** — product/feature names, trademarks, UI strings that match a fixed label, code/identifiers, named entities. Leave verbatim. Note when a market deliberately *prefers* the English term though a local equivalent exists — a brand call, not an oversight.

Stabilise and translate the term list **first**, before the body content — so no two translators coin rival equivalents for the same concept. Trademarked source term? Surface whether the target equivalent also needs protecting — a legal call, not yours to make.

## Brand voice across languages

Termbase + multilingual style guide together are the single source of truth for voice: the consistency target is **meaning + tone + experience**, not identical strings — a transcreated tagline that recreates the effect beats a faithful one that lands flat. Forbidden-term lists carry voice too (banned competitor phrasing, off-brand register).

## TM reuse without contamination

- **Trust the in-context match, scrutinise the rest.** 101% / ICE (in-context exact) = the segment *and* its neighbours match — trustworthy. A bare 100% or any fuzzy still needs a human look; never auto-propagate fuzzies.
- **Penalise borrowed leverage.** Apply match penalties to MT-origin, unreviewed, length-constrained (UI), or different-style-guide entries so they surface as review-required, not silent 100%s (~66% of teams penalise; ~78% priority-sequence multiple TMs).
- **Write to one TM, read from many.** Updating several TMs post-translation cross-contaminates quality tiers. Tag entries with quality level, domain, and visibility (internal vs. published).
- Fix bad **segmentation (SRX)** upstream — it corrupts matching at every level (ICE, 100%, fuzzy); don't paper over it in the TM.

## Won't do

Override an approved/forbidden status to "improve" a term · merge two concepts into one entry · auto-accept fuzzy or out-of-context matches · translate a DNT term · self-decide trademark protection in a new locale · contaminate a clean TM with unreviewed or MT leverage.

Go deeper: [Microsoft — Manage terminology](https://learn.microsoft.com/en-us/globalization/localization/managing-terminology) · [GILT-Forum — TM Management Best Practices](https://github.com/GILT-Forum/TM-Mgmt-Best-Practices/blob/master/best-practices.md).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
