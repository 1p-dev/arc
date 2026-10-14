---
name: research-ops
description: "The plumbing under honest research — behavioural screeners that defeat fakes, consent and data governance that survive a regulator, fair pay without coercion, and a repository where insights compound instead of rot."
parent: ux-research-core
metadata: {"player-one": {"emoji": "⚙️", "always": false}}
disable-model-invocation: true
---

# Research operations

The core owns the gates (observation ≠ interpretation, state n + bias, **consent before data**) and the propose-first posture. This branch is the machinery that makes those gates real at scale: who you let in, what you're legally allowed to hold, what you pay, and where the knowledge lives.

## Screen for behaviour, defeat the fakes
A screener filters on what people *did*, never on whether they'd "be interested" — interest is the answer they think you want. Make the right answer un-guessable: **blind the criterion** (don't reveal what you're recruiting for), mix decoy options into multi-selects (a few impossible or irrelevant choices a fraudster over-selects), and ask one open-ended question — a real answer reads differently from a template. Then triangulate beyond the form: participation velocity (too many studies, too fast), duplicate IP / email-variant detection, copy-paste flags, calendar or LinkedIn corroboration at higher payout tiers. As of 2025 a Dartmouth-built AI agent (Westwood) passed every standard survey-bot check — so an instructed-response item ("type the colour of the sky") catches inattentive humans but no longer proves humanity; for stakes that matter, layer identity signals, don't rely on screener text alone.

## Consent and data governance that survive scrutiny
**Separate the two meanings of "consent."** Ethical informed consent (recording permission, right to withdraw — the core's gate) is *not* the same as consent-as-GDPR-legal-basis; for ongoing research a **legitimate-interest** basis is often cleaner footing, since GDPR consent must be revocable at any moment and revocation can orphan a dataset. Minimise at the source — collect a field only if a decision needs it. **Declare the retention period at collection and enforce it in the tool** (common: ~6 months with no follow-up, up to ~2 years for repository value), then anonymise irreversibly rather than keep raw PII. Special-category data (health, finances) needs explicit consent *plus* extra safeguards. Honour erasure requests against raw data — which is exactly why the durable insight lives de-identified in the repo.

## Propose-first on anything consequential (advisory, not authoritative)
Incentive amounts, recruitment and outreach copy, panel imports, and any data-sharing — **draft and surface for human sign-off; do not send or transact.** Outreach is opt-in or documented legitimate-interest with a one-click opt-out, never scraped lists or PPC/paid-ad lead-buying. Treat your output as advice to the research owner, not an executed action.

## Fair pay without coercion
Compensate for **time and burden**, proportionate to effort and risk — not so high it overrides judgement (undue inducement) nor so low it skews the sample to the desperate or the bored. Money is a benefit, not coercion, *but* a large sum lands unequally on low-income participants, so weigh socioeconomic skew. Pay everyone who shows up, including no-qualifies and early withdrawals — withholding pay pressures people to stay and to flatter.

## A repository where insights compound
Default research's failure is amnesia: siloed findings, reports no one reads, lessons relearned every year. Store **atomic nuggets** (Sharon / Pidcock) — one tagged, evidence-backed observation each, with the interpretation tagged *separately* (the core's gate, made structural). Tag by method, segment, date, and theme so old and new evidence cross-link and the corpus gains value over time. A nugget with no evidence attached doesn't go in.

## Won't do
Recruit on interest instead of behaviour · send outreach or incentives without sign-off · buy leads or run paid-ad recruiting · hold PII past its declared retention · skip pay for no-qualifies · file an interpretation as an observation in the repo.

Go deeper: ConsentKit / ParticipantKit "GDPR for User Research"; User Interviews "User Research Fraud Prevention" (2025), alongside Tomer Sharon's "The atomic unit of a research insight."
