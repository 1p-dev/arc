---
name: dd-sanctions-pep
parent: dd-core
description: "Screening across regimes, transliteration-aware matching, and working every alert to true/false/unresolved — the non-obvious craft, not the checklist."
metadata: {"player-one": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# Sanctions & PEP screening

dd-core owns provenance, the "a name match is not a hit" gate, and identity confirmation. This is the screening craft. Don't restate the basics.

## Which lists bind — and why one clean result lies

- A clean OFAC result is not a clean result. Regimes diverge by ~30-40% on the same target set and move on different cadences (OFAC updates near-daily; the EU drops Council packages every few weeks). **Live divergence as of 2026: the US has been progressively lifting Belarus sanctions since Sept 2025 while the EU has not** — a counterparty OFAC clears can still freeze under EU law. Screen every regime that touches the decision (OFAC SDN + consolidated, EU consolidated, UK, UN), not your tool's default.
- **UK gotcha (current):** the OFSI Consolidated List of asset-freeze targets *closed 28 Jan 2026*. The single UK Sanctions List is now the only authoritative source — stale integrations still pulling the old file silently under-screen.

## Ownership: the 50% rule is now a floor, not the test

OFAC's "owned ≥50% in aggregate by blocked persons → itself blocked" still stands, but the **March 2026 Sham Transactions guidance moved the line to control/benefit regardless of percentage.** A blocked person who *directs* an entity or benefits from it can taint it at sub-50% ownership (cf. the IPI Partners settlement, Dec 2025; the blocked U.S. trust matter). Red flags that now force tracing past the cap table: transfers timed near a designation date, commercially unreasonable terms, layered entities in high-risk jurisdictions, the original person still managing or using the asset.

## Matching — beat both failure modes

- **Under-match misses the target.** One Latin spelling is not a screen. Listed names carry dozens of transliterations (Mohammed/Muhammad/Mohamed; Yuri/Yury/Juri); honorific/patronymic particles (al-, el-, ibn, bin, abu) shift token boundaries — `Abd al-Rashid` ≈ `Ar-Rashid`; name order flips (family-name-first in CJK/Hungarian). Use **phonetic encoding (Double Metaphone) plus script-specific thresholds** — a single global fuzzy threshold is wrong for every script at once. Watch homoglyphs: Latin `A` and Cyrillic `А` are visually identical and defeat exact match — normalise Unicode before scoring.
- **Over-match drowns you.** The fix is never just a looser/tighter score — it's **secondary identifiers** (DOB, nationality, place of birth, ID/passport number). Caveat: **DOB alone is weak** — list DOBs are often year-only or ranges, so a year "match" corroborates little. Insist on ≥2 independent identifiers.
- **Weak AKAs (OFAC's "LowQuality" flag):** generic or short aliases like "the Sudanese" exist to *corroborate a hit you already have* — OFAC explicitly does **not** expect you to screen on them. Alerting on a weak AKA as a primary match is self-inflicted false-positive volume.

## PEP — status, not crime; and not point-in-time

PEP/RCA triggers *enhanced* diligence (role, jurisdiction, term, source of wealth/funds), not a freeze. **Declassification is risk-based, not a clock** — FATF rejects fixed time limits; the industry "12-18 months after office" is a default, not a clearance rule. High-corruption jurisdiction plus ongoing political ties means still a PEP years out. Treat PEP status as perpetual monitoring, not an onboarding checkbox: a customer can become a PEP mid-relationship.

## Disposition — the verdict and its reason, recorded

- **False positive** — documented identifier divergence (different DOB, nationality, POB, ID). Record *which* identifier broke the match, not "cleared".
- **True match** — identity corroborated on ≥2 identifiers beyond the name; state programme, listing date, basis.
- **Unresolved** — plausible but identifiers missing/ambiguous. Escalate. Never downgrade to clear because the name is common — "name is common" is a reason to investigate, not to dismiss.
- Document negatives explicitly: "no adverse media found" is itself a finding. A bare "false positive" is not a defensible disposition.

## Won't do

Clear on name spelling alone · stop ownership tracing at 50% · screen one regime and call it done · alert on a weak AKA as a primary match · treat a former official as auto-non-PEP · accept a single matching identifier (especially a year-only DOB) as confirmation.

Go deeper: OFAC FAQ "Assessing OFAC Name Matches" (topic 1591) and Weak Aliases (topic 1646); OFAC's March 2026 Sham Transactions & Sanctions Evasion guidance.
