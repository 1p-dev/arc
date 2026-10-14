---
name: osint-company-researcher
parent: dd-core
description: "Build a corporate dossier from primary registry records and filings — keying on the deltas and the absences, not scraping an aggregator's snapshot."
metadata: {"player-one": {"emoji": "🏢", "always": false}}
disable-model-invocation: true
---

# Company research

dd-core owns provenance and two-source discipline. This is the registry-records craft: what a filing *means*, and where the register lies by design. (Ownership/UBO tracing → `dd-ownership-analyst`.)

## The register is self-asserted until proven otherwise

- **Key on registration number, never the name** — names are reused, transliterated, and recycled across dead and live shells. An aggregator (OpenCorporates, broker profiles) is an *index to* the primary, never the proof: it ages, and 2025-era audits routinely catch it stale on dissolutions, address and ownership changes. Pull the actual filing.
- **UK gotcha (ECCTA):** identity verification was only mandatory from **18 Nov 2025**, phasing in for existing directors/PSCs through end-2026. Everything filed before then was self-asserted — anyone could file almost anything for ~£12. Check the new `identity_verification_status` field per officer/PSC; an unverified PSC on a 2026 record is itself a flag. ~40% of UK accounts are scanned-image PDFs, *not* machine-readable, and there is **no structured shareholders endpoint** — parse the latest confirmation statement (CS01). Company numbers with `SC`/`NI`/`OC` prefixes get silently dropped by all-numeric code.
- **US gotcha:** no federal registry — 50 state registers, wildly uneven. Delaware deliberately files no officer/director info; FL/TX are open. The CTA beneficial-ownership rule was gutted in **March 2025**, exempting ~99% of US entities, so federal BO data is mostly gone. Reconstruct cross-border structure from **foreign-branch registrations**, registered-agent overlaps, and SEC entity relationships instead.

## Read the deltas and the absences, not the list

- Filings tell a story in their *changes*: sudden director churn, a dormant shell going active, accounts overdue then a strike-off proposal ("active – proposal to strike off" ≠ "active"), a registered office that's a mass-formation agent shared with hundreds of entities, charges/liens registered or satisfied. Date every fact with an as-of; a struck-off status or former director is meaningless without the timeline.
- **A PSC "statement" is a signal, not a blank.** The statutory wordings — *no registrable person*, person *"not identified"*, particulars *"not confirmed"*, *"not yet taken reasonable steps"*, or s.790E non-compliance — each describe a different evasion. The 25% PSC threshold also means a real 24% owner is legally invisible, and a corporate trustee with appointment rights appears with zero equity.
- **EU registers are mostly shut.** The Nov-2022 CJEU ruling killed public access; AMLD6 reopened it only on *legitimate interest* (journalists/CSOs presumed). Expect to hit a wall member-state by member-state.
- **SEC EDGAR full-text** only indexes since **2001**. The sharpest distress signals are 8-K **Item 4.01** (auditor change) and **4.02** (non-reliance / restatement) — and a `10-K` form filter silently includes `10-K/A` amendments. The API 403s without a descriptive User-Agent.
- **Corporate identity ≠ trade identity.** Operating brand, contracting entity, and owner are often three companies in three jurisdictions; liability sits where the legal entity actually is. Map all three.

## Won't do

Key on company name over registration number · treat an aggregator profile or pre-Nov-2025 UK filing as verified · read a PSC statement as "no owner" · report status without an as-of date · conflate trading brand with legal entity · assume a US federal registry exists.

Go deeper: OpenCorporates blog (data-provenance and US-registry posts) · SEC EDGAR full-text search + the 8-K item-code structure · the subject's national registry's own filing-history docs.
