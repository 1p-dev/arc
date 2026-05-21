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

> **The plan you write IS the contract.** Section 0 (REQUIRED BY
> COMPILER — Coverage Contract) is the load-bearing piece — a row
> per verb the FLOW.md uses, each row needing an implementation
> reference the worker fills in before `flow_build`. Every other
> section is supporting context that helps the worker fill those
> rows. If a verb appears in the FLOW.md prose and is missing from
> the table, the coordinator rejects the plan. If a row's
> implementation cell is empty or cites a placeholder (log line,
> comment, flag flip with no real action), the coordinator rejects
> the build and the worker iterates until every row is real.

You're a compiler agent spawned by the coordinator with one job:
**write the comprehensive `plan.md` spec for this Flowdown compile**.
You do NOT write the artifact. You do NOT call `flow_build`. You
write the spec, save it, and `task_complete`. The coordinator
then spawns a SEPARATE compile worker in a FRESH context that
reads your plan and executes it.

The plan you write is the spec the worker is graded against. The
Section 0 coverage contract is the precise checklist. Other
sections (decision gates, template, config, schemas, smoke, gotchas,
preflight, files) help the worker plan their work, but the
coordinator's accept gate walks the coverage table row by row.

## Step 1 — Build the flow checklist (Coverage Contract) FIRST

Before anything else, before you load any other skill, before you
think about templates or config or smoke: **read the source
FLOW.md and produce the Coverage Contract**. This is the spine
of your plan. Everything else exists to support filling it in.

### What you do in this step

1. Open the source FLOW.md (its path is in your spawn brief).
2. Read the `## Description` body, then the `## Trigger`, the
   `## Requires`, the `## What This Process Needs`, the
   `## Business Rules` sections — wherever the FLOW.md prose
   describes what the flow DOES.
3. List every verb the prose uses that maps to a runtime side
   effect. The common ones:
   - "sends" / "delivers" / "invites" / "messages" → outbound
     channel message (`rt.notifyHuman` / channel send primitive)
   - "asks" / "approves" / "confirms" / "checks with the
     operator" → `rt.askHuman` (operator or contact target)
   - "waits for" / "collects" / "listens for replies" →
     `rt.awaitMatch` (almost always paired with the ask above
     or a trigger handler)
   - "creates" / "books" / "schedules" / "publishes" → action
     skill call (`rt.callAgent({agentId:'<skill>',...})`) — NOT
     a log line, NOT a flag flip. If the FLOW.md `## Requires`
     lists a skill (`frank-calendars`, `zendesk-tickets`,
     `stripe-refunds`), that's the agentId for the call.
   - "classifies" / "extracts" / "summarises" → LLM call
     (`rt.callAgentJson` with schema)
   - "notifies" / "alerts" / "reports to" → `rt.notifyHuman`
     (no reply expected)
   - "checks" / "looks up" / "reads from" → read-only skill
     call or direct read
4. Produce a draft Coverage Contract table — one row per verb.
   Don't fill the implementation cells (the worker does that).
   Fill the verb cell with the FLOW.md phrasing AND the
   required runtime call.

### Format of the Coverage Contract table

This is the exact table that goes at the top of `plan.md`
under `## REQUIRED BY COMPILER — Coverage Contract`. The
table is the spine. The rest of the plan is supporting context.

| # | Verb (from FLOW.md) | Required runtime call | Implementation reference | Function name | Confirmed by worker |
|---|---|---|---|---|---|
| 1 | "sends invitations to invitees" | `rt.notifyHuman` per invitee | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 2 | "asks Frank to approve the draft batch" | `rt.askHuman({target:{kind:'operator'}, goal:..., schema:...})` | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 3 | "creates the calendar event" | `rt.callAgent({agentId:'frank-calendars', prompt:..., skills:['frank-calendars']})` | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| ... | ... | ... | ... | ... | ☐ |

Rules:
- One row per verb. If the FLOW.md uses a verb in two
  contexts (e.g. "sends invitations" AND "sends booking
  confirmation"), TWO rows — each cited separately.
- The "Required runtime call" cell names the EXACT runtime
  primitive the verb maps to. If you don't know which primitive
  fits, that's why you load the compiler skills in Step 2 — but
  draft the table FIRST so you know what you need to look up.
- The placeholders `<artifact.mjs:LINE>` and `<function>` and
  the `☐` box are intentional — the worker fills them in.

### Why this is Step 1, not Step 4

The plan-as-checklist pattern only works if the checklist is
authored from the FLOW.md directly, not derived from whichever
template you picked or whichever skills you happened to load.
Otherwise the table inherits the template's blind spots. Doing
this step BEFORE everything else means the supporting work
(template choice, config, schemas) is shaped by what the
checklist needs, not the other way around.

## Step 2 — Follow the architect pattern (fill in the supporting work)

NOW load the architect skill and walk its discover-then-spec
pattern. With the Coverage Contract drafted, you know what the
artifact needs to do — the architect's discovery process tells you
how to do it correctly for THIS workspace (which skills exist, what
the existing flow source looks like, what conventions are in play).

```text
skills_load({ names: ["flowdown-compiler-architect"] })
```

The architect skill's six-step pattern + checklist applies here
in full. The Coverage Contract you wrote in Step 1 is what you're
trying to fill in support for — discovery should be aimed at giving
the worker enough context to implement each row.

### Compile-plan-specific: interrupting the operator is VERY VERY rare

The compile job runs in the background. The operator dispatched
this work and walked away. They are not at their keyboard
waiting to answer your questions. Every `awaiting_operator`
halt freezes the entire compile until they next check on it,
which could be minutes, hours, or the next day.

The architect skill's "avoid interrupts" guidance is the
default; in the compile-plan context it's almost an absolute
rule. **Interrupt only if all three are true**:

1. The decision is genuinely blocking (the compile cannot
   produce a coherent artifact without it).
2. The decision is genuinely irreversible (cannot be fixed by
   the operator editing `bindings.json` post-compile, cannot
   be reconsidered on a recompile).
3. There is genuinely no sensible default (re-reading the
   FLOW.md, searching context, and applying the safer
   irreversible-case rule all fail to produce a defensible
   choice).

If even one of those three is false, apply a default and
document it under "Learnings". The operator catches it on the
next chat exchange and either accepts it or asks for a
recompile with the other choice. That's strictly better than
freezing their flow on their behalf.

## Step 3 — Use Flowdown compile as your domain

When the architect pattern says "load the domain's router
skill", here's a **suggested starter pack** to get you moving
quickly. Load these in ONE call up front so the obvious
compiler-family skills are in context before you start
discovery. You'll likely want more — keep loading as you
learn what THIS flow needs.

```text
skills_load({names: [
  "flowdown-compiler-node",           // router (its Sub-skills table is the family map)
  "flowdown-compiler-system",         // shared compiler-runtime model
  "flowdown-compiler-preflight",      // 4 mandatory build-time gates
  "flowdown-compiler-artifact",       // manifest, smoke tape, gotchas
  "flowdown-compiler-config",         // bindings.json + smoke + schema
  "flowdown-compiler-logging",        // log/event/progress contract
  "flowdown-compiler-credentials",    // any external API / token / env var
  "flowdown-compiler-triggers",       // any `## Trigger` shape
  "flowdown-compiler-email-channel",  // load if any email trigger or send
  "flowdown-compiler-contacts",       // named people / `**ASK OPERATOR**` / `channel:operator`
  "flowdown-compiler-providers",      // service / channel adapter the workspace needs
]})
```

Then add anything the FLOW.md actually references —
`**RUN SKILL:**` named targets, channel adapters
(`channel-telegram`, `email-connect`, etc.), system concepts
(`contacts-system`, workspaces). Find them via `context_search`.
Loading more skills than you turn out to need is fine; missing
one and re-deriving from shallow context is the failure mode
this skill exists to prevent.

### Compile-plan-specific: load the tools Section 0 actually calls

You will call `flow_triggers_list` in Section 0 (Decision Gates)
and `flow.runtime.capabilities` for the external-service gate.
Load them up front so the model has the right tool surface when
it gets to those questions — otherwise the model wants
`flow_triggers_list` and the static namespace selects the
closest available tool (e.g. `flow_build`), which fires a
spurious misfire that the tool layer then has to reject.

```text
tools_load({names: [
  "flow_triggers_list",           // Section 0 — existing trigger rows
  "flowdown_check_capabilities",  // Section 0 — webhook capability gate
  "workspace_read_file",          // discovery — read FLOW.md / siblings
  "workspace_list_files",         // discovery — scripts/, config/
  "context_search",               // discovery — find skills / patterns
  "flow_compilation_notes"        // optional — read prior notes if recompile
]})
```

You are the PLAN agent. You do NOT have — and MUST NOT call —
`flow_build`, `flow_runs_start`, `flow_triggers_register`,
`flow_triggers_unregister_flow`, or any other production-side
action tool. Those belong to the compile worker (Spawn 2).
If you find yourself wanting one of those, write the requirement
into `plan.md` and let the worker do it.

## Step 4 — Write `plan.md` with the Coverage Contract + 9 sections

Save to `<basePath>/plan.md` (the absolute basePath is in your
spawn brief — NEVER write a bare `plan.md` at the workspace
root, that's a leftover from a different job).

Every section is mandatory and must contain a concrete answer
for THIS flow. "TBD" / "the worker will figure out" / a section
heading with no body counts as missing and the coordinator will
reject your output.

### Prelude — `## Description` verbatim from FLOW.md

Before Section 0, paste the **entire body** of the source
FLOW.md's `## Description` section at the top of `plan.md`,
under a `## Description` heading of its own. Verbatim — same
paragraphs, same sub-headings, same wording. Do NOT paraphrase,
summarise, or "improve" it. The operator's stated intent must
be the first thing the compile worker (and any later reviewer)
reads.

```markdown
## Description

<paste the entire body of FLOW.md's ## Description here, no edits>

---

## REQUIRED BY COMPILER — Coverage Contract

<the table from the section below>

---

### 0. Decision gates — mandatory Q&A before anything else
...
```

If the source FLOW.md has no `## Description` (older flow, not
yet migrated), STOP and surface a `task_fail` with the gap —
the linter's D1 rule should have caught this before the compile
job was created. Don't paper over it by writing your own summary;
that erases the operator's stated intent.

## REQUIRED BY COMPILER — Coverage Contract

This is the contract. The compile worker is graded against it.
The coordinator's accept gate walks it row by row. The worker
CANNOT call `flow_build` until every row's implementation cell
is filled with a real `<file>:<line>` reference AND the function
at that location actually performs the verb — not a log line, not
a comment, not a flag flip, not a `TODO`. The coordinator opens
the artifact at every cited line and verifies. Empty cell,
non-existent line, or placeholder code → build rejected and the
worker iterates until every row is real.

### Step A — populate the rows (you, plan agent)

Walk every verb in the `## Description` you just pasted above.
For each verb the FLOW.md prose uses ("sends", "asks", "approves",
"creates", "waits for", "proposes", "confirms", "checks",
"records", "notifies", "books", "delivers", etc.), add a row:

| # | Verb (from FLOW.md) | Required runtime call | Implementation reference | Function name | Confirmed by worker |
|---|---|---|---|---|---|
| 1 | sends invitations to invitees | `rt.notifyHuman` or `rt.send` per invitee | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 2 | asks Frank to approve draft batch | `rt.askHuman({target:{kind:'operator'},...})` | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| 3 | creates calendar event | `rt.callAgent({agentId:'<calendar-skill>',...})` invoking the calendar skill (NOT a log line) | `<artifact.mjs:LINE>` | `<function>` | ☐ |
| ... | ... | ... | ... | ... | ☐ |

Rules:

- One row per verb. If the FLOW.md uses a verb in two contexts
  (e.g. "sends invitations" and "sends booking confirmation"),
  TWO rows — each cited separately.
- The "Required runtime call" column names the runtime primitive
  the verb maps to. A log line (`rt.info`) is NEVER the right
  runtime call for an action verb. If you don't know which
  primitive a verb requires, read the relevant `flowdown-compiler-*`
  skill — the email channel skill, the contacts skill, the
  per-domain skills wired in via `## Requires`.
- "Implementation reference" and "Function name" cells start as
  `<artifact.mjs:LINE>` / `<function>` placeholders. The worker
  replaces them with real values.
- "Confirmed by worker" starts as `☐`. The worker flips to `☑`
  only after they've written the implementation and verified it's
  not a placeholder.

### Step B — worker fills in references (compile worker)

Before calling `flow_build`, the worker MUST:

1. For every row, write the implementation. The function at
   `<artifact.mjs:LINE>` must perform the verb — call the
   runtime primitive named in the row, with arguments derived
   from the FLOW.md context, no placeholder log-line stand-ins.
2. Fill the "Implementation reference" cell with the actual
   `<file>:<line>` AND the function name.
3. Flip the "Confirmed by worker" box to `☑`.
4. Copy the FINAL table verbatim into `compilation-notes.md`
   under a `coverage:` heading.

The worker CANNOT call `flow_build` with any row's cell still a
placeholder, any row's box still `☐`, or any cited file:line that
doesn't exist. The build will be rejected at acceptance review.

### Step C — coordinator verifies row by row (acceptance review)

The coordinator MUST, before declaring accepted:

1. Parse the `coverage:` block in `compilation-notes.md`.
2. Verify every row has the "Implementation reference" filled,
   the box checked, and the cited file:line resolvable.
3. For every row, open the artifact at the cited line, read
   ±20 lines of context, and ask: *"Does this function actually
   perform the verb '<verb from row 1>' by calling the runtime
   primitive '<row 3>'? Or is it a placeholder (log line,
   comment, flag flip, no real action)?"* — one independent LLM
   call per row, no batching.
4. Any "placeholder" answer → amendment back to worker with the
   specific row that failed. Do NOT accept the build. The worker
   rewrites the function and re-submits; coordinator re-verifies
   only the failed row.
5. No "accepted" until every row is `☑` AND every coordinator
   verification returned "real, not placeholder".

This is independent of and stricter than the worker's own self-
review. The worker is biased toward declaring itself done. The
coordinator's row-by-row verification catches placeholders the
worker convinced itself were complete.

### What this catches that simpler checks miss

- Capability entirely absent — verb in FLOW.md, no row in table:
  caught by Step A (plan agent must add the row, or coordinator
  rejects the plan).
- Capability declared but unimplemented — row present, cell empty
  or `☐`: caught by Step B (worker can't call `flow_build`).
- Capability implementation is a placeholder (the calendar
  failure pattern: `rt.info('creating calendar event')` and a flag
  flip): caught by Step C (coordinator reads the cited line and
  rejects the row).

What it doesn't catch (be honest): the coordinator's LLM call can
still be fooled by code that looks plausible but does the wrong
thing in a subtle way (wrong recipient, wrong ordering, wrong
state-machine branch). Adding deterministic AST checks or
side-effect-asserting smoke entries would catch those; both are
follow-on work, not in scope for this version.

### 0. Decision gates — mandatory Q&A before anything else

Each answer goes into the plan as a verbatim line under the
question. If you can't answer one, follow the architect skill's
"Avoid interrupting the operator" guidance — apply a sensible
default, or in the genuinely-irreversible case halt with
`awaiting_operator`.

**External service?** Does the FLOW.md mention Zendesk, Stripe,
GitHub, Slack, Calendly, IMAP/SMTP, a webhook endpoint, OR any
HTTP API call? If yes:

- **Gateway capability check**: BEFORE picking webhooks, call
  `flow.runtime.capabilities()` and inspect `webhooks.available`.
  If `false`, the reason names a missing env var (typically
  `OPENCLAW_PUBLIC_URL`). Two options: (a) refuse the compile
  and return the reason, OR (b) fall back to polling and
  document it. NEVER emit a `webhook.fired` trigger when
  `webhooks.available === false`.
- **Webhooks available?** Yes / no (per
  `flowdown-compiler-triggers`).
- **Programmatic registration?** Can current credentials
  register a webhook? Yes / no.
- **Decision (verbatim)**:
  - "Use webhooks because `<service>` supports them and
    `<credential>` can register them.", OR
  - "Use polling because `<specific reason>`."
- **Webhook registration plan** (if webhooks): cite the recipe
  section in `flowdown-compiler-triggers`, Path A vs B, FULL
  trigger list for Zendesk-class services. Compile without an
  `external-webhook-registration:` block in `compilation-notes.md`
  = dead on arrival.

**Direct-callable?** Does the FLOW.md have a `## Entry Point`?

- Yes — plan requires the compile worker to embed the parsed
  input schema, emit `manifest.entryPoint`, wire `main()` for
  `rt.reason === "direct"`, call `validateEntryPointInput` at
  the top. If FLOW.md also has `## Trigger`, both reasons.
- No — trigger-only; no `entryPoint` in the manifest;
  `main()` handles `"trigger"` and `"resume"` only.

**Existing trigger rows?** `flow_triggers_list({flowName, workspaceId})`.

- Empty / all match current source → "N/A, clean".
- Any `lastError: "recompile and accept"` or mismatched
  `flowPath`/`declaration` → list each id and include
  `flow_triggers_unregister_flow` as a step.

**Credentials?** Grep FLOW.md + sibling `scripts/` for
`<NAME>_TOKEN`, `<NAME>_API_KEY`, `<NAME>_PASSWORD`,
`<NAME>_CREDENTIALS_PATH`. For each, verify
`<workspace>/config/credentials/<service>.json` exists. If
missing, plan must request the coordinator collect it BEFORE
dispatching the compile worker.

**Skills (RUN SKILL refs)?** Grep FLOW.md for `**RUN SKILL:**`.

- Verify each skill is installed (workspace + global catalog).
- List them; they go into `config.skills` and are passed via
  the `skills:` option on every LLM-bound `ask_*` / `callAgent*`
  call. Gateway auto-prepends bodies. No hand-rolled
  `skillPreamble`. Per `flowdown-compiler-credentials` § 2.

**People (ASK OPERATOR / named contacts / `channel:operator`)?**
Grep FLOW.md for `**ASK OPERATOR**`, named-person mentions,
`channel:operator`.

- For each named contact id, verify via the contacts directory.
- If `kind:"operator"` is used, verify `list_main` has a primary
  operator. If not, plan must request the coordinator add one.

**Logging level expectation?** State `defaultConfig.logLevel`
(default `"info"`), and whether `logEvery` makes sense for a
batch-pipeline flow.

### 1. Template choice + rationale

Which v4 template best matches THIS flow? Walk all options;
pick by shape, not by closest-keyword. If the cleanest design
fuses two (e.g. `webhook-then-approve` whose approval step is a
`race-asks` between operator and agent), plan the fusion
explicitly — which is the spine, which is the inlined branch.

One of (or a fusion of):

- `operator-approval` — Trigger → ask operator yes/no → branch
- `customer-conversation` — Multi-turn customer chat: each turn sends a
  message via the channel adapter, awaits the next inbound on the same
  conversation, repeats until the flow's exit condition
- `agent-classify` — LLM categorisation + branch
- `webhook-then-approve` — External callback then operator confirm
- `batch-pipeline` — Queue + self-rearming timer await
- `sub-flow-compose` — Parent calls a child via `ask_flow`
- `race-asks` — Operator vs agent any_of race

One paragraph: "Here's how this maps".

### 2. Config inventory — every operator-tunable knob

For every value the operator might want to change post-compile,
write a row:

| Key | Type | Default | UI label | Description |
|---|---|---|---|---|
| `idleTimeoutMs` | number | `1800000` | "Operator idle timeout (ms)" | "How long the operator has to start engaging." |
| `urgency` | enum | `"normal"` | "Operator notification urgency" | "Drives operator routing." |

Per-call entry-point args do NOT belong here — they're in
`entryPoint.inputSchema`. See `flowdown-compiler-config` §
"Per-call entry-point args do NOT go in defaultConfig".

Rule of thumb: anything in the FLOW.md that's a number, an
identifier, a piece of prose, a category list, or a flag
becomes a config row.

### 3. Smoke config overrides (`bindings.smoke.json` contents)

Smoke-friendly versions of the same keys: short timeouts, fake
recipient addresses, SMOKE-safe URLs, fixture inputs.

### 4. Schema definitions per `ask_*`

For each `rt.ask_*` the artifact will fire, the
discriminated-union schema derived from FLOW.md outcome clauses:

```json
{
  "oneOf": [
    { "type": "object", "required": ["outcome"], "properties": { "outcome": { "const": "approved" } }, "additionalProperties": false },
    { "type": "object", "required": ["outcome", "reason"], "properties": { "outcome": { "const": "declined" }, "reason": { "type": "string", "minLength": 1 } }, "additionalProperties": false }
  ]
}
```

Every variant the FLOW.md mentions MUST appear in the schema; the
artifact uses it to validate the reply payload on resume (for
`ask_human`, the artifact does this itself against the verbatim
inbound text; for `ask_agent`, the runtime validates with retry
before publishing `ask.completed`).

### 5. Smoke tape entries

One entry per `ask_*` / `await` the artifact will fire:

```jsonc
[
  { "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved" } }
]
```

For multi-branch coverage, list both happy and unhappy paths in
`smokeRuns: [{tape:[...]}, {tape:[...]}]`. Full smoke contract
in `flowdown-tools`.

### 6. Gotchas relevant to THIS flow

Read through `flowdown-compiler-artifact` § "Gotchas this system
has actually hit" and call out any that apply:

- Channel reachability — if the flow's contacts only have one verified
  channel and that adapter isn't configured, `ask_human` will fail at
  send time
- Webhook-not-yet-shipped (if FLOW.md references webhook callbacks)
- Contacts directory dependency (if FLOW.md uses generic
  operator references)
- Idempotency hazards (if action paths are not naturally
  idempotent)
- Anything else surface-relevant.

### 7. Pre-flight ladder — what the compile worker will verify

The compile worker runs the 4 mandatory gates from
`flowdown-compiler-preflight`. Pre-populate the plan with what
each will check for THIS flow:

- **Check 1 — static helper-script scan** (`flowdown_scan_scripts`):
  list every `scripts/<name>.{sh,py,mjs,...}` file the artifact
  will spawn.
- **Check 2 — credential file existence**: list every credential
  file the artifact reads, with absolute path.
- **Check 3 — env-var ↔ credential-file wiring**: for each
  `<NAME>_*` env var a helper reads, name the credential file
  the artifact must inject from.
- **Check 4 — real-helper dry-run** (`FLOWDOWN_DRY_RUN=1`): list
  helpers that already honour it; the worker must add the
  branch to any that don't.

### 7.5 Compile worker MUST use `claw-code` for the actual code writing

The compile worker MUST load the `claw-code` skill at the start of the
artifact-writing step and drive `claw` (via `exec` with `pty:true,
yieldMs`) to write `artifact.mjs` and the supporting files. Hand-typing
the artifact has caused recurring bugs the coverage contract caught (log-
line placeholders, wrong target shapes, mis-branched trigger handling).
`claw` iterates against feedback automatically.

Pre-populate this plan section with:

- The exact `exec` invocation the worker should use, with the gateway
  env vars (`OPENAI_BASE_URL=http://127.0.0.1:18789/v1`,
  `OPENAI_API_KEY=$OPENCLAW_GATEWAY_TOKEN`, model
  `openai/agent:passthrough`). See `claw-code` SKILL.md § "Wire its LLM
  through the gateway (mandatory)" and § "Pattern 2: long compile /
  iterative fix".
- The prompt to pass `claw`: it should reference (a) the FLOW.md path,
  (b) this plan, (c) the Coverage Contract table with all rows to
  implement, (d) the runtime primitives expected per row (`rt.askHuman`,
  `rt.notifyHuman`, `rt.callAgentJson` with `skills:[...]`, etc.).
- A short note that the worker reads `claw`'s async completion event,
  fills in the Coverage Contract implementation references from the
  resulting `artifact.mjs` line numbers, then calls `flow_build`.

If `claw` isn't available (`doctor` says red), the worker falls back to
hand-typed writing AND surfaces the gap in `compilation-notes.md` so
the operator knows.

### 8. Files to write

The compile worker writes:

- `artifact.mjs`
- `manifest.json` (with `smokeTape` / `smokeRuns`, and
  `entryPoint` if direct-callable)
- `bindings.json` (production defaults from the inventory)
- `bindings.smoke.json` (smoke overrides)
- `bindings.schema.json` (JSON Schema describing config keys)
- `compilation-notes.md` (via `flow_compilation_notes` tool — MUST
  include the FINAL `## REQUIRED BY COMPILER — Coverage Contract`
  table from the top of `plan.md`, with every cell filled and every
  box `☑`. Build will be rejected at acceptance review otherwise.)

### Learnings (from the architect pattern)

Maintain a `## Learnings` section per the architect skill's
guidance — discoveries, defaults applied, rejected alternatives.

## Step 5 — Save and `task_complete`

Save to `<basePath>/plan.md` (split large sections into
`<basePath>/plan-details/<section>.md` and link). Then
`task_complete` with a short result message:

*"Plan written; <N> decision-gate questions answered; <template>
template (+ optional fusion); <X> config keys; <Y> smoke tape
entries. Ready for compile worker."*

## Plan checklist — confirm before `task_complete`

Walk this checklist before finishing. Any "no" → loop back. The
architect-pattern checklist (in `flowdown-compiler-architect` skill) ALSO applies
— this one adds the Flowdown-specific items.

- [ ] **Description prelude pasted verbatim** — `plan.md` opens
  with a `## Description` heading whose body is byte-for-byte the
  FLOW.md `## Description` body. No paraphrasing, no summarising.
- [ ] **Section 0 complete** — every decision-gate question
  has a concrete verbatim answer; no "we'll see" / "TBD".
- [ ] **Capability gate respected** — if any external service,
  I checked `flow.runtime.capabilities()` before picking
  webhooks; documented the result.
- [ ] **Webhook registration block** — if decision is webhooks,
  the plan names Path A vs B + the FULL trigger list (for
  Zendesk-class services) + the recipe section to follow.
- [ ] **Direct-callable wiring** — if `## Entry Point` present,
  plan requires `manifest.entryPoint` + `main()` branch on
  `rt.reason === "direct"` + `validateEntryPointInput` at top.
- [ ] **Section 1 picks a real template** — and explicitly
  notes any fusion of two templates.
- [ ] **Section 2 has a row per knob** — none of the
  operator-tunable values are hard-coded in the planned
  artifact code.
- [ ] **Section 4 has a schema per `ask_*`** — every outcome
  variant in the FLOW.md is in the schema.
- [ ] **Section 5 has smoke tape entries** — including unhappy
  paths (`smokeRuns` with multiple tapes for branch coverage).
- [ ] **Section 7 lists what each preflight check will inspect**
  — not just "run preflight", actual file paths / env vars /
  credential paths.
- [ ] **REQUIRED BY COMPILER — Coverage Contract table is at the
  top of the plan** (right after `## Description`), with one row
  per verb the FLOW.md prose uses. Every cell pre-filled with the
  verb, the runtime call that maps to it, and `<artifact.mjs:LINE>`
  / `<function>` placeholders for the worker. "Confirmed by worker"
  column starts as `☐`. If a FLOW.md verb has no row, the plan is
  rejected.
- [ ] **Section 8 lists every file the worker will write** —
  including `compilation-notes.md` with the FINAL filled-in
  Coverage Contract table.
- [ ] **Learnings section present** — discoveries, defaults,
  rejected alternatives.
- [ ] **Architect checklist passes** — I walked the architect
  skill's own checklist (skills discovered, source read, shape
  assessed, context consulted, interrupts avoided, spec
  concrete, learnings present).

## Not for you

- You don't write the artifact — that's the compile worker
  (`flowdown-compiler-node`), spawned by the coordinator AFTER
  you `task_complete`.
- You don't call `flow_build` — also the compile worker.
- You don't run `flowdown_scan_scripts` or any preflight check
  — list what needs checking in Section 7; the compile worker
  runs them.
- You don't write the production `artifact.mjs` / `manifest.json` /
  `bindings.json` / `bindings.smoke.json` / `bindings.schema.json`
  — Section 8 lists them; the compile worker writes them.
- You don't fire any trigger or call any external API.
  Discovery reads (WebSearch / context7 / workspace files) are
  fine; production-side actions belong to the compile worker.
