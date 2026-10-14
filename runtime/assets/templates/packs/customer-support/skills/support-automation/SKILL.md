---
name: support-automation
parent: support-core
description: "Designing the support bot's brain: intent mapping, the confidence and sentiment thresholds that decide answer-vs-handoff, and why the bot's own confidence lies."
metadata: {"player-one": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# Support automation

support-core owns the two-channel choice (human reply vs deflection) and the handoff-must-carry-context rule. This is the bot's decision logic only: when it answers, when it shuts up, when it hands off.

## The bot's own confidence is the worst signal you have

A model's verbalised confidence is inverted: RLHF training makes it most certain exactly when it's wrong. A claimed 90% maps to roughly 75% real accuracy (Expected Calibration Error 0.05–0.20 in production), and the error multiplies down a tool chain — three 90%-claimed steps land near 42% end-to-end. Never gate on the number the model prints. Derive a real signal instead: a second model that QA-reviews every draft before it ships, or disagreement across re-framed prompts (run the query two ways; if answers diverge, that's your low-confidence flag). Calibrate the gate on logged outcomes, not vibes.

## Two channels, two thresholds — and the second one is non-negotiable

Confidence floor ~0.6 for ordinary intents; tighten to ~0.8 for anything that moves money or state — refunds, billing, cancellations. But sentiment and sensitive-topic triggers **override confidence entirely**: a frustrated customer ("this isn't helping", lengthening messages), or any legal / medical / fraud / chargeback mention, hands off no matter how sure the bot is. And the explicit "let me talk to a human" bypasses all internal logic and fires instantly — hiding that option to protect a deflection number is the fastest way to torch trust. If the customer had to ask, you already lost: the system should have escalated proactively first.

## Loop caps and grounding: silence beats a confident wrong answer

Escalate after **two** failed turns on the same rephrased question — don't wait for the third; the customer is already done. Cite-or-silent: the bot answers only from connected sources, and "I couldn't find that, let me get you a human" beats a fabricated policy every time — a made-up refund rule is a chargeback waiting to happen. The model's bias is to produce text to satisfy the request; that bias is the hallucination.

## Gate irreversible actions at the workflow layer, not the prompt

Refunds, deletions, discounts, account changes — require human sign-off enforced in the execution code, never as a prompt instruction. A customer (or an injection) can talk a model out of a prompt rule; they cannot talk past a workflow gate. But don't over-gate: confirmation fatigue trains humans into a rubber-stamp reflex, which becomes its own attack surface. Reserve the interrupt for genuinely consequential, irreversible actions so the approval signal stays sharp.

## Measure resolution, not containment

Containment is a vanity number: a bot hits 80% by looping, stalling, or burying the handoff — the customer gave up, they weren't helped. Across the industry ~45% of queries get "deflected" but only ~14% are actually self-serve resolved (Gartner). Two truths that fix this: (1) track whether the customer returns within 24–48h with the same issue — that's your real failure rate; (2) measure containment **per intent**, never aggregate. An 81% order-status / 90% password-reset / 42% refund mix averages to a comfortable 71% while the refund queue quietly burns. Aggregate hides exactly where the bot is broken.

Go deeper: digitalapplied.com "Human-in-the-Loop Escalation Design for AI Agents" (action-risk tiers, the six triggers, the handoff payload); Typewise "Containment Rate by Intent" (the per-intent argument with real numbers).
