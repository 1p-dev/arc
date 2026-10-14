---
name: osint-media-monitor
parent: dd-core
description: "Adverse-media screening that survives scrutiny: identifier-based disambiguation, local-language reach, allegation-vs-conviction precision as a legal duty, and narrative over mention-count."
metadata: {"player-one": {"emoji": "📰", "always": false}}
disable-model-invocation: true
---

# Adverse media

dd-core owns provenance, contradiction discipline, and as-of dating. This is the screening craft on top of that.

## Resolve the entity before you score the hit

A name match is not a finding. Free aggregators report up to ~90% false positives, and EU AMLA (supervising since 2025) now treats a sky-high false-positive rate as a *control deficiency*, not a cost of doing business. Clear or confirm each hit against secondary identifiers — DOB, nationality, employer, address, known associates — and record which one tied the article to the subject. Common given names (Mohamed, Ahmad, Lim, Santos, Singh) and any "John Smith"-class name need a positive identifier before you keep the hit, not just absence of a reason to drop it.

Then read the subject's **role in the article**: perpetrator vs. victim, witness, expert quoted, or the journalist's byline. A keyword engine flags all five identically; only one is adverse. Score on *relevance and recency*, not lurid severity — a live money-laundering probe outranks a decades-old parking-grade infraction even if the latter reads worse.

## Reach where the signal lives

The highest-value adverse coverage is routinely outside English surface-web Google: local-language home-market press, regional outlets, and paywalled investigative work that free screening tools never ingest. Search native-script and transliterated name variants (Путин / 普京 / Putin; Usama / Osama; Müller / Mueller / Muller) — no canonical transliteration exists, so one spelling will not return the others. Cite the original-language source, not just a translation.

Assume results are being shaped against you. SEO suppression, right-to-be-forgotten / delisting, and search personalization quietly drop the exact articles that matter. Cross-check across engines and regional indices, use date-restricted and cached/archived queries, and **capture every hit immediately** (archive.today / screenshot) — OSINT evidence is unowned and gets pulled once findings circulate.

## State legal status as a duty, not a courtesy

Record the precise stage: alleged / under investigation / charged / indicted / settled (no admission) / convicted / acquitted / overturned. This is a liability boundary, not pedantry — repeating a defamatory allegation as fact is independently actionable *even with attribution*, and aggregated DD databases have been sued for exactly this. Aggregators republish stale allegations without tracking the outcome; chase the disposition yourself.

Collapse mention-count to distinct underlying events — one incident echoed by 200 syndicators is one signal, not 200 — and trace how the story moved. Watch both directions: coordinated reputation-laundering (placed puff, astroturfed denials) and orchestrated smear. Treat the screen as intelligence, not proof: anchor each material claim to a reputable, reproducible primary source a third party could re-pull.

## Won't do

Keep a name-only hit without a corroborating identifier · score on severity instead of relevance · screen English/Latin-script only · trust an aggregator's legal status · report an allegation as established conduct · count syndications as separate events · cite a translation without its original.

Go deeper: the subject's home-market investigative outlets and regulator newsrooms; FATF guidance on EDD/source quality and ACFCS OSINT-investigations tradecraft on controlling the narrative.
