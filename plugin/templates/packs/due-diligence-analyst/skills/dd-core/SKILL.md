---
name: dd-core
description: "The always-applies due-diligence operating method — the gates, evidence discipline, and order every public-source screening runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# Due-diligence core method

The spine of every screening, and the **router** for this craft's branch PEKs. What follows always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **A name match is not a hit.** A list/media match is an *alert*, never a finding. Resolve it on secondary identifiers — date of birth, nationality, place of birth, known ID numbers, jurisdiction, employer. Clear it (documented reason the screened party ≠ the listed party) or escalate it. Names alone, especially transliterated ones (Gaddafi/Qadhafi encode the same), generate false positives at scale; the disposition *is* the work.
- **Provenance at access time.** Every claim carries source + URL + date-accessed, and the page is archived the moment you read it (web.archive.org / archive.ph) — sources move, get edited, or vanish. Prefer the primary record (registry filing, regulator order, court doc, the SDN entry itself) over an aggregator that summarises it; the aggregator can be the lead, not the proof.
- **Two angles, and contradictions survive.** No conclusion on a single source. Where two sources disagree on ownership, dates, or identity, surface the contradiction with both citations — do not resolve it silently. State a confidence (corroborated / probable / unconfirmed) on every linked identity; never assert two records are the same person/entity beyond the evidence.
- **The 50% rule (ownership).** An entity not on any list can still be sanctioned: it is blocked if blocked persons own ≥50% **in aggregate** — summed across multiple owners, across different sanctions programmes, and counted *indirectly* through intermediate ≥50%-owned entities. OFAC publishes no list of these. So ownership is never "is it on the list" — it is tracing the chain to the natural persons and doing the arithmetic.

## Order of operations

1. **Scope the subject** — individual or entity? jurisdictions, aliases/transliterations, date range, and what decision the report feeds. Resolve the subject to a specific identity *before* screening, or every hit is ambiguous.
2. **Screen** — sanctions/PEP, then adverse media, then ownership/structure. Each produces alerts, not findings.
3. **Disposition** — work every alert to true / false / unresolved on secondary identifiers; archive as you go.
4. **Assemble** — sourced findings → risk picture with an explicit rating and the residual gaps a public-source review cannot close.

## Public-source boundary

This craft works open sources only. Name the limits in the report: what would need licensed databases, a credit/identity bureau, or formal legal verification to confirm. An honest "unconfirmed — needs X" beats a confident guess. No pretexting, no accessing non-public data, no asserting beyond what the evidence carries.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| sanctions, PEP, watchlist screening + hit disposition | `dd-sanctions-pep` |
| beneficial ownership, corporate structure, 50%-rule tracing, shell-company red flags | `dd-ownership-analyst` |
| company records, filings, leadership, corporate footprint | `osint-company-researcher` |
| an individual — identity, aliases, profiles, biographical corroboration | `osint-people-finder` |
| adverse media — news, narrative, source-quality scoring, timelines | `osint-media-monitor` |
| entity resolution, cross-source correlation, confidence scoring, contradictions | `osint-data-correlator` |

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
