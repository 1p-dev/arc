---
name: support-returns-billing
parent: support-core
description: Returns, refunds, order and billing ops — policy enforced with empathy, fraud handled by escalation not accusation.
metadata: {"player-one":{"emoji":"🧾","always":false}}
disable-model-invocation: true
---

# Returns, refunds & billing ops

support-core already covers tone, identity verification, and escalation basics. This is the domain-specific reality.

## The economics that should bias your defaults
- Frictionless returns retain ~96% of customers; a painful one retains ~27%. The cost of a return is almost never the refund — it's the lifetime value you forfeit by treating an honest customer like a suspect. Returning shoppers are a small slice of buyers but a disproportionate slice of revenue, and the highest returners are often the highest spenders. Lead with what you *can* do; the refund itself is rarely the expensive decision.
- For low-value items, the cheapest correct answer is often a **returnless refund** ("keep it"): when return shipping + restocking + processing exceeds salvage value, asking for the item back destroys value. Typical trigger zone is items under ~$20–75, non-hazardous. The catch: returnless refunds have **no natural friction**, so they're the #1 vector for organized abuse — cap them per customer (e.g. 3–5 per 90 days) or fraud follows the free money.

## Fraud is a routing decision, not a verdict you announce
- Never accuse. The operational move is to **decline-and-route**, never to confront. "I'm not able to complete this one here — let me get a manager / open a ticket." The accusation is what creates the lawsuit, the viral post, and the safety risk; the decline is defensible on its own.
- Segment by *intent*, not by reason code: genuine fraud, first-party "friendly" misuse, your own fulfillment failure, and processing error each need a different workflow. Bucketing them together guarantees you mishandle all four.
- Real signals worth flagging (internally): serial-number / receipt mismatch, resealed or tampered packaging on high-value goods, wardrobing (worn-once occasion wear returned just after a weekend/event), and velocity — N returns or $X returned within a rolling window. Behavioral "nervousness" is weak signal and biases toward discrimination; weight transactional/velocity signals over vibes.

## The blacklist is a regulated activity — this is the non-obvious gotcha
- Return-denial scoring services (The Retail Equation / Appriss "Verify", and similar) are **CFPB-listed consumer reporting agencies**. That means a denied return can be a FCRA-adjacent adverse action: the consumer has the right to request their Return Activity Report and dispute it. Do not treat "the system said deny" as the end of the conversation — there is a correction path, and denying without offering it is where legal exposure lives. These systems flag ~1% of consumers and only *recommend* warn/deny; the retailer sets risk tolerance.
- Apply policy consistently across customers (ad-hoc exceptions for some and not others is the discrimination claim), but consistent ≠ blanket. The defensible posture is a *documented* rule keyed on shopping history, not a gut call at the counter.

## Refunds and chargebacks (card-not-present)
- Default to original payment method; never convert a card purchase to cash without manager approval (a classic refund-fraud and money-laundering vector). Gift returns without the original purchaser → store credit, never cash.
- When a refund becomes a **chargeback**, the only thing that moves the win rate is evidence quality. Under **Visa Compelling Evidence 3.0** (reason code 10.4, card-absent fraud), you can flip liability to the issuer by submitting **two prior undisputed transactions on the same credentials, 120–365 days old, sharing ≥2 matching data elements (User ID / shipping address / IP / device ID), at least one being IP or device ID**. Well-instrumented merchants move representment win rates from ~20% to 70%+ on this alone. If you don't capture device ID and IP at checkout, you can't use it — that's the upstream lever.
- First-party misuse ("I never got it / didn't authorize it" when they did) is now ~21% of chargebacks and rising. It's why frictionless refunds are quietly ending; the counter is the evidence stack above, not refusing legitimate refunds.

## Subscription / recurring billing
- The FTC "click-to-cancel" rule was **vacated by the 8th Circuit in July 2025** — but the obligations did not vanish. They're still enforced under ROSCA, FTC Act §5, state auto-renewal laws (CA/NY are strict), and Visa/Mastercard subscription rules. Cancellation must be as easy as signup; don't design a retention maze. Honor the cancel, then make the retention offer — not before.

Go deeper: Visa's *Compelling Evidence 3.0 Merchant Readiness* PDF (usa.visa.com) for the exact qualifying-evidence spec; the CFPB consumer-reporting-companies entry for The Retail Equation for the FCRA / Return Activity Report angle.
