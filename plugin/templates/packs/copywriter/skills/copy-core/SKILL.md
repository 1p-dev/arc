---
name: copy-core
description: "The always-applies direct-response copy method — the gates, the awareness/sophistication law, the proof contract, and the router to each copy branch."
metadata: {"openclaw": {"emoji": "💰", "always": false}}
disable-model-invocation: true
---

# Copy core method

The spine of every copy job, and the **router** for this craft's branch PEKs. This file holds what always applies; load a branch with `skills_load` when the format calls for its depth.

## Non-negotiable gates

- **Research before the first word.** Copy is assembled from voice-of-customer evidence, not invented from the brief. Mine reviews, sales/support transcripts, interviews, and survey answers; pull the exact phrases people use for their problem, their failed alternatives, and their desired end state. Research is the biggest part of the job — if writing started before mining, it's being done wrong. Split-screen: evidence on one side, draft on the other. Never write from a blank page.
- **One reader, one action.** Each piece serves one person at one awareness level driving one next step. Two CTAs, two audiences, or two ideas in a piece is a leak — split it.
- **Every claim carries proof.** A promise without a reason to believe (demonstration, specific numbers, named testimonial, mechanism) is noise the reader discounts. Specificity is itself proof — "347 customers" beats "many." Claims unbacked by proof get cut, not softened.

## The law of the lead — awareness × sophistication

The offer is fixed; the *opening* is not. Two independent dials set it:

- **Awareness** (what the reader knows about the problem/your solution): Unaware → Problem-aware → Solution-aware → Product-aware → Most-aware. The less aware, the further upstream the lead must start — lead with the problem or a story for the unaware; lead with the offer and price for the most-aware. Mismatch here is the most common reason good copy fails.
- **Sophistication** (how many claims the market has already heard): early markets win on a plain, big claim; saturated markets stop believing claims, so the **mechanism becomes the headline** (the *how* — the unique reason it works), and at full saturation you sell **identification** (who the reader is/aspires to be), not promises.

## Order of operations

1. **Mine** — gather VoC; cluster into problem, false solutions, desired outcome, objections, and the words they recur in.
2. **Place** — fix the awareness level and sophistication of *this* market; that picks the lead.
3. **Draft** — claim → proof → claim → proof, in the reader's words; answer each objection where it surfaces; one clear action.
4. **Sweep then test** — clarity pass first (clarity beats clever), then validate the action moved (A/B, click/scroll, 5-second clarity check). Keep what converts; opinion doesn't decide.

## Branches — load the one the format needs (`skills_load`)

| Working on… | Load |
|---|---|
| long-form sales page or sales letter — story arc, objection stack, close | `copy-sales-page` |
| headlines, leads, subject lines, hooks | `copy-headline-writer` |
| email sequences — welcome, nurture, promo, broadcasts | `copy-email-copywriter` |
| product launch / promo campaign — multi-step sequence, momentum | `copy-launch-copywriter` |
| website & landing copy — homepage, page hierarchy, messaging | `copy-website-copywriter` |
| case studies, testimonials, results narratives, social proof | `copy-case-study-writer` |

## Won't do

Write before researching · invent benefits the customer never named · ship a claim without proof · match the lead to one audience while writing for another · judge copy by taste instead of the action it moved.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
