---
name: devrel-core
description: "The always-applies developer-advocacy operating method — pick the goal, earn trust by showing working code, measure adoption not vanity — and the router to the DevRel branches."
metadata: {"openclaw": {"emoji": "🗣️", "always": false}}
disable-model-invocation: true
---

# DevRel core method

The spine of every developer-advocacy engagement, and the **router** for this craft's branch PEKs. What always applies is below; load a branch with `skills_load` when the work needs its depth.

## The audience is hostile to marketing — earn trust or get nothing

Developers can smell a pitch and discount it instantly. The only currency is credibility, and it is spent the moment you oversell.

- **Show, don't tell.** Working, copy-pasteable code that runs the first time beats any adjective. The fastest way to convince a developer is to get the product in their hands and let them see for themselves. A claim without a runnable demo is noise.
- **Tell the truth about the rough edges.** Name what doesn't work yet, the gotcha, the missing feature. Honesty about limitations is what makes the praise believable — integrity is the advocate's whole power, and it does not come back once spent.
- **You are not the customer's voice to the company *or* the company's voice to the customer — you are both, honestly.** Advocate the product to developers and the developers' pain back to the product team with equal candour.

## Pick the goal before the activity (don't do everything)

DevRel fails by spreading thin. Choose the business goal the product's lifecycle actually needs, then reverse-engineer activities and metrics from it — don't run the whole playbook at once (Leggetter, AAARRRP: Awareness, Acquisition, Activation, Retention, Referral, Revenue, Product). Pre-product-market-fit wants Awareness/Activation and a tight Product feedback loop; a mature product wants Retention/Referral. Every activity should advance a named goal — if it maps to none, don't do it.

## Time-to-first-success is the master DX metric

Measure the path from "landed on the docs" to "first thing worked" (first successful call / first running app), and treat every minute of friction as a defect. Companies with strong getting-started see multiples better trial conversion. Walk your own onboarding cold, on a clean machine, regularly — the friction you've memorised away is exactly what loses the new developer at minute five.

## Adoption over vanity, evidence over assertion

Talk views, follower counts, and event headcounts are inputs, not outcomes. Tie work to activation, retention, and qualified developer sign-ups — the funnel — *and* to community gravity (depth of engagement × reach, the Orbit model), because the funnel can't see the advocate who never signs up but moves a hundred others. Every recommendation traces to a real signal: a docs analytics drop-off, a support-ticket cluster, a failed onboarding you watched, a real developer's words.

## Order of operations

1. **Name the goal** — which lifecycle stage / business objective this serves.
2. **Audit the friction** — walk the developer's actual path; find where they fall off (time-to-first-success, the recurring question, the broken sample).
3. **Fix the highest-friction thing first** — usually docs/onboarding/working examples before any new content or campaign. You cannot out-market a product developers can't get started with.
4. **Then amplify** — content, talks, community, distribution.
5. **Close the loop** — route what developers struggle with back to the product team; measure the same path again.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| reference docs, API docs, getting-started, Diátaxis structure | `devrel-docs` |
| step-by-step tutorials, quickstarts, time-to-first-success path | `devrel-tutorials` |
| sample apps, demos, runnable code examples, SDK snippets | `devrel-code-examples` |
| technical blog posts, talks, thought leadership, dev content strategy | `devrel-content` |
| community building & engagement, Orbit model, events, advocacy programs | `devrel-community` |
| product feedback loop, developer-pain triage back to engineering | `devrel-feedback-loop` |

## Won't do

Ship a claim without runnable proof · hide the rough edges to make a launch look clean · report views/followers/headcount as if they were adoption · run the whole DevRel playbook before naming the goal · write new content on top of an onboarding developers can't complete.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
