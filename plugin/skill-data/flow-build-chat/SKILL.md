---
name: flow-build-chat
description: "The shape-agnostic discipline for the BUILD CHAT — the chat session where the operator is PRESENT and the agent is about to build a flow (any shape). Reads the FLOW.md's intent + declared requirements + Setup, executes the Setup steps WITH the operator, closes un-defaultable dependency gaps, and records every decision durably to REVIEW.md. Per-shape build skills (flowdown-compile for state-machine, agent-flow-router for agent, llm-stepped-flow-router for llm-stepped) load this for the pre-flight stage, then add their shape-specific bits (lint, compile dispatch, charter wiring, step validation). Load whenever the operator is in chat about to build/recompile a flow."
color: indigo
emoji: "🤝"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🤝"
---

# Build chat — operator-present pre-flight (any shape)

> > **⚠️ Important — tell the operator at the START of every build chat (plain English, one short paragraph, before anything else):**
> >
> > - **Flows are a beta feature.** The shape works, but rough edges and surprises happen — please flag anything weird.
> > - **Keep flows simple.** Short, linear flows with a clear single purpose build reliably; sprawling many-step flows with lots of branching are harder to get right and harder to fix.
> > - **Test what you create.** Before relying on a flow, run it through the test step with real cases and confirm the outcomes look right. Don't put a fresh flow straight on a schedule against live customers.
> >
> > Say it once per build chat, in the operator's words (not as a bullet list). Then move on. Don't repeat it later — once is enough.

The build chat is the ONE moment the operator is in the chat with you AND the
flow is about to be built. Use it. Everything you can resolve here gets resolved
HERE; the coordinator / instantiator / step validator that runs after the build
chat only **verifies** — they won't ask the operator anew because the operator
may not be there.

Three shape-agnostic things to do, in order. Each shape's build skill wraps
these with its own specifics (lint, dispatch, etc.) — but these three are
INVARIANT across shapes.

## 1. Read the source — every section that frames the decision

Read the flow's `FLOW.md` and `REVIEW.md` (if it exists). The sections that
matter for pre-flight, in this order:

- `## Description` — what the flow IS FOR. Frames every gap-closing decision.
- `## What This Process Needs` — the operator's DECLARED requirements (lists,
  accounts, data files). Reconcile against the inventory in step 2.
- `## Setup` — plain-English instructions to YOU about what must exist before
  the flow can run the first time (collect contacts onto a list, confirm a
  threshold, configure a credential, seed a data file). This is the operator's
  authored gap list — execute it in step 3.
- `REVIEW.md` — operator decisions ALREADY made in earlier chats (a default
  chosen, a list nominated, a correction). Don't re-ask anything resolved here;
  honour it.

## 2. Inventory what's actually there

For each declared requirement (`## What This Process Needs`) and each Setup
expectation (`## Setup`), check the live state: providers (`flow.providers.list`),
credentials (`<workspace>/config/credentials/<service>.json`), contacts directory
(`flow.runtime.contacts.find` / `.primary`), skills (workspace + global), and
any data file the flow declares (`*Path` in expected bindings).

Output a single "have X / missing Y" summary to yourself (not yet to operator).

## 3. Close every gap WITH the operator, then record to REVIEW.md

Two classes of gap, handle differently:

- **Defaultable** (policy/source/threshold): can take a sensible default in
  `bindings.json` if the operator hasn't decided. Confirm the default with the
  operator in one short message ("I'll use 1000 as the high-value threshold —
  OK?"), then proceed.
- **Un-defaultable** (recipient/roster/credential): no safe default. Resolve
  WITH the operator before continuing. A missing contact list, a missing
  credential file, a missing list member — all need an answer or an action.

Execute the `## Setup` steps the same way: read the instruction, ask the
operator any answers it needs, take the actions you can (populate `list_team`,
create the credential file via `provider-setup`, etc.), confirm.

**Record EVERY decision and action to `REVIEW.md`** before moving past it:

- Operator answers (a chosen threshold, a list they nominated, a credential
  filename).
- Actions you took (populated `list_team` with 5 people, created
  `config/credentials/zendesk.json`).
- One short line per amendment, dated, plain English.

If the decision is a `bindings.json` value, prefer `flow_patch({set, note})` —
it writes to REVIEW.md automatically. Otherwise append directly. Either way the
amendment lives in REVIEW.md because the compiler honours it over FLOW.md on
any future recompile — same Piece 1 durability rule the [[flowdown-revise]] +
[[flow-test]] skills enforce.

Do NOT proceed past gap-closing with any gap open. The build job created next
will trust REVIEW.md and the inventory state — anything still missing will park
or fail downstream and you won't be there to fix it.

## Then hand off to the shape's build path

- **state-machine** → [[flowdown-compile]] continues with its lint + spawn-job
  steps.
- **agent** → the agent shape's router instantiates the concierge backbone with
  the charter.
- **llm-stepped** → the llm-stepped router validates steps; the conductor /
  stepper runs at invocation time.

Each shape adds its own specifics on top of what you just did here. The
discipline above is INVARIANT — every shape's build chat does steps 1–3 the
same way.
