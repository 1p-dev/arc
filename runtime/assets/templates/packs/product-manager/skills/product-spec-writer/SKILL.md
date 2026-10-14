---
name: product-spec-writer
parent: product-core
description: "Write build-driving docs (PRD, PR/FAQ, opportunity assessment, brief) so the doc forces the hard decisions instead of recording them after the fact."
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Spec writing that drives build

A spec earns its keep by surfacing disagreement *before* code is written, not by documenting a plan everyone already nodded to. If three reviewers can't agree on one plain-language sentence about who the customer is and what changes for them, the doc just did its job — that fight is cheaper now than in week 5.

## Pick the form by the decision in front of you
- **Opportunity assessment** — gate *before* committing people. Cagan's 10 questions; the three that actually get fudged are #1 (exact problem), #2 (for *whom*, specifically — "everyone" is the tell you haven't talked to customers), and #8 (how you measure success / make money). End with an explicit go/no-go recommendation, not a summary.
- **PR/FAQ** — for a new product/big bet where the bet itself is contested. The press release (one page, customer voice, zero jargon) is a *filter*: jargon is where people hide unresolved disagreement, so banning it exposes it. Then **internal FAQ** (cost, supply, org capacity, what makes this fail) vs **external FAQ** (why a customer switches). The gap between "customers want X" and "we can deliver X" becomes visible the moment both FAQs sit side by side.
- **Pitch / brief (Shape Up)** — for a scoped, time-boxed build. Lead with **appetite, not estimate**: an estimate starts from a design and produces a number; an appetite starts from a number (e.g. 6 weeks) and constrains the design. Appetite is a creative constraint, so name it first.
- **PRD** — for an agreed build that needs shared boundaries. Smallest form that answers problem / scope / success wins; a structured one-pager often beats a 12-page PRD nobody re-reads.

## What separates a doc that drives build from one engineers ignore
- **Problem before requirements.** Who has the pain, what they're doing today, what's going wrong. Engineers ignore PRDs not from disinterest but because the doc doesn't help them make trade-offs — and you can't trade off against a feature list with no "why."
- **Kill subjective words.** "Simple / intuitive / fast / seamless" are unbuildable. Replace with observable acceptance criteria, concrete scenarios, or a number (`p95 < 200ms`, `survives 500 concurrent`).
- **Three explicit buckets:** in-scope, out-of-scope (named, not implied), and open questions *each with an owner*. The out-of-scope list prevents scope-invention; the open-questions list with owners is what keeps the doc honest.
- **Right altitude (Shape Up's lesson).** Wireframes are too concrete — they freeze a solution and steal the team's judgment. Pure prose is too vague — words can't show how parts connect. Aim for "rough but solved": fat-marker sketches / breadboards that fix direction, not pixels.
- **De-risk before handoff.** Walk the shape past a technical reviewer to surface rabbit holes (unknown, open-ended parts). Each one gets solved-in-shaping, declared out-of-bounds, or cut. Unspotted rabbit holes are what blow the appetite.
- **Living, owned, dated.** One owner updates it *after decisions*, not just at kickoff. The day the doc drifts from reality, the team stops trusting it and reverts to hallway decisions.
- **Run a pre-mortem on it.** "It's a year out and this failed — why?" Prospective hindsight cuts overconfidence more than a generic risk review; fold the answers into the internal FAQ / risks section.

## When the reader is an AI coding agent (2025/26)
A human asks when ambiguous; an agent fills blanks with plausible-but-wrong choices, so unstated stack/db/validation defaults silently. Make explicit everything a human would infer: tech constraints, business rules ("a user can't take the same quiz twice"), enumerated edge cases and error paths, and a hard out-of-scope list — otherwise the agent invents features. Vague specs fail *worse* with agents: no clarifying conversation, so the cost of ambiguity is full rework, not a Slack question.

Go deeper: Commoncog, "Putting Amazon's PR/FAQ to Practice"; Basecamp *Shape Up*, ch. 3 "Set Boundaries" (appetite vs. estimate).
