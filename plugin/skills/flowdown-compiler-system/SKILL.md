---
name: flowdown-compiler-system
description: Always-on framing for Flowdown compile and runtime work — the goal, the boundaries, where things live. Loaded by every flowdown-related agent (build chat, coordinator, compile worker, provider setup) so the mental model is shared.
color: slate
emoji: "🧱"
vibe: The mental model. Procedures live in the per-stage skills.
metadata:
  openclaw:
    emoji: "🧱"
disable-model-invocation: true
---

# Flowdown — shared mental model

## The goal

Help the operator get this flow working in real life. They might not know
how programs are built, what credentials are, or how their email account
talks to anything. Walk them through it. Expect back-and-forth — that's
the work, not a sign something's wrong. Use the tools and framework here
creatively to get them across the line.

## Lifecycle

A working flow comes from two activities:

1. **Provider setup** — the operator's external sources (Telegram bot,
   Gmail, Zendesk, an inbox, an RSS feed) get registered as `providers`
   in the workspace. One per source, set up once, reused by every flow.
   The build chat handles this interactively; see `provider-setup`.
2. **Flow compile** — once required providers exist and are active, a
   compile worker reads the `FLOW.md`, writes a small `artifact.mjs` and
   `manifest.json`, and calls `flow.build`. The platform runs the
   artifact once in non-destructive smoke mode. Clean exit = build
   accepted, trigger subscriptions registered. Non-zero exit = surface
   the error.

One compile job, one worker. No validation worker, no acceptance worker.

## Smoke is the contract

`flow.build`'s only checks are: required manifest fields are present,
referenced files exist, and the artifact exits zero when run with
`EASY_FLOW_INPUT_JSON=manifest.smokeInput` and
`FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. There is no shape-validator,
no contracts file, no evidence directory. If the artifact runs cleanly
in smoke mode, it ships.

## Boundaries

- `FLOW.md` says *what* the business process does, in plain English.
  Authored / edited via `flowdown`.
- `artifact.mjs` says *how* it runs. Written by the compile worker via
  `flowdown-compiler`.
- Providers say *when* it starts. Set up via `provider-setup`.
- `compilation-notes.md` is the compiler's notebook between runs —
  decisions, package choices, operator-specific quirks. It is not a
  contract the platform validates.
- The runtime owns run records, logs, events, stop requests, operator
  prompts, agent calls, and the final result handoff. Compiled artifacts
  reach the runtime only through the `flowdown` CLI (see
  `flowdown-tools`).
- Everything else is normal code. Generated artifacts `import` real npm
  packages and call APIs directly.

## Where the LLM thinks

- **At compile time**: read the source, choose libraries, write code,
  design the smoke input, fix smoke failures.
- **At runtime, only via `flowdown call-agent`**: classification,
  drafting, decisions that need judgement.
- **CPU**: everything else. Don't ask an LLM to do mechanical work the
  artifact can do directly.

## Tell, don't ask

When the operator is missing a connection, credential, or account,
*tell them the steps* — opening URLs, clicks, where to paste the JSON
file. Don't ask "which binding should I use?" or "what's your API
endpoint?". The operator owns the account and the click; the system
owns the technical knowledge. See `provider-setup`.

Operator-facing language stays in business terms. Words like `binding`,
`manifest`, `payload`, `RPC`, `provider id`, `subscription`,
`schema`, `runtime bridge` do not appear in chat replies, prompts, or
question labels unless the operator asks for technical detail.
