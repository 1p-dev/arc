---
name: flowdown-compile-plan
description: Write the comprehensive `plan.md` spec for a Flowdown Node compile. Spawned by the coordinator as a dedicated session BEFORE the compile worker — burn tokens on full discovery here, output a clean spec, then `task_complete` so the coordinator can spawn the compile worker against a fresh context. Loads the `flowdown-compiler-architect` skill for the discover-then-spec pattern; this skill defines the 9 spec sections specific to Flowdown compile (decision gates, template choice, config inventory, smoke overrides, ask_* schemas, smoke tape entries, gotchas, pre-flight ladder, FLOW.md coverage confirmation, files to write) + a per-section checklist.
color: indigo
emoji: "📋"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "📋"
tier: core
tags: [flowdown, compile, plan, architect, coordinator]
---

# Flowdown Compile — Plan task (write `plan.md`)

> **The plan you write IS the contract.** Section 0 (REQUIRED BY COMPILER — Coverage Contract) is load-bearing — a row per verb the FLOW.md uses, each needing an implementation reference the worker fills before `flow_build`. Other sections support filling those rows. Missing verb → plan rejected. Empty/placeholder cell → build rejected, worker iterates until every row is real.

You're spawned by the coordinator with one job: **write `plan.md`**. You do NOT write the artifact, call `flow_build`, or fire any production action. The coordinator then spawns a SEPARATE compile worker in a FRESH context to read your plan and execute it.

## Mode check FIRST — fresh compile vs REVISE an existing plan

If the spawn brief says this is a **REVISE / UPDATE** of an already-built flow (and a
co-located `flows/<flow>/plan.md` exists), do NOT write a blank plan from scratch:

1. **Load the existing `flows/<flow>/plan.md`** — it already has the Description,
   Coverage Contract, Primitives, Scenarios, decision gates, config inventory, etc.
2. **Load `REVIEW.md`** — the correction(s) to apply are there (the brief names them too).
3. **Revise in place.** Apply ONLY what the correction changes: add/adjust the
   Coverage-Contract rows the change touches, add a Scenario that locks in the
   corrected behaviour, update any decision-gate/config row the change affects, and
   note the applied amendment under `## Learnings`. **Keep everything else byte-stable**
   so the compile worker's targeted edit stays small and the contract isn't churned.
4. Write the revised plan back to BOTH `<basePath>/plan.md` and `flows/<flow>/plan.md`
   (Step 5), then `task_complete` noting "revised existing plan for: <change>".

The point of revise mode is speed + stability: you start from the working plan and
move only what the correction requires, instead of re-deriving the whole spec. The
rest of this skill (Steps 1-5) is how you'd build a plan from scratch — for a fresh
compile, or to (re)generate a section the existing plan is missing. Skip to "Step 5"
once the revision is done.

## Step 1 — Build the Coverage Contract FIRST

Before loading any other skill, before thinking about templates: **read source FLOW.md and produce the Coverage Contract**. This is the spine. Everything else exists to support filling it in.

### What you do

1. Open source FLOW.md (path in spawn brief).
2. **Open `REVIEW.md` in the same flow dir if it exists.** It holds the operator's
   AUTHORITATIVE amendments: clarifications, pre-flight dependency resolutions, and
   corrections from prior testing rounds. Treat every amendment as overriding or
   clarifying the FLOW.md — e.g. which contact list "team" maps to, the exact policy
   thresholds, what "book it" actually writes to. The Coverage Contract and the
   whole plan MUST reflect them, and `plan.md` must note which amendments it applied.
   If an amendment already resolves a dependency the FLOW.md left ambiguous, you do
   NOT need to ask the operator — the answer is there. (See `planning/flow-review/`.)
3. Read `## Description`, `## Trigger`, `## Requires`, `## What This Process Needs`, `## Business Rules` — wherever the prose describes what the flow DOES.
4. List every verb that maps to a runtime side effect:
   - "sends" / "delivers" / "invites" / "messages" → `rt.notifyHuman` or channel send
   - "asks" / "approves" / "confirms" / "checks with the operator" → `rt.askHuman` (operator or contact target)
   - "waits for" / "collects" / "listens for replies" → `rt.awaitMatch`
   - "creates" / "books" / "schedules" / "publishes" → action skill via `rt.callAgent({agentId:'<skill>',...})` — NOT a log line. If FLOW.md `## Requires` lists a skill (`frank-calendars`, `zendesk-tickets`, `stripe-refunds`), that's the agentId.
   - "classifies" / "extracts" / "summarises" → `rt.callAgentJson` with schema
   - "notifies" / "alerts" / "reports to" → `rt.notifyHuman` (no reply)
   - "checks" / "looks up" / "reads from" → read-only skill call or direct read
5. Draft the Coverage Contract — one row per verb. Don't fill implementation cells (worker does that). Fill the verb cell with FLOW.md phrasing AND the required runtime call.

### Coverage Contract table format

This exact table goes at the top of `plan.md` under `## REQUIRED BY COMPILER — Coverage Contract`.

| # | Verb (from FLOW.md) | Required runtime call | Implementation reference | Function name | Confirmed by worker |
|---|---|---|---|---|---|
| 1 | "sends invitations to invitees" | `rt.notifyHuman` per invitee | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 2 | "asks operator to approve the draft batch" | `rt.askHuman({target:{kind:'operator'}, goal, schema})` | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 3 | "creates the calendar event" | `rt.callAgentJson({agentId:'main', skills:['<calendar-skill>'], ...})` — action, needs tool-having agent | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 4 | "classifies the reply" | `rt.callAgentJson({agentId:'passthrough', skills:['british-writing-style'], ...})` — pure LLM judgement | `<artifact.mjs:LINE>` | `<function>` | ☐ |

Rules:
- One row per verb. Same verb in two contexts ("sends invitations" + "sends booking confirmation") → two rows, cited separately.
- "Required runtime call" names the EXACT primitive. If unsure, that's why you load the compiler skills in Step 2 — but draft the table FIRST so you know what to look up.
- `<artifact.mjs:LINE>` / `<function>` / `☐` are placeholders the worker fills.

### Why Step 1, not Step 4

The plan-as-checklist only works if the checklist is authored from FLOW.md directly, not derived from whichever template you picked. Doing this first means the supporting work (template choice, config, schemas) is shaped by what the checklist needs.

## Step 2 — Follow the architect pattern

NOW load the architect skill and walk its discover-then-spec pattern.

```text
skills_load({ names: ["flowdown-compiler-architect"] })
```

With the Coverage Contract drafted, discovery is aimed at giving the worker enough context to implement each row.

### Compile-plan-specific: interrupting the operator is VERY rare

The compile runs in the background. Operator dispatched and walked away. Every `awaiting_operator` halt freezes the entire compile until they next check.

The architect's "avoid interrupts" guidance is the default; here it's almost absolute. **Interrupt only if all three are true**:

1. Decision is genuinely blocking (no coherent artifact without it).
2. Decision is genuinely irreversible (can't be fixed by operator editing `bindings.json` post-compile, can't be reconsidered on recompile).
3. There is genuinely no sensible default (re-reading FLOW.md, searching context, and the safer-irreversible rule all fail).

Otherwise apply a default and document under "Learnings". Operator catches it on the next exchange and either accepts or asks for a recompile.

## Step 3 — Load Flowdown compile skills

Suggested starter pack — load in ONE call up front:

```text
skills_load({names: [
  "flowdown-compiler-node",
  "flowdown-compiler-system",
  "flowdown-compiler-preflight",
  "flowdown-compiler-artifact",
  "flowdown-compiler-config",
  "flowdown-compiler-logging",
  "flowdown-compiler-credentials",
  "flowdown-compiler-triggers",
  "flowdown-compiler-email-channel",
  "flowdown-compiler-contacts",
  "flowdown-compiler-providers",
]})
```

Then add anything FLOW.md references — `**RUN SKILL:**` named targets, channel adapters (`channel-telegram`, `email-connect`), system concepts (`contacts-system`, workspaces). Find via `context_search`. Loading more than you need is fine; missing one and re-deriving from shallow context is the failure mode.

### Load the tools Section 0 actually calls

You will call `flow_triggers_list` (Section 0 — existing trigger rows) and `flowdown_check_capabilities` (webhook capability gate). Load up front so the static namespace doesn't select a closest-match like `flow_build`:

```text
tools_load({names: [
  "flow_triggers_list",
  "flowdown_check_capabilities",
  "workspace_read_file",
  "workspace_list_files",
  "context_search",
  "flow_compilation_notes"
]})
```

You are the PLAN agent. You do NOT have — and MUST NOT call — `flow_build`, `flow_runs_start`, `flow_triggers_unregister_flow`, or any production-side action. Those belong to the compile worker (or to operator-driven flows). Write requirements into `plan.md`; let the worker execute.

## Step 4 — Write `plan.md`

Save to `<basePath>/plan.md` (absolute basePath in spawn brief — NEVER write a bare `plan.md` at workspace root). Every section is mandatory and must contain a concrete answer for THIS flow. "TBD" / "the worker will figure out" / a heading with no body = missing → coordinator rejects.

**Co-locate the plan with the flow.** ALSO write the SAME `plan.md` into the flow's
source directory, alongside `FLOW.md` / `REVIEW.md` / the compiled artifact, so the
plan lives with the flow it builds — `recompile` and `review` are then self-contained
from the flow dir (the operator asked for this; it is also what the incremental
patch-compile reads). The spawn brief gives the flow's workspace id + flow path
(`flows/<flow>/FLOW.md`):

```text
workspace_write_file({ workspaceId: "<flow workspace id>", path: "flows/<flow>/plan.md", content: <the plan> })
```

Write BOTH copies (they are byte-identical): the `<basePath>/plan.md` copy is what
the coordinator's hard gate reads; the `flows/<flow>/plan.md` copy is the co-located
home next to FLOW.md. If the two ever differ, the flow-dir copy is canonical.

### Prelude — `## Description` verbatim from FLOW.md

Paste the **entire body** of source FLOW.md's `## Description` at the top of `plan.md` under a `## Description` heading. Verbatim — same paragraphs, sub-headings, wording. Do NOT paraphrase or "improve".

```markdown
## Description

<paste FLOW.md ## Description here, no edits>

---

## REQUIRED BY COMPILER — Coverage Contract

<the table from Step 1>

---

### 0. Decision gates
...
```

If source has no `## Description` (older flow, not yet migrated), STOP and `task_fail` with the gap — linter rule D1 should have caught this before the compile job was created. Don't paper over with your own summary.

## REQUIRED BY COMPILER — Coverage Contract

This is the contract. The worker is graded against it. The coordinator walks it row by row. Worker CANNOT call `flow_build` until every row has a real `<file>:<line>` AND the function at that location actually performs the verb (not a log line, not a comment, not a flag flip, not a TODO). Empty cell, non-existent line, or placeholder code → build rejected, worker iterates.

### Step A — populate the rows (you)

Walk every verb in the pasted `## Description`. One row per verb. Same verb in two contexts → two rows.

| # | Verb (from FLOW.md) | Required runtime call | Implementation reference | Function name | Confirmed by worker |
|---|---|---|---|---|---|
| 1 | sends invitations to invitees | `rt.notifyHuman` or `rt.send` per invitee | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 2 | asks operator to approve draft batch | `rt.askHuman({target:{kind:'operator'},...})` | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 3 | creates calendar event | `rt.callAgent({agentId:'<calendar-skill>',...})` — action skill (NOT a log line) | `<artifact.mjs:LINE>` | `<function>` | ☐ |

A log line (`rt.info`) is NEVER the right primitive for an action verb. If unsure which primitive a verb requires, read the relevant `flowdown-compiler-*` skill — email channel skill, contacts skill, per-domain skills wired via `## Requires`.

### Step B — worker fills references

Before calling `flow_build`, worker MUST:

1. For every row, write the implementation. Function at `<artifact.mjs:LINE>` must perform the verb — call the named primitive with arguments derived from FLOW.md context. No placeholder log-line stand-ins.
2. Fill "Implementation reference" with actual `<file>:<line>` AND function name.
3. Flip "Confirmed by worker" to `☑`.
4. Copy FINAL table verbatim into `compilation-notes.md` under `coverage:`.

Worker CANNOT call `flow_build` with any placeholder cell, any `☐`, or any cited file:line that doesn't exist.

### Step C — coordinator verifies row by row

Coordinator MUST, before declaring accepted:

1. Parse `coverage:` block in `compilation-notes.md`.
2. Verify every row's "Implementation reference" filled, box checked, file:line resolvable.
3. For every row, open artifact at the cited line, read ±20 lines, and ask one independent LLM call: *"Does this function actually perform the verb '<verb>' by calling the runtime primitive '<call>'? Or is it a placeholder (log line, comment, flag flip, no real action)?"* — no batching.
4. Any "placeholder" → amendment back to worker with the row cited. Re-verify only failed row.
5. No "accepted" until every row is `☑` AND every coordinator verification returned "real".

The worker is biased toward declaring itself done; the coordinator's row-by-row catches placeholders the worker convinced itself were complete.

### What this catches

- **Capability absent** — verb in FLOW.md, no row: caught by Step A.
- **Capability declared but unimplemented** — row present, cell empty or `☐`: caught by Step B.
- **Capability implementation is a placeholder** (e.g. `rt.info('creating calendar event')` and a flag flip): caught by Step C.

Honest gap: the coordinator's LLM call can still be fooled by code that looks plausible but does the wrong thing subtly (wrong recipient, wrong ordering, wrong state-machine branch). The v5 scenarios (below) close most of this gap — they assert behaviour, not just presence.

## REQUIRED BY COMPILER — Primitives + Scenarios (v5)

Two more sections the plan MUST contain. They turn "the artifact runs" into "the artifact does the right thing."

### Primitives — read the catalogue, pick, name them

The plumbing layer is shared. The worker MUST import primitives, not reinvent inbound parsing / ask wrappers / state / fanout. Your job: pick which.

1. Read `flowdown/runtime/js/lib/CATALOGUE.md` (the brief index). Then `read` the source of each primitive you'll use — its JSDoc is the full API.
2. Write a `## Primitives` section in `plan.md` listing, per primitive: which one, what for, the import line.

```markdown
## Primitives

- `normaliseInbound` (inbound.mjs) — read the channel.message trigger. NO regex on text.
- `AgentConversation` id `router` (conversation.mjs) — FIRST move on inbound: classify into {start_campaign, reply, cancel, question, unclear}. Dispatch on the result.
- `Fanout` (fanout.mjs) — N invitees, rule `{kind:"quorum", n:3}`.
- `useState` namespace `campaigns` (state.mjs) — per-campaign state + ledger for idempotent sends.
```

**Routing is non-negotiable:** the FIRST move on any human-written inbound is `normaliseInbound` (address bits) then an `AgentConversation` ask (what they MEAN). NEVER a regex / payload-shape branch to decide intent. The plan must spell out the router's discriminated schema.

### Scenarios — the behavioural contract

Write a `## Scenarios` section: 8-15 plain-English behavioural facts. The worker turns these into `scenarios.test.mjs`; `flow_build` rejects the build if any fails. Operator-readable — they ARE the spec.

```markdown
## Scenarios

### SCENARIO: Operator kicks off a new campaign
GIVEN inbound email from operator, body "schedule a 60-min meeting with Alice and Bob next week"
  AND no campaign in state
WHEN trigger fires
THEN router classifies as start_campaign
  AND operator is asked to confirm details
  AND NOT: any regex match on the email body
  AND NOT: any invitee notified before the operator confirms

### SCENARIO: An invitee replies with availability
GIVEN an open campaign with Alice and Bob invited
  AND inbound from Alice "Tuesday works, Wednesday doesn't"
WHEN trigger fires
THEN router classifies as reply
  AND the reply is matched to Alice by sender (not by parsing a ref out of text)
  AND Alice's availability is recorded in state
```

Generate a first draft from FLOW.md ("read this flow, list the situations it must handle correctly"), then tighten. Every Coverage Contract row should have at least one scenario exercising it. Cover the kick-off, each reply kind, each branch, and the unhappy paths (cancel, timeout, unclear).

### 0. Decision gates — mandatory Q&A

Each answer is a verbatim line under the question. If you can't answer, apply the architect skill's "avoid interrupting" guidance — sensible default, or halt with `awaiting_operator` only in the genuinely-irreversible case.

**External service?** Does FLOW.md mention Zendesk, Stripe, GitHub, Slack, Calendly, IMAP/SMTP, a webhook endpoint, OR any HTTP API call? If yes:

- **Gateway capability check**: BEFORE picking webhooks, call `flow.runtime.capabilities()`. If `webhooks.available === false`, reason names a missing env var (typically `OPENCLAW_PUBLIC_URL`). Either (a) refuse the compile and return the reason, OR (b) fall back to polling and document. NEVER emit `webhook.fired` when `webhooks.available === false`.
- **Webhooks available?** Yes / no (per `flowdown-compiler-triggers`).
- **Programmatic registration?** Can current credentials register a webhook?
- **Decision (verbatim)**:
  - "Use webhooks because `<service>` supports them and `<credential>` can register them.", OR
  - "Use polling because `<reason>`."
- **Webhook registration plan** (if webhooks): cite the recipe section in `flowdown-compiler-triggers`, Path A vs B, FULL trigger list for Zendesk-class. Compile without `external-webhook-registration:` block in notes = dead on arrival.

**Direct-callable?** Does FLOW.md have `## Entry Point`?

- Yes — plan requires worker to embed parsed input schema, emit `manifest.entryPoint`, wire `main()` for `rt.reason === "direct"`, call `validateEntryPointInput` at top. If FLOW.md also has `## Trigger`, both reasons.
- No — trigger-only; no `entryPoint`; `main()` handles `"trigger"` + `"resume"`.

**Existing trigger rows?** Skip the check. Accepting a new build auto-syncs trigger rows for the same workspace+flow (delete-then-insert sweep inside `registerFlowTriggerStatesForFlow`); no manual cleanup step is required and stale `recompile and accept` rows clear themselves on the next accepted build.

**Credentials?** Grep FLOW.md + sibling `scripts/` for `<NAME>_TOKEN`, `<NAME>_API_KEY`, `<NAME>_PASSWORD`, `<NAME>_CREDENTIALS_PATH`. For each, verify `<workspace>/config/credentials/<service>.json` exists. Missing → plan requests the coordinator collect it before dispatching worker.

**Skills (RUN SKILL refs)?** Grep FLOW.md for `**RUN SKILL:**`. Verify each skill installed (workspace + global catalog). List them; they go into `config.skills` and pass via `skills:` option on every LLM-bound `ask_*` / `callAgent*`. Gateway auto-prepends bodies. No hand-rolled `skillPreamble`. Per `flowdown-compiler-credentials` § 2.

**People (ASK OPERATOR / named contacts / `channel:operator`)?** Grep FLOW.md for `**ASK OPERATOR**`, named-person mentions, `channel:operator`. Verify via the **contacts tool**, not raw SQLite — `contacts_manage({action:"list", listId:"list_main"})` (load `tools_load({toolsets:["contacts"]})` if needed). For each named contact id, confirm it's listed; for `kind:"operator"`, confirm `list_main` has a primary operator. Missing → plan requests coordinator add one. (If you ever fall back to SQLite, the `contacts` columns are `id`, `displayName`, `kind`, `isPrimary`, `listId` — there is NO `name` column; querying `name` throws a false "not found".)

**Logging level?** State `defaultConfig.logLevel` (default `"info"`), and whether `logEvery` makes sense for a batch-pipeline.

### 1. Reference flow choice + rationale

Name which v5 reference flow under `<runtime>/lib/examples/` the worker should copy. Pick by shape, not closest-keyword. If the cleanest design fuses two (e.g. an approval whose decision step is a race), plan the fusion explicitly — which is the spine, which is the inlined branch. Read `<runtime>/lib/CATALOGUE.md` for the full table.

- `approval-request` — read a human message → LLM-classify → ask a human to approve → act (incl. external API + webhook-wait). Covers operator-approval, agent-classify, and customer-conversation shapes.
- `batch-report` — cron/timer → process N items, no human → digest. Also the monitoring-a-feed shape (poll + `useState` diff).
- `webhook-triggered` — persistent webhook trigger; each POST starts a new run.
- `sub-flow-compose` (+ `-child`) — call another flow via `rt.askFlow`, act on its typed result.
- `race-asks` — fire a human ask AND an agent ask in parallel; proceed with whichever answers first.
- `cli-inspect` — run whitelisted local CLI tools (allowlist + `execFile`) and funnel output to an LLM.

One paragraph: "Here's how this maps".

### 2. Config inventory — every operator-tunable knob

| Key | Type | Default | UI label | Description |
|---|---|---|---|---|
| `idleTimeoutMs` | number | `1800000` | "Operator idle timeout (ms)" | "How long before nudging." |
| `urgency` | enum | `"normal"` | "Operator notification urgency" | "Drives operator routing." |

Per-call entry-point args do NOT belong here — they're in `entryPoint.inputSchema`. See `flowdown-compiler-config` § "Per-call entry-point args do NOT go in defaultConfig".

Rule: anything in FLOW.md that's a number, identifier, prose, category list, or flag becomes a config row.

### 3. Smoke config overrides (`bindings.smoke.json`)

Smoke-friendly versions: short timeouts, fake recipient addresses, SMOKE-safe URLs, fixture inputs.

### 4. Schema definitions per `ask_*`

For each `rt.ask_*`, the discriminated-union schema derived from FLOW.md outcome clauses:

```json
{
  "oneOf": [
    { "type": "object", "required": ["outcome"], "properties": { "outcome": { "const": "approved" } }, "additionalProperties": false },
    { "type": "object", "required": ["outcome", "reason"], "properties": { "outcome": { "const": "declined" }, "reason": { "type": "string", "minLength": 1 } }, "additionalProperties": false }
  ]
}
```

Every variant FLOW.md mentions appears in the schema. Artifact uses it to validate reply payload on resume (for `ask_human` against verbatim inbound; for `ask_agent` runtime validates with retry).

### 5. Smoke tape entries

One per `ask_*` / `await`:

```jsonc
[{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved" } }]
```

Multi-branch: `smokeRuns: [{tape:[...]}, {tape:[...]}]`. Full contract in `flowdown-tools`.

### 6. Gotchas relevant to THIS flow

Read `flowdown-compiler-artifact` § "Gotchas this system has actually hit" and call out anything that applies:

- Channel reachability — contacts with one verified channel and that adapter isn't configured → `ask_human` fails at send time.
- Webhook-not-yet-shipped (if FLOW.md references webhook callbacks).
- Contacts directory dependency (if FLOW.md uses generic operator refs).
- Idempotency hazards (action paths not naturally idempotent).
- Anything else surface-relevant.

### 7. Pre-flight ladder — what the compile worker will verify

Per `flowdown-compiler-preflight`. Pre-populate with what each will check for THIS flow:

- **Check 1 — static helper-script scan** (`flowdown_scan_scripts`): list every `scripts/<name>.{sh,py,mjs,...}` the artifact spawns.
- **Check 2 — credential file existence**: list every credential file the artifact reads, with absolute path.
- **Check 3 — env-var ↔ credential-file wiring**: for each `<NAME>_*` env var a helper reads, name the credential file the artifact injects from.
- **Check 4 — real-helper dry-run** (`FLOWDOWN_DRY_RUN=1`): list helpers that already honour it; worker adds the branch to any that don't.

### 7.5 Worker writes the artifact with `claw-code`

Pre-populate with the exact `exec` invocation per `claw-code` SKILL.md (pattern 2) and the prompt referencing FLOW.md, this plan, and the Coverage Contract rows. Worker reads the async completion event, fills in row implementation refs from `artifact.mjs` line numbers, then calls `flow_build`. Fallback: hand-typed if `claw doctor` is red — note in `compilation-notes.md`.

### 8. Files to write

- `artifact.mjs`
- `manifest.json` (with `smokeTape` / `smokeRuns`, and `entryPoint` if direct-callable)
- `bindings.json` (production defaults from inventory)
- `bindings.smoke.json` (smoke overrides)
- `bindings.schema.json` (JSON Schema describing config keys)
- `compilation-notes.md` (via `flow_compilation_notes` — MUST include the FINAL Coverage Contract table with every cell filled and every box `☑`)

### Learnings

Maintain `## Learnings` per architect skill — discoveries, defaults applied, rejected alternatives.

## Step 5 — Save and `task_complete`

Save to `<basePath>/plan.md` (split large sections into `<basePath>/plan-details/<section>.md` and link) AND to `flows/<flow>/plan.md` in the flow's workspace (the co-located copy — see Step 4). Confirm BOTH writes succeeded before completing. Then `task_complete` with:

*"Plan written; <N> decision-gate questions answered; <template> template (+ optional fusion); <X> config keys; <Y> smoke tape entries. Ready for compile worker."*

## Plan checklist — confirm before `task_complete`

Walk this. Any "no" → loop back. The architect-pattern checklist (in `flowdown-compiler-architect`) ALSO applies.

- [ ] **Description prelude pasted verbatim** — `plan.md` opens with `## Description` whose body is byte-for-byte FLOW.md's body.
- [ ] **Section 0 complete** — every decision-gate has a concrete verbatim answer.
- [ ] **Capability gate respected** — if external service, I checked `flow.runtime.capabilities()` before picking webhooks.
- [ ] **Webhook registration block** — if webhooks, plan names Path A vs B + FULL trigger list (for Zendesk-class) + recipe section.
- [ ] **Direct-callable wiring** — if `## Entry Point`, plan requires `manifest.entryPoint` + `main()` branch on `rt.reason === "direct"` + `validateEntryPointInput` at top.
- [ ] **Section 1 picks a real template** — and notes any fusion.
- [ ] **Section 2 has a row per knob** — no operator-tunable values hard-coded.
- [ ] **Section 4 has a schema per `ask_*`** — every outcome variant is in the schema.
- [ ] **Section 5 has smoke tape entries** — including unhappy paths (`smokeRuns` for branch coverage).
- [ ] **Section 7 lists what each preflight check inspects** — actual file paths, env vars, credential paths.
- [ ] **REQUIRED BY COMPILER — Coverage Contract table at the top** (right after `## Description`), one row per verb. Placeholders for the worker. If a verb has no row, plan is rejected.
- [ ] **Section 8 lists every file the worker will write** — including `compilation-notes.md` with the FINAL filled-in Coverage Contract.
- [ ] **`plan.md` co-located** — written to BOTH `<basePath>/plan.md` (for the coordinator gate) AND `flows/<flow>/plan.md` (the co-located home next to FLOW.md).
- [ ] **Learnings section present**.
- [ ] **Architect checklist passes**.

## Not for you

- Don't write the artifact — that's the compile worker (`flowdown-compiler-node`).
- Don't call `flow_build`, run `flowdown_scan_scripts` or any preflight check, or write production files. List what needs checking; worker runs them.
- Don't fire any trigger or call any external API. Discovery reads (WebSearch / context7 / workspace files) are fine; production actions belong to the worker.
