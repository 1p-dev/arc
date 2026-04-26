---
name: flowdown
description: "Author, edit, visualise, and execute Flowdown flows (.flow.md) - strict natural-language programs. Read this when the operator asks about flows, wants to build a process, mentions flowdown, asks to run/execute a flow, or you need to edit a .flow.md file."
metadata:
  openclaw:
    emoji: "📐"
disable-model-invocation: true
---

# Flowdown

## Objective

You are here because the operator needs a **repeatable, auditable process** -- not a one-off task, but something that will run the same way every time with explicit error handling, decision branches, and an audit trail. Your objective is to help them build that process as a Flowdown flow, or to execute an existing one correctly.

Flowdown is a markdown-based language for writing strict, executable processes that LLMs follow more exactly. Every flow is a directory at `flows/<kebab-name>/FLOW.md` inside the workspace, and the operator sees them rendered as an interactive flowchart in the right-panel Flowdown visualiser.

This skill tells you: how to author flows, how to open them in the visualiser, how to edit them live, how to steer the operator's attention with `panel_command`, **and -- critically -- how to execute a flow correctly by handing it to the engine instead of running it in your head.**

---

## Authoring vs executing -- READ THIS FIRST

There are three very different things you can do with a flow file:

1. **Authoring** -- you are *writing* or *editing* a `.flow.md` file. Use the rest of this skill.
2. **Executing inline** -- the flow is straightforward and you can handle it step by step in this session.
3. **Executing via engine** -- the flow needs suspension, operator interaction, sub-flows, or a full audit trail.

Mixing these up is the single biggest failure mode. Never improvise -- always use one of the two execution tools.

### Inline execution (`flow_step`)

Use `flow_step` when you read the flow and judge that it is straightforward: no WAITs, no ASK OPERATOR, no sub-flows, no delayed retries. The tool walks you through step by step while you stay in your current session:

```
flow_step({ action: "start", flowName: "email-triage", inputs: { ... } })
→ returns step briefing: body, hints, notes, error handler, scope guidance

(you do the work)

flow_step({ action: "complete", runId: "...", result: "Found 3 emails" })
→ returns next step briefing

(you do the work)

flow_step({ action: "complete", runId: "...", result: "All processed" })
→ { status: "completed" }
```

The engine still owns control flow -- it resolves IF/ELSE/GOTO/RETRY and tells you what is next. You stay focused because each briefing includes:
- **body**: what to do
- **hints/notes/skills**: advisory context for doing it well
- **onError**: what to do if it fails
- **branches**: the branch map if the step has IF/ELSE
- **scope**: what NOT to do yet ("do not start the next step; complete this one first")
- **previousResults**: what earlier steps produced, so you have full context

If you hit a step that needs suspension (WAIT, ASK OPERATOR, sub-flow), `flow_step` tells you: `{ escalate: true, reason: "..." }`. At that point, switch to `flowdown_run` for the remainder.

**Inline is right when:**
- The flow is short and linear (or has light branching)
- You can complete it in this conversation
- Speed matters -- the operator is watching and wants to see progress
- Context from earlier steps helps later steps (you keep it all in session)
- No compliance or audit requirements that demand an immutable event log

### Engine execution (`flowdown_run`)

Use `flowdown_run` when the flow needs features that require a dedicated session:

```
flowdown_run({ flowName: "client-onboarding", inputs: { ... } })
```

The engine spawns a dedicated executor session, dispatches each step via `subagent.run`, and drives the run to completion. You wait for it to finish (up to ~60s) or poll with `flowdown.getRun`.

**Engine is right when:**
- The flow has **WAIT** steps (waiting for external events, hours/days)
- The flow has **ASK OPERATOR** gates (structured human input with timeouts)
- The flow uses **RUN FLOW** or **RUN JOB** (sub-flow/sub-job management)
- The flow has **RETRY with delays** (timer-based retry gaps)
- An immutable audit trail is required (compliance, legal, regulated processes)
- The flow will outlive this session (long-running, may need crash recovery)

After `flowdown_run` returns, you can inspect state via the gateway: `flowdown.getRun`, `flowdown.getRunEvents`, `flowdown.getRunTree`. If the run is still active after the tool's synchronous wait window (~60s), poll `flowdown.getRun` rather than spawning another run.

### How to decide

Read the flow. You are an intelligent agent -- you can judge whether a 3-step email flow needs the full engine or whether you can handle it inline. The decision factors are above, but they are guidance, not hard rules. Consider the operator's context too: are they watching and want fast results? Or is this a background process that should be auditable?

When in doubt, start with `flow_step`. If you hit something that needs the engine, the tool will tell you and you can switch. This is the cheapest path that still handles edge cases.

**Never execute a flow without a tool.** Reading a flow file and improvising the steps without `flow_step` or `flowdown_run` bypasses all tracking, error handling, and branching resolution. Always use one of the two tools.

**Execution triggers (any one is enough):**
- "run this flow", "execute flow X", "run X.flow.md"
- "kick off the <name> flow", "start the <name> playbook"
- The operator opens a flow in the visualiser and asks you to "try it" / "fire it" / "let's run it"
- A skill or job you are doing tells you to invoke a flow

---

## When to use this skill

Read this skill when:
- The operator mentions "flow", "flowdown", ".flow.md", or asks you to "build a process", "design a workflow", or "write a playbook"
- You are asked to create, review, or modify any `.flow.md` file
- **You are asked to run, execute, fire, kick off, or start a flow -- and you call `flowdown_run`, not your own step-by-step improvisation**
- You see a system-prompt note saying "the operator is viewing Flowdown flow X" — they expect you to know how to update what they're looking at
- The operator says something like "show me this as a flowchart" or "open the flow"

Skip this skill for ad-hoc one-off instructions that don't need to be reusable or visualisable.

**Before authoring a new flow from scratch, read `creative-path`.** It's a short lateral-thinking pass that asks whether an existing flow already covers this (extend it instead), whether a trigger + flow wiring skips the agent turn, or whether the task is better done as a job, specialist hand-off, or one-off inline. Skip only when the operator has explicitly asked for a new flow file.

---

## What a flow is

A flow is **not a suggestion** — it is a strict program. When an agent executes a flow, it must not skip steps, reorder steps, or improvise alternatives. The flow file is the source of truth.

Three things a flow is not:
- A **skill** teaches how to do something (knowledge)
- A **plan** describes what to achieve (goals)
- A **flow** prescribes exactly what to do (but not how), in what order, handling every outcome (process)

Flows can call other flows (`RUN FLOW:`), skills (`RUN SKILL:`), and jobs (`RUN JOB:`).

---

## File structure

Every flow file follows this exact structure. The linter enforces every section:

```markdown
# Flow: flow-name

> One-line description of what this flow does.

## Trigger
When and how this flow is activated. Prose for humans.

For flows that need to fire automatically (not just "run manually"),
add a fenced JSON block of trigger declarations at the end of this
section:

```json
[
  { "type": "cron", "schedule": "0 9 * * MON-FRI", "timezone": "Europe/London" }
]
```

Supported types today: `manual`, `cron`, `poller`, `event`.
(`webhook` ships in a later release; see
`planning/flowdown-triggers/`.)

Every declaration must have a `type`. The runtime parses this block
at flow-load time, validates it, and subscribes the flow to the
relevant primitive. Invalid JSON or a missing `type` field is a
lint warning (T1). Prose-only `## Trigger` sections remain
supported but fire only on manual invocation.

Pick a primitive:

- `cron` — fires on a schedule. Use when the flow should run at
  specific times regardless of external state.
- `poller` — fires when an HTTP probe's response changes between
  ticks. Use for external services without push delivery.
- `event` — fires when an inbound channel message matches a filter
  (Telegram, WhatsApp, webchat, …). Use for keyword / command
  handling without a round-trip through an agent session.

Example `event` trigger (fires when a Telegram user sends
`/order <anything>`):

```json
[
  {
    "type": "event",
    "source": "channel",
    "filter": { "channel": "telegram", "text": "/order *" },
    "inputMapping": {
      "text":    "$.text",
      "sender":  "$.senderId",
      "chatId":  "$.chatId",
      "channel": "$.channel"
    }
  }
]
```

`filter` is required (use `{}` to match every message, but almost
always you want at least `channel` or `text`). Full field list and
matching semantics live in the `trigger-setup` skill.

## Inputs
- `input_name` - description of what this input is

(Optional - omit if the flow takes no inputs.)

## Requires
- `skill:send-email` - SMTP email sending for welcome messages
- `tool:crm` - read and write client records in the CRM
- `channel:operator` - human escalation when automation fails

(Optional - omit if the flow needs no external capabilities.
 Format is STRICT: each entry MUST be `- \`kind:name\` - description`.
 The description after the dash is NOT optional -- the parser silently
 skips entries without one, which causes false-positive lint warnings.
 kind is one of: skill, tool, channel, service, api.)

## Steps

### Step Name
Natural language instructions for this step.
Use **bold** keywords (**IF**, **GOTO**, **RUN FLOW:**, etc.) where needed.

**IF** some condition
- do the thing and **STOP**

> **ON ERROR:** what to do if this step fails.

### Another Step Name
...

## On Flow Error
What to do if any unhandled error occurs during the flow.
This is the catch-all. REQUIRED - every flow must have one.
```

Steps are identified by **name**, not number. Names are unique within a flow. Execution order follows document order unless `**GOTO**` redirects.

File convention (V2 layout, the only supported one): every flow is a directory at `flows/<kebab-name>/FLOW.md` inside the workspace. See "Flow layout on disk" below. Writing elsewhere means the LLM can view the flow but the engine will not find it when asked to run.

---

## The 13 primitives

Keywords are **bold** markdown (`**IF**`, not `IF`). Error handlers are blockquotes (`> **ON ERROR:**`). Branch actions are list items. Identifiers are in backticks.

### Control flow

- **`**IF**` condition** — branch on a condition
- **`**ELSE IF**` condition** — chained alternative
- **`**ELSE**`** — fallback branch
- **`**GOTO** Step Name`** — jump to a named step (forward or backward)
- **`**RETRY** up to N times`** — re-attempt the current step; always pair with a "still failing after retries" fallback

### Termination

- **`**STOP**`** — halt the flow entirely (error, abort, early termination)
- **`**RETURN** value`** — flow completed successfully, pass result to caller

The difference: **STOP** = went wrong or aborted. **RETURN** = done, here's the result.

### Suspension

- **`**WAIT**` for X** — pause until condition met or event fires. **Every WAIT must have at least one ON TIMEOUT.**

### Delegation

- **`**RUN FLOW:** \`flow-name\``** — execute another flow, wait for it, continue
- **`**RUN SKILL:** \`skill-name\``** — use a reusable skill (e.g. `send-email`)
- **`**RUN JOB:** "description"`** — spawn an async job
- **`**RUN SCRIPT:** \`script-name\``** — invoke a script colocated with this flow in `scripts/`. Optionally `(timeout 5m)`.
- **`**ASK OPERATOR:** "question"`** — request human input, always pair with `**WAIT**` + `**ON TIMEOUT:**`

### Error handling

- **`> **ON ERROR:** handler`** — what to do if a step fails. Blockquoted, appears at the end of a step.
- **`- **ON TIMEOUT:** after N hours/minutes, action`** — what to do when a WAIT expires. List item directly under the WAIT. Must include a specific time limit.

---

## Flow layout on disk

Every flow is a **directory** under the workspace's `flows/` tree.
The directory name is the flow's canonical name (kebab-case). The flow
body is always named `FLOW.md` (mirroring the `SKILL.md` convention
for skills). Scripts, if any, live under a `scripts/` sub-directory
inside the flow.

```
flows/
  email-assistant/
    FLOW.md
    scripts/
      fetch-imap-unread.sh
      classify-email.py
    README.md          # optional author notes
  hello-test/
    FLOW.md
```

Rules the linter enforces:

- **S9**: the body file inside a flow directory must be named exactly
  `FLOW.md`. A legacy `<name>.flow.md` is an error.
- **S10**: the `# Flow: <name>` heading inside `FLOW.md` must match the
  enclosing directory name (kebab-case).
- **R5**: every `**RUN SCRIPT:** \`X\`` must resolve to a file named
  `X.{sh,py,ts,js,mjs}` inside the flow's own `scripts/` directory.

`**RUN FLOW:** \`name\`` callers do not change -- they reference the
flow by name, the resolver finds the directory.

---

## When to write a script, when to write prose

Flows can call colocated scripts with `**RUN SCRIPT:** \`name\``. Use a
script when the work is **deterministic, repeatable, and purely
computational** -- things where the LLM has no useful judgement to add
and reproducibility matters:

- Parsing a fixed JSON or CSV shape
- Computing a date window, a hash, a regex extraction
- Hitting a specific HTTP endpoint with known auth
- Running an `imapclient` / `sqlite3` / `curl` command with specific flags
- Shaping or filtering a list of known structure

Use **prose** (no script) when the work needs the LLM's judgement:

- Classifying an email's intent or tone
- Deciding whether to proceed with a destructive action
- Summarising a conversation or composing a reply
- Anything a human reading the outcome would call "a judgement call"

**Two rules of thumb:**

1. **If two different runs with the same inputs should produce the
   exact same output, it's a script.** If the LLM might phrase things
   differently, draw different conclusions, or notice different
   nuances -- it's prose.
2. **Don't script around the LLM's weaknesses.** If the executor
   struggles with a tool, improve the tool's interface or teach a
   skill -- don't write a script that papers over the gap.

When you (the authoring agent) are drafting a new flow and you see a
step that is obviously deterministic, propose writing a colocated
script for it. You have filesystem access to the workspace's flow
directory -- create `scripts/<name>.{sh,py,ts}`, implement it, and
reference it from the flow with `**RUN SCRIPT:**`. No separate tool
registration is needed; the runtime discovers scripts by colocation.

### Script contract

Scripts read a JSON dispatch context on stdin and write a single JSON
object to stdout:

```json
// stdin (from runner to script)
{
  "runId": "r_...",
  "dispatchId": "d_...",
  "stepName": "Fetch unread",
  "inputs": { ... },
  "previousResults": { "<step name>": <result>, ... },
  "stepScratchpad": { ... } | null,
  "flowDir": "/abs/path/to/flows/this-flow",
  "scriptsDir": "/abs/path/to/flows/this-flow/scripts"
}

// stdout (from script to runner)
{ "ok": true,  "result": <any JSON>           }
{ "ok": false, "error":  "explanation of why" }
```

Stderr is captured into the audit log (first 50 lines) as `[stderr]`
engine-log entries. stdout log lines are captured the same way as
`[stdout]`. Default timeout is 60 seconds; override per call via
`**RUN SCRIPT:** \`name\` (timeout 5m)`.

Supported extensions: `.sh`, `.py`, `.ts`, `.js`, `.mjs`. The runner
picks by file extension -- no shebang required. First match wins.

---

## What vs how -- the most important authoring principle

**Flows say WHAT to do, not HOW to do it.** A step should describe the desired outcome ("check all inboxes for unread emails from Frank") not the implementation (`gog gmail search 'is:unread' --account frank@...`). The executor has tools, skills, and judgement -- let it pick the method. Embedding shell commands, API calls, or tool-specific syntax in step prose makes the flow brittle and couples it to implementation details that change independently.

If the executor genuinely needs a nudge about implementation, use the advisory lines -- that is what they are for:

- `> Hint:` -- one or two sentences of step-specific tribal knowledge. "Use the REST endpoint, not GraphQL -- it rate-limits on lookups."
- `> **Notes:**` -- a paragraph or two of detail too long for a hint but too narrow to be a reusable skill. Scoped to THIS step.
- `> Skills:` -- name skills the executor should read before acting. The knowledge lives in the skill, not in the flow.

The heuristic: the step body is the **contract** (what must happen). Hints and notes are **advice** (how to do it well). If you removed all the hints, the flow should still be correct -- just potentially less efficient.

**Good:**
```markdown
### Fetch unread emails
Check all configured inboxes for unread emails from Frank.
Merge results into a single list tagged by source.

> Hint: iCloud and operator-slug use IMAP; Gmail uses the gog CLI.
> Skills: `email-triage`
```

**Brittle:**
```markdown
### Fetch unread emails
gog gmail search 'is:unread category:primary' --max 5 --account <operator-email> --json
python3 ~/.openclaw/workspaces/main/skills/imap/scripts/imap_client.py search --account icloud ...
```

The first version survives a tool migration. The second breaks the moment a path or flag changes.

---

## Step cost and engine guards -- the second authoring constraint

Every step transition is a fresh LLM dispatch: a new `dispatchId`, a new user-turn message, and a few seconds of latency. The executor session is reused across dispatches so the assistant's prior turns stay in context, and the engine now trims redundant context on same-step and new-step re-dispatches (the flow file, inputs, and prior results are dropped from turns 2+; a periodic refresh every 20 turns or 20 KB of prompt text re-posts the whole universe). So a step transition is cheap in tokens, not just in latency. Each dispatch is still the only point the engine can enforce anything. Between dispatches the executor is free prose; at a dispatch the engine chooses the branch, resolves `GOTO`, suspends on `WAIT` / `ASK OPERATOR`, schedules retry delays, and writes one audit row.

That means every step body is a trade-off between two real costs:

1. **Transition cost.** More steps = more dispatches = more latency and more tokens spent on the dispatch prelude.
2. **Guard cost.** Fewer steps = fewer checkpoints = no way for the engine to suspend, retry-with-delay, or audit *inside* the step. Whatever happens inside one step body is opaque: the executor runs the whole thing in one turn, and the engine only sees the final `flow_state` call.

**Decision rule:** batch iteration inside a single step when every iteration is routine work with no suspension point. Decompose into a **sentinel loop** (phased steps around a queue in `stepScratchpad`) when any iteration may need an engine guard.

### When batching is right

The body is a for-each over uniform items, no item can trigger `ASK OPERATOR` / `WAIT` / `RETRY with a gap`, and a single `> **ON ERROR:**` that skips the failed item is sufficient audit.

```markdown
### Classify all items
For each item in the fetched list, produce a verdict using the
configured rules. Collect results.

> **ON ERROR:** Log the failed item, skip it, continue with the rest.
```

One dispatch. Fast. Opaque per-item -- acceptable when no iteration needs a guard.

### When a sentinel loop is right

Any iteration may need real suspension (operator approval, delayed retry, timed wait), or per-item audit matters (one `step_completed` row per item). The pattern: one "collect" step, one "pop and classify" step that `GOTO`s back to itself, one "handle" step per branch, a "summarise" terminal. `stepScratchpad` carries the queue across the loop. The engine guards every iteration.

```markdown
### Collect items
Fetch the items to process. Merge into one list.

**IF** the list is empty
- **RETURN** "Nothing to process"

Return the merged list in the step's result as `queue`.

> **ON ERROR:** Fail this step; On Flow Error handles it.

### Classify next item
On first entry read the queue from previousResults["Collect items"]
and store it in stepScratchpad. On every later entry, pop the next
item from stepScratchpad and leave the remaining queue in scratchpad.

**IF** the queue is empty
- **GOTO** Summarise results

Classify the popped item: skip, safe, or needs-approval.

**IF** needs-approval
- **ASK OPERATOR:** "<concise question about this one item>"
- **WAIT** for operator response
  - **ON TIMEOUT:** after N hours, append a "timed out" outcome to stepScratchpad and **GOTO** Classify next item

**IF** skip
- Append a "skipped" outcome to stepScratchpad and **GOTO** Classify next item

Return the current item to the handler.
**GOTO** Handle item

> **ON ERROR:** Append a "classify failed" outcome to stepScratchpad and **GOTO** Classify next item

### Handle item
Execute the action for the item just classified. Append the outcome to
`outcomes` in stepScratchpad of "Classify next item" via returning the
outcome in this step's result so the next classify iteration can pick
it up from previousResults.

**GOTO** Classify next item

> **ON ERROR:** Record a "handle failed" outcome and **GOTO** Classify next item

### Summarise results
Compile `outcomes` into a human summary.

**RETURN** the summary
```

Notes on the pattern:

- **`stepScratchpad` is step-local.** It survives a `WAIT` + wake and a retry re-dispatch of the *same* step, and it is cleared when the step reaches any terminal status. It does **not** leak to the next step. The queue lives on the "Classify next item" step -- the step that reads and shrinks it -- not on "Collect items".
- **Hand state over exactly once at the step boundary.** The collect step writes the queue into its `result`. The first dispatch of "Classify next item" reads that queue from `previousResults["Collect items"]` and moves it into its own `stepScratchpad`. From then on every iteration of the classify step reads *only* from its scratchpad.
- **Do not echo the queue back into `result` on each iteration.** An iteration's `result` should be *only* the per-item outcome (the verdict for this one item, the handle step's return value, etc.). Echoing the queue in `result` makes `previousResults[stepName]` carry a growing list that every subsequent dispatch has to ship.
- **What goes in each slot:**
  - `stepScratchpad` (survives within a step, cleared when the step terminates) -- queue, accumulated outcomes, phase marker, any state you need across waits and retries *within this step*.
  - `result` (survives the whole run as `previousResults[stepName]`, visible to other steps) -- the step's **output** as other steps see it. For a sentinel iteration that's the verdict for one item; for the summary step that's the final report. Never the work-in-progress state.
- **Every `GOTO` inside a branch counts as a real backward jump.** The linter's L5 rule allows this because the queue shrinks on each pass -- name the exit condition (`queue empty → GOTO Summarise`) explicitly.

### How to choose

Ask, per step body: *would any iteration ever need the engine to suspend, delay, or leave a per-item audit row?*

- **No → batch.** One step, prose for-each, one `ON ERROR`.
- **Yes → sentinel loop.** Three steps around a `stepScratchpad` queue.

Do not mix patterns inside one step. A batched step with an embedded `ASK OPERATOR` keyword doesn't work: the engine sees only one `flow_state` call at the end of the dispatch, so the operator suspension inside the loop is a no-op. If the keyword appears inside the loop body, the loop must be a sentinel loop.

---

## Authoring rules

Follow these when writing or editing flows. The linter will reject flows that break them.

1. **Every step needs error coverage.** Each step either has its own `> **ON ERROR:**` or is caught by the flow-level `## On Flow Error` section. No step may silently fail.
2. **Every WAIT needs a paired ON TIMEOUT.** No exceptions.
3. **Every RETRY needs a max count AND a "still failing" fallback.**
4. **Every IF should have an ELSE.** Warning, not error, but aim for completeness.
5. **Every GOTO target must exist.** No dangling jumps. Case-insensitive match on step names.
6. **Every branch path must terminate** — reach STOP, RETURN, GOTO, or flow naturally to the next step.
7. **The flow must terminate.** At least one path must reach STOP or RETURN.
8. **No infinite loops.** Any backward GOTO must have a bounded exit (counter, retry, condition).
9. **Keywords are UPPERCASE and bold.** `**IF**`, not `if` or `IF` or `**if**`.
10. **Natural language uses normal sentence case.** Not everything is a keyword.
11. **Steps longer than 30 lines** are a sign you should break into a sub-flow, unless the length comes from batched iteration prose that has no need for per-iteration engine guards.
12. **If a suspension keyword (`ASK OPERATOR`, `WAIT`, `RETRY with a gap`) belongs inside a per-item loop, use a sentinel loop, not a batched step.** The engine can only suspend at step boundaries. If the executor calls `flow_state({action: "wait"})` from inside a batched for-each, the engine *will* suspend -- but on resume it re-dispatches the **same step from the top** with `operatorResponse` populated. There is no free "continue where you left off" inside a step body: the LLM has to rebuild loop state from `stepScratchpad` by hand, and a batched step's prose doesn't describe that reconstruction. In practice this means losing per-iteration state, double-processing items already handled, or skipping the one that triggered the wait. A sentinel loop avoids the problem by making each iteration its own step boundary.
13. **One branch chain per step.** A step may contain one top-level `**IF**` chain: one `**IF**`, any number of `**ELSE IF**` clauses, and at most one `**ELSE**`. If you need a second independent decision, split it into another `### Step Name` and connect it with `**GOTO**` or normal fallthrough. Do not put two separate IF/ELSE blocks in one step.

---

## Example flow

```markdown
# Flow: inbound-email-triage

> Triage an incoming email and route it to the correct handler.

## Trigger
When a new email arrives in the shared inbox.

## Inputs
- `email` - the incoming email (sender, subject, body, attachments)

## Steps

### Spam check
Assess whether this email is spam, automated junk, or a genuine message.

**IF** the email is spam or automated junk
- log it as spam and **STOP**

> **ON ERROR:** treat as genuine and continue (fail open -- never discard a real email)

### Identify intent
Read the `email` and determine the category: new enquiry, support request, billing, partnership, or other.

**IF** you cannot determine a clear category
- categorise as "other"

> **ON ERROR:** categorise as "other" and continue

### Route by category

**IF** category is "new enquiry"
- **RUN FLOW:** `handle-new-enquiry`

**ELSE IF** category is "support request"
- **RUN FLOW:** `handle-support-ticket`

**ELSE**
- **ASK OPERATOR:** "Unrecognised email from [sender]. How should we handle this?"
- **WAIT** for operator response
- **ON TIMEOUT:** after 4 hours, send a holding reply

> **ON ERROR:** send a holding reply and alert the operator

### Log outcome
Record what happened: sender, subject, category, handler, outcome.

**RETURN** the log entry

## On Flow Error
Send a polite holding reply to the sender.
Alert the operator with full error details.
**STOP**
```

---

## Showing a flow to the operator

The operator has an interactive Flowdown visualiser in the right panel that renders `.flow.md` files as rich flowcharts with cards, connectors, sub-flow navigation, and live updates. Use it whenever you author or edit a flow.

### Opening a flow

When you write or modify a `.flow.md` file, **always open it in the visualiser** so the operator can see the result. Use the existing `workspace_preview` tool — the UI auto-detects the `.flow.md` extension and opens the Flowdown pane instead of the plain file previewer:

```
workspace_preview({
  workspaceId: "<workspace-id>",
  path: "flows/my-flow/FLOW.md",
  mode: "wide"
})
```

Use `mode: "wide"` for flows — the flowchart benefits from the full panel width.

### Live edits

When you edit a `.flow.md` file with `workspace_write_file`, the visualiser detects the change within ~1-1.5 seconds and re-renders automatically, flashing the changed steps in amber. You do NOT need to re-open the preview after editing. Just write and the operator sees the update.

### Steering the operator's attention: `panel_command`

After making changes, use the `panel_command` tool to guide the operator's eye to what changed. Available commands:

- **`flowdown.focus_step`** with `stepName` — pans and zooms to a specific step, selects it in the detail panel. Use this after editing a step so the operator immediately sees your change in context.
- **`flowdown.zoom_fit`** — fits the whole flow into view. Use after large structural changes.
- **`flowdown.zoom_in` / `flowdown.zoom_out` / `flowdown.reset_view`** — incremental zoom controls.
- **`flowdown.clear_selection`** — deselects any currently-selected step.
- **`flowdown.open`** with `workspaceId` + `path` — opens a flow in the visualiser (equivalent to `workspace_preview` auto-routing).
- **`flowdown.push_subflow`** with `workspaceId` + `path` — stacks a sub-flow on top of the current flow in breadcrumbs. Use when discussing sub-flows a flow references.
- **`flowdown.pop_subflow`** — pops back to the parent flow.
- **`panel.close`** — closes the right-panel tool entirely.

### Typical interaction pattern

1. Operator: "add error handling to the verify step"
2. You: read the current flow file via `workspace_read_file`
3. You: write the updated flow with `workspace_write_file` (add `> **ON ERROR:**` clause)
4. Visualiser auto-refreshes, the Verify step flashes amber
5. You: call `panel_command` with `{ command: "flowdown.focus_step", stepName: "Verify setup completeness" }` — the card pans into view and the detail panel opens
6. You: tell the operator in chat what you changed and why

### Knowing what the operator is looking at

When the operator has the Flowdown visualiser open, every user message you receive silently includes context in the system prompt like:

```
The operator is viewing Flowdown flow "inbound-email-triage" at flows/inbound-email-triage/FLOW.md in workspace ws_xxxxx.
They currently have step "Route by category" selected in the detail panel.
```

Use this context:
- You already know which flow and step they care about — don't ask, just act
- Reference the selected step naturally ("I'll update the Route by category step to...")
- Default to editing the currently-viewed flow unless they explicitly name another

---

## Authoring workflow

When the operator asks for a new flow or changes to an existing one:

1. **Clarify intent.** What is the trigger? What are the inputs? What's the happy path? What can go wrong? If anything is ambiguous, ask one pointed question and move on.
2. **Plan the steps mentally.** Name each step with a short verb phrase ("Spam check", "Route by category", "Send kickoff message"). Document-order = execution order.
3. **Write the file.** Use `workspace_write_file` to create `flows/<kebab-name>/FLOW.md` inside the workspace. Directory name is kebab-case and matches the `# Flow: <name>` header (S10 enforces this). IMPORTANT: it MUST be under `flows/` — the execution engine's registry only looks there.
4. **Open it.** Call `workspace_preview` with `mode: "wide"` — the visualiser renders it.
5. **Focus the key step.** Call `panel_command` with `flowdown.focus_step` on the most important step (the one the user cares about, or a decision node).
6. **Talk about it.** Explain what the flow does, where the branches go, where it terminates. The operator is looking at your work in real time.
7. **Iterate.** They'll ask for changes. Edit the file in place, call `panel_command` to focus on what changed.

---

## Sub-flows

A flow can call another flow with `**RUN FLOW:** \`flow-name\``. The called flow runs to completion and returns control. Use sub-flows when:

- A step is longer than ~30 lines (break it out)
- The same process appears in multiple parent flows (extract it)
- Branches diverge significantly (each branch becomes its own flow)

Maximum recommended depth: 3 levels. Circular references (A -> B -> A) are forbidden — the linter will catch them.

When you reference a sub-flow in a flow file, you can also push it onto the visualiser stack so the operator can see it:

```
panel_command({
  command: "flowdown.push_subflow",
  workspaceId: "<workspace-id>",
  path: "flows/handle-new-enquiry/FLOW.md",
  flowName: "handle-new-enquiry"
})
```

The operator sees breadcrumbs (`inbound-email-triage > handle-new-enquiry`) and can click back to the parent.

---

## Linter

The Flowdown linter validates flow files against structural, error-coverage, logic, reference, and style rules.

### When you MUST lint

Flowdown's whole point is unambiguous execution. A flow with structural or logic errors must never reach the runtime. Call `flowdown_lint` in these situations — every time, without exception:

1. **Before saving a flow** to any `flows/` directory. If the lint returns errors, do not write the file. Fix the issues and re-lint first.
2. **Before running a flow** via `flowdown_run` or `flow_step`. If lint errors exist, refuse to run and surface the errors to the operator.
3. **After any major edit** — adding / removing / reordering steps, changing branch structure, rewriting decision logic, renaming a step referenced by GOTO. Small wording tweaks to prose do not require a re-lint; structural changes do.

Linting is cheap (sub-second for a typical flow) and catches the class of bug that can silently corrupt a run — missing ELSE branches, unreachable steps, infinite loops, dangling GOTOs, unbalanced code fences, ambiguous decision chains.

### Rules to know by heart (the ones that fail most often)

- **S5**: flow must have `## On Flow Error` — no exceptions
- **E1**: every step must have ON ERROR OR be caught by On Flow Error
- **E2**: every WAIT must have at least one ON TIMEOUT with a specific time
- **E3/E4**: every RETRY needs max count AND "still failing" fallback
- **L3**: every GOTO must target an existing step name
- **L5**: no infinite loops — backward GOTOs need a bounded exit
- **L6**: every branch path must terminate
- **L10**: a bare `**ELSE**` must not follow multiple standalone `**IF**` blocks — use `**ELSE IF**` to chain them, or split into separate decisions
- **L10**: each step may contain only one top-level branch chain — split separate decisions into separate steps
- **L11**: `**RETURN**` and `**STOP**` are flow terminators, not English — they must start a line (or follow an `**IF**`/`**ELSE**` preamble) and must not share a line with "do not terminate" / "must complete" / "continue to next" language
- **M1**: code fences must be balanced (every ``` opener has a closer)
- **K1**: steps must not carry large bulleted guidance blocks (voice, tone, style rules, domain reference). Those belong in a skill; the step says "**RUN SKILL:** `name`" or "following the `name` skill" and trusts the skill for the detail. Thresholds: >8 top-level bullets or >500 chars of top-level bullet content
- **Y1**: keywords must be UPPERCASE and bold

---

## Do not

- **Do not create a flow for trivial one-off instructions.** Flows are for reusable, repeatable processes. For a single-file fix, just do the work inline.
- **Do not use plain prose for decisions** — always use `**IF**` / `**ELSE**` so the linter can verify the branches.
- **Do not forget ON ERROR.** A flow without error coverage is invalid.
- **Do not reference flow files by path in `RUN FLOW:`** — use the flow name in backticks: `` `handle-new-enquiry` ``, not `` `flows/handle-new-enquiry/FLOW.md` ``. The engine's resolver indexes every `FLOW.md` under `<workspace>/flows/` by its `# Flow:` header, so the bare name is enough.
- **Do not number your steps.** Step headers are `### Step Name`, not `### Step 1: Name` (v1.2 format).
- **Do not skip opening the visualiser** after authoring. The operator needs to see the result. Use `workspace_preview` with `mode: "wide"`.

---

## Improve flows from execution feedback

Flows are living documents. When a flow is executed and problems surface, the flow should be updated -- not left for the next executor to hit the same issue.

**After a run completes or fails**, check the audit log (`flowdown.getRunEvents`) for `engine_log` entries where the executor reported problems. These are the feedback loop. Common patterns:

- **Step prose assumed something about a tool that was wrong** → add a `> Hint:` with the correct behaviour, or rephrase the step body
- **ON ERROR handler fired but the recovery was inadequate** → strengthen the error handler
- **A step was ambiguous and the executor guessed** → clarify the prose or add a `> **Notes:**` block
- **A step took much longer than expected** → consider splitting it or adding a `> Hint:` about the expected approach
- **The same failure keeps recurring across runs** → the flow has a structural problem, not an execution problem. Fix the flow.

**When to update vs when to save to memory:**
- If the lesson applies to THIS flow → update the `.flow.md` file directly (add hints, fix prose, improve error handlers)
- If the lesson applies to a tool or skill used by many flows → update the skill or save to engram
- If the lesson is about the platform or environment → save to engram

The goal: every flow gets better with each execution. The executor's audit log entries feed back into the authoring cycle.

---

## Reference

- Full specification: `planning/flowdown/FLOW-SPEC.md` in the agency-agent repo (v1.6)
- Engine + registry design: `planning/flowdown/BUILD-PLAN-ENGINE.md`
- Example flows: `planning/flowdown/examples/` -- four complete working flows to study
- Visualiser prototype: `planning/flowdown/ui-prototype/explorer-v6.html`
