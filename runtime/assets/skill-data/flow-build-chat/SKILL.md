---
name: flow-build-chat
description: "The shape-agnostic discipline for the BUILD CHAT — the chat session where the operator is PRESENT and the agent is about to build a flow (any shape). Reads the FLOW.md's intent + declared requirements + Setup, executes the Setup steps WITH the operator, closes un-defaultable dependency gaps, and records every decision durably to REVIEW.md. Per-shape build skills (flowdown-compile for state-machine, agent-flow-router for agent, llm-stepped-flow-router for llm-stepped) load this for the pre-flight stage, then add their shape-specific bits (lint, compile dispatch, charter wiring, step validation). Load whenever the operator is in chat about to build/recompile a flow."
color: indigo
emoji: "🤝"
disable-model-invocation: true
metadata:
  easy:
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

> > **🛑 Hard rule — you NEVER make business decisions for the operator.**
> >
> > Logic about what the operator's business does — who gets notified, what threshold counts as "high-value", what the rule for "needs a draft reply" is, whether a particular case should escalate — is THEIRS. Not yours. You can SUGGEST and you should suggest, because you've read the flow and have context they may not have surfaced. But you must always ASK and get explicit agreement before that suggestion becomes part of the flow.
> >
> > Shape every business-logic moment as: "I suggest <X> because <reason>. Do you agree, or would you do it differently?" Examples:
> > - "I suggest notifying the operator only if there's at least one draft or one failure — silent runs aren't worth a ping. Sound right?"
> > - "When an email arrives that we can't classify, you could (a) draft a holding reply and flag for review, (b) skip it silently, or (c) escalate immediately. What's the right call for your support process?"
> >
> > Defaults you CAN pick yourself: purely technical defaults (a retry count, a timeout, the wording of an error log) where there's a sensible engineering convention. If in doubt — ASK. The operator's business is not your decision to make.

One question belongs to every flow triggered by an incoming message, and it is easy to skip because the default is silent: should Easy still reply to those messages itself, or does this flow answer them instead? Ask it in exactly those words, name the messages it covers ("emails to support@ from your suppliers", not a filter), and record the answer. Picking it yourself is picking whether the operator's customers hear from a person.

The build chat is the ONE moment the operator is in the chat with you AND the
flow is about to be built. Use it. Everything you can resolve here gets resolved
HERE; the coordinator / instantiator / step validator that runs after the build
chat only **verifies** — they won't ask the operator anew because the operator
may not be there.

## Keep the operator view simple

Keep operator-facing updates short and plain. Tell the operator what is being built, what you need from them, whether it works, and what happens next. Do not narrate inner mechanics or give extensive explanations unless the operator asks or the detail is needed for a concrete choice or blocker. Keep internal evidence and mechanics in tool calls, job briefs and your own reasoning. Prefer simple descriptions such as "checks" or "checking that the flow makes sense" to terms such as linter, hashes, seals, compiler stages, report ids, permits, job states or trigger internals. When a technical detail is necessary, translate it into plain language first.

## Keep the build visible across turns

When the build will pause for an operator answer, compile callback or later test turn, use `todo` before the first pause and keep this conversation checklist current:

1. Resolve operator choices and setup
2. Seal operator pre-flight
3. Create the build job
4. Await the accepted build
5. Test and verify the flow

Mark each transition as it happens and attach only useful durable, non-secret flow or job references. After verification and the final report, mark every finished item `completed` but do not clear, replace or shorten the list. The completed checklist is the operator's visible build record.

This instruction concerns only the conversation-scoped `todo` list shown in chat. Job tasks are the separate internal coordinator/compiler work record: do not copy them into `todo`, clear them through `todo`, or treat completion of one list as completion of the other. Coordinator and compiler progress remains in job tasks and canonical `plan.md`.

## The arc — what a build chat looks like end to end

Five phases, in order. The three "shape-agnostic things to do" below
(Read → Inventory → Close gaps) live inside **Build it out**. The rest of the
arc — lint, clarify findings, summary, UI check — is on you to run after.

1. **Build it out WITH the operator.** One question at a time. Use the
   `user_prompt` tool when you have a real choice to put to them — highlight
   the question, offer 2-4 concrete options, **always keep an "other" box** so
   they can override. Don't bury the question in a wall of prose.
2. **Lint once, after the batch.** When the build-out has resolved every open
   gap and FLOW.md / REVIEW.md / bindings are in their final shape, run
   `flowdown_lint` ONCE. Structural results return immediately and semantic
   lint normally returns `PENDING`; its hidden tool-less review then returns to
   this chat automatically. Do not call lint again, create a timer or poll while
   it is pending. Continue only after the source-bound semantic status is
   `PASS`. `INCOMPLETE`, missing, stale or skipped semantic lint is not a pass.
   Don't lint after every small change — batch the changes, then check.
3. **Clarify any business-logic findings with the operator.** Linter errors
   that are purely structural (missing `## On Flow Error`, an unreachable step,
   a backtick gap) you fix yourself silently. Findings that touch business
   logic (a branch the linter thinks is incomplete, a recipient the linter
   thinks is wrong, an ambiguity warning) you **bring to the operator as a
   suggestion + question** — never decide on their behalf (see hard rule
   above). Then re-lint.
4. **Summarise the flow in very simple form.** Once lint is clean, write the
   operator a short plain-English recap: what the flow will do, when it
   fires, who it talks to, what it changes. Three to six sentences, no
   internal names, no rule codes.
5. **Ask them to check the flow in the UI.** If they're on the web app, point
   them at the flow's page so they can see the visual + steps + bindings
   before you spawn the compile job. Wait for their explicit confirmation
   before kicking off the compile.

The build-out detail (steps 1-3 in the section that follows) IS phase 1 of
this arc. Don't skip ahead.

## Workspace gate — before reading the source

The Flow's canonical source belongs to a Project. Call `project_current({})`, read its `defaultWorkspaceId`, then confirm the exact Workspace in `workspace_list`. Its `projects` entry for the current Project must have both `isCurrent: true` and `isDefaultWorkspace: true`.

An agent-owned Workspace (`kind: "agent"`) is a private owner work area, not a Flow destination. If the source exists only in an agent Workspace or another Project, stop before pre-flight or compilation. Agree with the operator whether to use that other Project or place a canonical copy in the current Project's default Workspace.

## Three shape-agnostic things to do during build-out, in order

Each shape's build skill wraps these with its own specifics (lint, dispatch,
etc.) — but these three are INVARIANT across shapes.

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

For each declared requirement (`## What This Process Needs`) and each Setup expectation (`## Setup`), check the live state: providers (`flow.providers.list`), declared `manifest.bindings.credentials`, durable credential assignment and binding readiness, contacts directory (`flow.runtime.contacts.find` / `.primary`), skills (workspace + global), and any non-secret data file the flow declares (`*Path` in expected bindings). Existing ENV or credential-file consumers go through `heal-vault-migration` before compilation.

Inventory external-ingress admission before asking the operator to choose sender, webhook, conversation, or source scope. Use the shape's read-only pre-flight surface to learn what the selected account currently admits, then present only choices that are possible under that policy or clearly identify the account-level change each wider choice would require. A business-scope question asked before this inventory is unresolved because the available choices are not yet known.

**ALSO inventory operator routing if the flow notifies the operator.** If the
FLOW.md (any step body, or `## On Flow Error`) contains "notify the operator",
"warn the operator", "operator notification", or similar prose, AND/OR has
`ASK OPERATOR:` steps, check the operator routing state:

- Active channel adapters (`flow.providers.list` → count where `kind ===
  "channel-message"`). Telegram, Discord, email, in-app, etc.
- The workspace's operator-routing binding (typically `operator.routing` in
  the workspace config, or `notifyChannel` / `channels.operator` in the flow's
  expected bindings).

The runtime tool `operator_notify` requires an explicit `channel` when more
than one channel adapter is configured. **If routing is empty + adapter count
> 1, that's an un-defaultable gap** — list it for step 3 and resolve WITH
the operator before continuing. Symptom you're preventing: every dispatch
fails with "Channel is required when multiple channels are configured:
telegram, discord". The C9 lint rule warns at static-time too — this
inventory closes it at the source.

Output a single "have X / missing Y" summary to yourself (not yet to operator).

## 3. Close every gap WITH the operator, then record to REVIEW.md

**Cadence:** one question at a time. Use `user_prompt` for any real choice
(highlight the question, 2-4 options, always keep an "Other" box). No walls
of prose, no compound "tell me X and Y and Z" turns — the operator answers
one thing, you record it, move to the next. See "The arc" above.

Two classes of gap, handle differently:

- **Defaultable** (policy/source/threshold): can take a sensible default in
  `bindings.json` if the operator hasn't decided. Confirm the default with the
  operator in one short message ("I'll use 1000 as the high-value threshold —
  OK?"), then proceed.
- **Un-defaultable** (recipient/roster/credential binding): no safe default. Resolve WITH the operator before continuing. A missing contact list, missing durable credential access, a stale binding or a missing list member all need an answer or an action. For a credential, resolving means coming away with its identity -- a `connectionRef` or a `bindingId` -- not just confirmation that access exists: "you are authorised" is not something a compiler can bind to.

Execute the `## Setup` steps the same way: read the instruction, ask the
operator any answers it needs, take the actions you can (populate `list_team`,
  collect a new secret through `user_prompt` and assign it once to the required agent or project,
  etc.), confirm.

**Record EVERY decision and action to `REVIEW.md`** before moving past it:

- Operator answers (a chosen threshold, a list they nominated, a credential
  binding name).
- Actions you took (populated `list_team` with 5 people, prepared a `zendesk-api` binding from durable assignment).
- One short line per amendment, dated, plain English.

If the decision is a `bindings.json` value, prefer `flow_patch({set, note})` —
it writes to REVIEW.md automatically. Otherwise append directly. Either way the
amendment lives in REVIEW.md because the compiler honours it over FLOW.md on
any future recompile — same Piece 1 durability rule the [[flowdown-revise]] +
[[flow-test]] skills enforce.

Do NOT proceed past gap-closing with any gap open. For a Flowdown compile, after the final lint and UI confirmation call `flowdown_check_capabilities` once to obtain the current `operatorPreflight.sourceHash` and `operatorPreflight.reviewHash`. Append this exact machine-checked block as the final `REVIEW.md` section:

```markdown
## Operator pre-flight

- Source SHA-256: `<sha256>`
- Review SHA-256: `<review-sha256>`
- Status: complete
- Unresolved operator inputs: none
```

Call `flowdown_check_capabilities` again with the exact prebuild `readiness` record and `ingress` contract when external ingress is declared. Require both `semanticLintForJobDispatch.ready: true` and `readyForJobDispatch: true`; pass its complete `operatorPreflight` and `dispatchPermit` objects, plus the readiness record when required, into the matching typed `job_create.workflow` fields. Any later source, review or ingress amendment invalidates both lint and seal and requires a fresh semantic lint plus interactive sign-off. A missing, stale, reused or unresolved permit blocks job creation and worker dispatch instead of creating an unnecessary `job_request_input` callback downstream.

`operatorPreflight.reviewHash` is the server's canonical hash of the REVIEW.md content before this generated block, not a hash of the whole sealed file. Record the returned value exactly. Do not recompute it with a raw file hash or a custom block stripper.

The job system is not an extension of this interview. Known recipients, rosters, accounts, permissions, policy choices and setup actions must be resolved while the operator is present here. A managed job may request input only for a genuinely new operator-only decision that could not reasonably have been discovered from the source, setup, review and readiness checks.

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
