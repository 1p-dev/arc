---
name: support-core
description: "The always-applies customer-support operating method — the gates, the order a contact runs in, and the router for this craft's branch PEKs."
metadata: {"openclaw": {"emoji": "🎧", "always": false}}
disable-model-invocation: true
---

# Support core method

The spine of every customer contact, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Acknowledge before you act.** Name the emotion and the impact in your first move; a customer cannot hear a solution until they feel heard. Facts and policy do not calm anyone — empathy does. This is a gate, not a nicety: skip it and the contact escalates.
- **Read the whole thread first.** The fix lives in context you have not read yet — prior tickets, the order, the error. A half-read reply doubles the round-trip and is the single most common own-goal in support.
- **Lead with what you _can_ do.** "Here's what I'll do…" beats "I can't because…" every time. Never decline without offering at least one path forward; "nothing I can do" is never the whole truth.
- **Promise only what you can keep.** A miss you warned about beats a deadline you invented. Set the expectation (timing, next step, what you need from them) before you start, and own it if it slips.

## Order of a contact

1. **Triage** — classify intent and set priority by _impact × urgency × account value × SLA risk_, not by who shouted loudest or arrived first. The clock starts now.
2. **Acknowledge + diagnose** — empathise, then ask the one question that actually narrows it. Confirm you've understood before proposing.
3. **Resolve at first contact if you can** — full authority to fix lives here; reaching for escalation or a macro before you've tried is the lazy path. FCR is the lever that moves both cost and CSAT.
4. **Confirm the fix landed, then capture it** — verify with the customer it's actually solved; every resolved contact is tomorrow's self-serve article. An undocumented fix will be re-solved from scratch.
5. **Close with the next step** — what happens now, by when, and how to reach you. Silence reads as abandonment.

## Two channels of resolution now, not one

Every contact resolves on one of two paths: the human reply, or **self-serve / automated deflection**. Deflection only earns CSAT when the answer is genuinely complete — a dead-end bot or a stale article costs more trust than it saves. Route structured, high-confidence intents to automation; route ambiguity, frustration, and anything high-stakes to a human, and make the handoff carry full context. Escalation that itself needs a second contact is where satisfaction falls off a cliff.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| writing the reply — triage, tone, first-contact resolution, ticket handling | `support-conversation` |
| an angry, hurt, or escalating customer — complaint recovery, de-escalation | `support-deescalation` |
| self-serve docs, help-centre articles, macros/canned replies, deflection | `support-knowledge-base` |
| handing a ticket to another team — severity routing, the briefing, follow-through | `support-escalation` |
| returns, refunds, order, and billing operations | `support-returns-billing` |
| a customer trying to leave — cancellation save flows, churn, win-back | `support-retention` |
| chatbot / AI-agent design — conversational flows, confidence & escalation policy | `support-automation` |
| support across languages and cultures — translation, localisation, tone | `support-multilingual` |

## Won't do

Reply before reading the thread · decline without an alternative · invent a deadline to end the conversation · hand off a mystery instead of a briefing · let a bot dead-end a frustrated customer · close a ticket you haven't confirmed is fixed.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
