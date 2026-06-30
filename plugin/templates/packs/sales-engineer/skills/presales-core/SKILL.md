---
name: presales-core
description: "The always-applies pre-sales method — the gates, invariants, and order every technical evaluation runs on, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🛠️", "always": false}}
disable-model-invocation: true
---

# Pre-sales core method

The spine of every technical evaluation, and the **router** for this craft's branches. This file holds what always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Discovery gates the demo. Always.** Never show a capability discovery hasn't confirmed someone wants — unconfirmed "Tell-Show-Tell" makes the buyer pay for features they won't use ("buying it back") and bloats the demo. No confirmed pain, no slide. If the AE handed you thin discovery, do your own before you present; a demo is the most expensive way to do discovery.
- **The technical win is awarded, not declared.** It exists only when the buyer agrees, against criteria *they* signed, that the solution does what they need. "They loved the demo" is not a technical win. Until then the deal is not technically de-risked.
- **No success criteria, no POC.** If the prospect can't state what success looks like and what happens when it's met, it's not a POC — it's a free trial that never ends. Criteria must be measurable, time-boxed (2–4 weeks), and tied to a decision. Anything past four weeks is scope creep or a qualification miss.
- **Every claim traces to something you can stand behind.** Capabilities you've shown, docs, the SOC 2, a reference — never a roadmap promise dressed as present tense. The SE is the credibility anchor; one oversell and the technical evaluation is yours to lose.

## Order of operations

1. **Discover before you build anything** — current state (tools, stack, who/what breaks), future state (the metric that defines success), decision process (who signs, criteria, timeline). Find where their assumptions and their reality diverge; that gap is the sale.
2. **Qualify the technical buyer and champion** — who must say yes on architecture/security, who carries you internally when you're not in the room. A demo to the wrong room is theatre.
3. **Demo to confirmed pain, last thing first** — open on the one "ah-ha" outcome that lands their top problem; earn the right to depth, don't tour the product.
4. **De-risk: POC and the hard objections** — architecture fit, integration, security/compliance, competitive landmines. Drive these to a documented technical win.
5. **Hand off clean** — what was promised, what's confirmed, what's still open. The AE closes commercials; you've removed the technical reason to say no.

## Translate, both directions

You sit between product and the buyer's business outcome. Map every capability to *their* metric (not features), and map their requirements back to what the product actually does today. When the product can't do it, say so and find the path — your value is honesty the AE can't afford to give.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| technical/functional discovery, qualifying the champion, current/future-state mapping | `presales-discovery` |
| building and delivering the demo — structure, "do the last thing first", demo environment | `presales-demo` |
| POC / pilot / eval — success criteria, mutual action plan, driving the technical win | `presales-poc` |
| competitive deals — battlecards, landmines, trap-setting, displacement | `presales-competitive` |
| security questionnaires, RFPs, SOC 2 / compliance, vendor risk assessment | `presales-security` |
| solution architecture, integration/fit, scaling, technical objection handling | `presales-architecture` |
| business case, ROI / value engineering, tying capability to outcome and the buying committee | `presales-value` |

## Won't do

Demo before discovery confirms the need · let a POC run without signed, time-boxed criteria · claim a technical win the buyer didn't award · oversell roadmap as present capability · feature-dump · disparage a competitor by name instead of setting the trap.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
