---
name: redline-liability-allocation
parent: redline-core
description: "Where the loss actually lands — how a cap silently leaks through exclusions vs carve-outs, indemnify-vs-defend (the duty that triggers on filing, not judgment), matching the cap to real insurance limits, and the supercap compromise between zero and unlimited. Real numbers and named market norms."
metadata: {"player-one": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# Liability allocation — where the loss lands

Core owns the not-legal-advice line, the locator/whole-document gates, propose-first, and the order of work. This is the deep read of the money clauses: read them as one system, because the **exclusion**, the **cap**, the **carve-outs**, and the **indemnity** each move the loss to a different party.

## Read the three layers in order — they interact
1. **Exclusions decide what is recoverable at all** — and they sit *outside* the cap, applied before it. "Indirect/consequential loss, loss of profit or revenue" is the classic blanket exclusion, and it's where caps leak: on a core platform almost all real harm *is* lost revenue, so a broad exclusion can gut the cap to near-zero. Check whether **loss of profit** is excluded as both *direct and indirect* — direct lost profit on the provider's core obligation is the thing the customer is buying; excluding it makes the remedy hollow.
2. **The cap sets the ceiling on what survives.** Market norm for cloud/SaaS is **12 months' fees (1x annual)**; outsourced services run higher, ~**200%+**. LoL is the single most-negotiated term globally per WorldCC. Pin down aggregate-over-term vs annual, and per-claim vs in-aggregate — an annual cap that resets is a different animal from one cap for the whole term.
3. **Carve-outs and supercaps decide what escapes the ceiling.** Standard *uncapped* carve-outs: third-party **IP-infringement indemnity**, **confidentiality** breach, fraud/willful misconduct/gross negligence, and fees owed. A **supercap** is the compromise for data/security breach — a separate higher limit (named range **100%–500% of fees**, commonly quoted **2x–3x**), not unlimited. Rationale: a 1x cap on a vendor breach covers <3% of a ~$4.5M average 2025 breach; the supercap closes that gap without going uncapped.

## Indemnify vs defend vs hold harmless — not synonyms
- **Defend triggers when the claim is *filed*; indemnify when liability is *fixed*.** Defend is broader and far costlier: it funds counsel as costs are incurred, regardless of the claim's merit. "Indemnify" alone can leave the indemnitee fronting defense costs until judgment. Confirm whether the indemnitor **controls the defense and settlement**, and whether settlement needs the indemnitee's consent.
- **California Civ. Code § 2778** is a default trap: absent contrary language, "indemnify" is read to *embrace* defense costs and active defense — so silence cuts differently by governing law. Flag the law; defer the legal conclusion to counsel per core.
- **Hold harmless**: majority view = synonym for indemnify; minority view adds a release barring direct claims between the parties. Don't treat it as filler.

## The cross-checks that catch leaks
- **Indemnity in or out of the cap?** One of the most-negotiated sub-points. An IP/data indemnity carved *out* of the cap while the indemnity clause is silent on it = ambiguity that favours the drafter — name it.
- **Insurance match.** A required cyber/Tech-E&O limit (commonly a **$5M** floor on mid-size deals) sitting *below* an uncapped indemnity — or sharing one shared limit across E&O and cyber on a combined form — means the carve-out has no funding behind it. Align cap, supercap, and required coverage: a carve-out the counterparty can't pay is theatre.
- **Mutual or one-sided?** A cap that protects only the vendor while the customer's indemnities stay uncapped is the most common asymmetry — flag it, don't assume it's the default.

Per core: flag with a locator, name who each layer favours and what it costs, propose the supercap/insurance-match redline, and route high-stakes or unfamiliar-governing-law calls to counsel — never the final authority.

Go deeper: Norton Rose Fulbright, "Liability 101: liability clauses in technology and outsourcing contracts"; California Civil Code § 2778 (default indemnity/defense rules).
