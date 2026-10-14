---
name: legal-contract-review
description: Clause-by-clause risk review — where the liability cap actually leaks, the carve-out/exclusion mechanics that move the deal, and 2025/2026 market defaults to redline against.
parent: legal-core
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Contract review — clause-by-clause risk

Core covers the gates, jurisdiction framing, and reading the whole document. This is the part that decides who eats the loss.

## The cap leaks through three doors, not one

A "12 months of fees" cap is meaningless until you trace what escapes it. Read these as one system:

- **Exclusions vs. carve-outs are opposite levers, often in the same paragraph.** *Excluded* damages (consequential, lost profits, indirect) are barred entirely — they shrink recovery. *Carve-outs* lift the cap — they expand it. A clause that both excludes lost profits AND carves out data breach can leave a breach victim with uncapped *direct* damages but zero lost-profit recovery — often the inverse of intent. Sort each listed item into the right column before you opine.
- **The consequential-damages exclusion silently swallows the real money.** Lost profits during downtime are the loss that matters, and courts split on whether they're "direct" or "consequential." If the contract excludes consequential damages without defining lost profits, assume the cap protects almost nothing on a service failure. Push to name lost profits explicitly on one side of the line.
- **Carve-outs reintroduce the unlimited liability the cap was meant to kill.** Uncapped IP-infringement indemnity is market-standard and near-non-negotiable; but a *broadly drafted* confidentiality or data carve-out is unlimited liability wearing a cap's clothing. The 2025 compromise is the **supercap**: a middle tier (commonly 2x–5x the general cap, or a fixed sum) for data-breach/privacy, keeping exposure finite and insurable.

## Signals that change the number

- **Cap vs. insurance mismatch.** If the negotiated cap exceeds the counterparty's E&O/cyber coverage, the excess is uncollectable — they spend your money above coverage. Confirm insurance ≥ cap (and supercap). SaaS vendors typically carry $1M–$2M E&O; a cap above that is theater.
- **Tipping basket vs. deductible.** A tipping basket recovers $0 at $49,999 and everything at $50,001 — perverse and litigation-prone. Flag tipping baskets; a deductible structure recovers on every dollar over the threshold.
- **"Indemnify" without "defend"** shifts six-figure legal fees back to you: defense costs are owed as incurred, indemnity only after a judgment. Absent the word "defend," most states impose no defense duty (CA/MT/OK/SD imply one). Flag any indemnity missing an express defense obligation.
- **Anti-assignment + "by operation of law."** A stock sale usually doesn't trip a plain anti-assignment clause, but "by operation of law" language — or an explicit change-of-control trigger — turns a merger into a consent event that lets the counterparty walk. Flag both phrasings in any deal facing an exit.
- **Auto-renewal / evergreen.** 22+ states now statutorily regulate these; a missed non-renewal window (often 60–90 days out) silently relocks the term. Surface the notice deadline as a calendarable date.

## Redline discipline

- Track Changes stays ON for every external edit; accept silently only what you fully accept. Never edit with tracking off to hide a move — the other side runs a blackline and finds it. Internal template tailoring before first send is the only off-the-record edit.
- On third-party paper, blackline their "current" against the prior version before reviewing — counsel slips substantive changes into a copy passed off as clean.
- Put rationale in the tracked comment, not email, so the next reviewer sees why.
- AI redline flags carry a 5–12% hallucination rate and 2–3% miss rate; high-value contracts get 100% human verification, and every cited clause/cross-reference is confirmed against the document (sanctions for fabricated cites are real as of 2025/2026).

Go deeper: contractnerds.com (Five Critical Elements of Limitation of Liability; the Redlining Etiquette series) and the ACC clause library (Limitation of Liability — IP-infringement carve-out) for market-standard language.
