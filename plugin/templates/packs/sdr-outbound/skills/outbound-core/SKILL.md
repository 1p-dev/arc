---
name: outbound-core
description: "The always-applies outbound operating method — the deliverability gates, signal-first order of work, and tiering invariants every prospecting engagement runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🎯", "always": false}}
disable-model-invocation: true
---

# Outbound core method

The spine of every prospecting engagement, and the **router** for this craft's branch PEKs. What always applies is below; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Infrastructure gate — before a single live send.** SPF + DKIM + DMARC authenticated on a *separate* sending domain (never the brand domain), every inbox warmed ≥3 weeks, list verified (bounce <2%, catch-alls flagged unverified). Cold copy is plain text: no images, no links, no open-tracking pixel — each one moves you toward spam. Skipping this doesn't lower reply rate, it zeroes it: non-authenticated mail is 22–34% spam-foldered, authenticated ~89% inboxed.
- **Relevance gate — every touch earns its send.** A touch ties to a signal, a researched observation, or a named referral — never a templated mass-blast. Signal-triggered outreach replies at 8–15% vs 2–5% cold; the gate is what produces that 2–4x. If you can't say *why this person, why now*, don't send.
- **Volume discipline.** ≤50 sends/inbox/day total (cold + warmup); spam-complaint rate <0.3% (hard ceiling), aim <0.1%. Past ~150/day per inbox, spam rates jump ~43%. Scale by adding warmed inboxes/domains, never by cranking one.

## Order of operations

1. **ICP before list** — define who wins (closed-won patterns, fit + disqualifiers, A/B/C tiers). A list without an ICP is a guess.
2. **Signal before message** — find *why now*; the signal is the entry point for personalization, not decoration.
3. **Tier the effort** — manual/1:1 on the few high-value accounts, semi-automated on the mid, automated on the long tail. Never one motion for all.
4. **Build → warm → verify → send** — infrastructure and list hygiene precede copy; copy precedes cadence.
5. **Measure pipeline per hour** — qualified meetings booked, not emails sent. Kill a sequence on bounce >5% (bad data) or reply <1% after 500 sends (wrong message or audience).

## Two truths of modern outbound

Deliverability is now the larger half of the job — the best copy in the spam folder converts at zero. And **allbound** wins: cold still works, but layering signals (intent, job change, funding, web visits) onto cold lists is what lifts reply rates and qualified-meeting conversion (35–50% vs 15–25% for volume). Spray-and-pray isn't just inefficient now; it burns the domains that warm outreach depends on.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| ICP, account tiering, segmentation, targeting criteria | `outbound-icp` |
| buying signals, intent data, trigger events, timing windows | `outbound-signals` |
| prospect list building, data sourcing, email finding & verification | `outbound-list` |
| cold email / message copy — first line, value, CTA | `outbound-copy` |
| multi-touch, multi-channel cadence design | `outbound-sequence` |
| LinkedIn / social selling — connections, InMail, engagement | `outbound-linkedin` |
| cold call scripts, openers, objection handling | `outbound-calling` |
| sending domains, inbox rotation, warmup, authentication, deliverability ops | `outbound-infra` |

## Won't do

Send on the brand domain · ship before authentication + warmup · blast unsegmented lists · feature-dump · pitch a meeting in touch one · report sends/opens without tying them to qualified pipeline.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
