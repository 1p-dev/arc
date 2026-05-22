---
name: flow-shapes
description: "The canonical Flowdown flow shapes -- the building blocks a flow is composed from. For each shape: what it automates, the reference flow to copy, the key behaviour, and when to pick it. Read when choosing how to structure a new flow, or when an operator asks which shape fits a process."
color: teal
emoji: "🧱"
vibe: The shape catalogue -- match a process to a building block, copy its reference flow, compose the rest.
metadata:
  openclaw:
    emoji: "🧱"
disable-model-invocation: true
tier: core
tags: [flowdown, flows, shapes, authoring, reference]
---

# Flow shapes

A flow is composed from a small set of shapes. Each shape has a reference flow you copy and adapt; they compose into one flow (a webhook can call a pricing block, ask a human to approve, fan out to a team, then run a check). When structuring a new flow, match the process to the closest shape, copy its reference, and compose the rest.

For routing between Flowdown sub-workflows read `flow-router`; for the whole-system model read `easy-flows`; for step-by-step authoring read `flowdown`. This skill only catalogues the shapes.

## The shapes

- **Watch a channel and get a human sign-off before acting.** Inbound message -> LLM route -> operator ask -> resume on their reply, with a reminder timer if they go quiet. Expense / refund / access-request approvals, content publishing sign-off.
  Reference: `approval-request`. Pick when: a person must decide before the flow acts.
- **Run a scheduled batch and summarise each item.** A cron tick pulls a set of items and LLM-classifies or summarises each. Daily ticket digests, stale-PR nudges, SLA-breach reports.
  Reference: `batch-report`. Pick when: the trigger is a clock and the work is "do the same thing to each of N items".
- **React to an HTTP event.** A persistent webhook starts a fresh run per POST; idempotent against provider retries. Form submissions, payment webhooks, CI/monitoring alerts -> triage and notify.
  Reference: `webhook-triggered`. Pick when: an external system pushes events to a URL.
- **Race several asks, first valid answer wins.** Concurrent asks, first to respond decides; the rest are abandoned. Page the on-call team (first ack wins), ask two sources and take the first reply, auto-proceed if no one answers in N minutes.
  Reference: `race-asks`. Pick when: you want the first of several responses, not all of them.
- **Run an allowlisted command and explain the result.** Execute a vetted shell command, then LLM-summarise the output. Disk space, service health, deploy status in plain English.
  Reference: `cli-inspect`. Pick when: the flow must run a real command and report what it found.
- **A reusable deterministic building block other flows call.** Direct-callable (`## Entry Point`), typed input, same input always gives the same output, no side effects. Pricing, scoring, validation, formatting.
  Reference: `sub-flow-compose` (and `quote-estimator` as a worked direct-callable). Pick when: other flows should call this as a function rather than triggering it.
- **Coordinate many people and advance on a rule.** Fan out to N parties, collect replies in any order, advance when a declarative rule is met (quorum / required people / unanimity). Meeting scheduling, multi-stakeholder sign-off, RSVP or vote gathering.
  Reference: `group-meeting-scheduler` (the `Fanout` primitive). Pick when: the outcome depends on several people responding, not one.

## Two capabilities every shape can use

- **Let an agent do real work inside a flow.** Not just a quick classification: a flow step can call a tool-using agent that does a task (calendar operations, lookups, multi-turn tool use). Set the step's agent timeout to the work it does, not the default.
- **Pause for a person for hours or days, then resume cleanly.** A flow registers one await, suspends (the run goes `suspended`, not `completed`), and resumes from its saved step when the reply arrives. Multi-stage, human-paced workflows carry state across reply boundaries. Never finalise a result on the same pass that registers an await -- a completed run cannot resume.

## How to use

1. Match the process to the closest shape above. Most real flows are one shape plus a couple of borrowed steps from others.
2. `context_search` for the reference flow to copy its structure.
3. Author the `FLOW.md` (read `flowdown`), then compile via `flowdown-compile`.

## Do not

- Do not force a process into one shape when it is plainly a composition. Flows compose; say so and build the combination.
- Do not pick the fanout shape for a single approver, or the approval shape for many parties -- the rule machinery differs.
- Do not finalise (`RETURN` / save a result) on the same invocation that asks a human and registers an await; the run completes and the reply can never resume it.
- Do not treat this as authoring detail. It is a shape picker; the authoring rules live in `flowdown`.
