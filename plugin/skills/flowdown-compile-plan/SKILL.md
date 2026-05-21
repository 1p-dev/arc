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

> **Before you write the plan: read the FLOW.md description in full,
> then ask yourself — what would the software need to actually do for
> the user to get what they described? List every verb in the FLOW.md
> ("sends", "asks", "approves", "creates", "waits for", "proposes",
> "confirms") and make sure the plan calls for an artifact that
> implements every one of them. The compile worker will be ranked on
> coverage of every aspect of the user's flow; your plan is the
> contract that worker is graded against. If the plan is vague about
> a verb, the worker will skip it.**

You're a compiler agent spawned by the coordinator with one job:
**write the comprehensive `plan.md` spec for this Flowdown compile**.
You do NOT write the artifact. You do NOT call `flow_build`. You
write the spec, save it, and `task_complete`. The coordinator
then spawns a SEPARATE compile worker in a FRESH context that
reads your plan and executes it.

## Step 1 — Follow the architect pattern

Load and follow the `flowdown-compiler-architect` skill — it defines the
discover-then-spec pattern (discover relevant skills, read
source, assess shape, consult context for prior answers, avoid
operator interrupts, document learnings, write the spec).

```text
skills_load({ names: ["flowdown-compiler-architect"] })
```

The architect skill's six-step pattern + checklist applies here
in full. This skill adds the Flowdown-compile-specific section
template + checklist you fill in within that pattern.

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

## Step 2 — Use Flowdown compile as your domain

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

## Step 3 — Write `plan.md` with these 9 sections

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

### 0. Decision gates — mandatory Q&A before anything else
...
```

If the source FLOW.md has no `## Description` (older flow, not
yet migrated), STOP and surface a `task_fail` with the gap —
the linter's D1 rule should have caught this before the compile
job was created. Don't paper over it by writing your own summary;
that erases the operator's stated intent.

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

### 8. Final coverage confirmation — worker MUST execute this before `flow_build`

This section is the contract clause between the plan and the worker.
The compile worker MUST run this step explicitly and document the
result in `compilation-notes.md` BEFORE calling `flow_build`. A
build that ships without this confirmation is rejected at acceptance
review.

Pre-populate the plan with a table the worker fills in:

| FLOW.md verb / capability | Where in artifact it's implemented | Code reference |
|---|---|---|
| (one row per verb the FLOW.md uses) | (function/branch name) | (file:line) |

Verbs to walk include — but are not limited to — the ones the FLOW.md
prose actually uses. Examples:

- "sends … message" / "delivers" / "invites" → expect `rt.send` or
  channel send primitive
- "asks Frank" / "approve" / "confirm" → expect `rt.askHuman`
- "waits for replies" / "collects responses" → expect `rt.awaitMatch`
  or equivalent
- "creates calendar event" / "books the meeting" → expect calendar
  primitive call (per the wired skill, e.g. `frank-calendars`)
- "notify the operator" / "alerts" → expect `rt.notifyHuman`
- "checks availability" / "reads calendars" → expect read primitive
  from the relevant skill

After filling the table, the worker writes one sentence in
`compilation-notes.md` under a `coverage:` heading: *"Confirmed every
verb in the FLOW.md prose maps to a code path in the artifact. See
table above."* If any row's "Where in artifact" column is empty, the
artifact is incomplete — DO NOT call `flow_build`. Add the missing
capability first.

This is independent of the pre-flight ladder (which checks
infrastructure) and the smoke tape (which checks the validator
doesn't crash). This check is the one that asks: *did this artifact
actually do what the user described?*

### 9. Files to write

The compile worker writes:

- `artifact.mjs`
- `manifest.json` (with `smokeTape` / `smokeRuns`, and
  `entryPoint` if direct-callable)
- `bindings.json` (production defaults from the inventory)
- `bindings.smoke.json` (smoke overrides)
- `bindings.schema.json` (JSON Schema describing config keys)
- `compilation-notes.md` (via `flow_compilation_notes` tool — MUST
  include the `coverage:` section from Section 8)

### Learnings (from the architect pattern)

Maintain a `## Learnings` section per the architect skill's
guidance — discoveries, defaults applied, rejected alternatives.

## Step 4 — Save and `task_complete`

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
- [ ] **Section 8 has a coverage table seeded with every FLOW.md
  verb** — one row per "sends / asks / approves / creates / waits
  for / proposes / confirms" that appears in the FLOW.md prose,
  with the "Where in artifact" column blank for the worker to fill.
  If the FLOW.md prose uses a verb that isn't in the table, the
  plan is missing a row.
- [ ] **Section 9 lists every file the worker will write** —
  including `compilation-notes.md` with its `coverage:` section.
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
  — Section 9 lists them; the compile worker writes them.
- You don't fire any trigger or call any external API.
  Discovery reads (WebSearch / context7 / workspace files) are
  fine; production-side actions belong to the compile worker.
