---
name: flowdown
description: "Author, edit, and visualise Flowdown flows (.flow.md) - strict natural-language programs that agents execute step by step. Read this when the operator asks about flows, wants to build a process, mentions flowdown, or you need to edit a .flow.md file and show the operator the result in the visualiser."
metadata:
  openclaw:
    emoji: "📐"
disable-model-invocation: true
---

# Flowdown

Flowdown is a markdown-based language for writing strict, executable processes that LLMs follow more exactly. Flow files live in the workspace as `.flow.md` files and the operator sees them rendered as an interactive flowchart in the right-panel Flowdown visualiser.

This skill tells you: how to author flows, how to open them in the visualiser, how to edit them live, and how to steer the operator's attention with `panel_command`.

---

## When to use this skill

Read this skill when:
- The operator mentions "flow", "flowdown", ".flow.md", or asks you to "build a process", "design a workflow", or "write a playbook"
- You are asked to create, review, or modify any `.flow.md` file
- You see a system-prompt note saying "the operator is viewing Flowdown flow X" — they expect you to know how to update what they're looking at
- The operator says something like "show me this as a flowchart" or "open the flow"

Skip this skill for ad-hoc one-off instructions that don't need to be reusable or visualisable.

---

## What a flow is

A flow is **not a suggestion** — it is a strict program. When an agent executes a flow, it must not skip steps, reorder steps, or improvise alternatives. The flow file is the source of truth.

Three things a flow is not:
- A **skill** teaches how to do something (knowledge)
- A **plan** describes what to achieve (goals)
- A **flow** prescribes exactly what to do, in what order, handling every outcome (process)

Flows can call other flows (`RUN FLOW:`), skills (`RUN SKILL:`), and jobs (`RUN JOB:`).

---

## File structure

Every flow file follows this exact structure. The linter enforces every section:

```markdown
# Flow: flow-name

> One-line description of what this flow does.

## Trigger
When and how this flow is activated. e.g. "When a new email arrives in the shared inbox."

## Inputs
- `input_name` - description of what this input is

(Optional - omit if the flow takes no inputs.)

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

File convention: `.flow.md` extension, kebab-case filename matching the flow name. Live in a `flowdown/` directory within the workspace, or subdirectories like `flowdown/onboarding/`.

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
- **`**ASK OPERATOR:** "question"`** — request human input, always pair with `**WAIT**` + `**ON TIMEOUT:**`

### Error handling

- **`> **ON ERROR:** handler`** — what to do if a step fails. Blockquoted, appears at the end of a step.
- **`- **ON TIMEOUT:** after N hours/minutes, action`** — what to do when a WAIT expires. List item directly under the WAIT. Must include a specific time limit.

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
11. **Steps longer than 15 lines** are a sign you should break into a sub-flow.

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
  path: "flowdown/my-flow.flow.md",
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
The operator is viewing Flowdown flow "inbound-email-triage" at flowdown/inbound-email-triage.flow.md in workspace ws_xxxxx.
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
3. **Write the file.** Use `workspace_write_file` to drop the `.flow.md` into the workspace's `flowdown/` directory. Use kebab-case filename matching the flow name.
4. **Open it.** Call `workspace_preview` with `mode: "wide"` — the visualiser renders it.
5. **Focus the key step.** Call `panel_command` with `flowdown.focus_step` on the most important step (the one the user cares about, or a decision node).
6. **Talk about it.** Explain what the flow does, where the branches go, where it terminates. The operator is looking at your work in real time.
7. **Iterate.** They'll ask for changes. Edit the file in place, call `panel_command` to focus on what changed.

---

## Sub-flows

A flow can call another flow with `**RUN FLOW:** \`flow-name\``. The called flow runs to completion and returns control. Use sub-flows when:

- A step is longer than ~15 lines (break it out)
- The same process appears in multiple parent flows (extract it)
- Branches diverge significantly (each branch becomes its own flow)

Maximum recommended depth: 3 levels. Circular references (A -> B -> A) are forbidden — the linter will catch them.

When you reference a sub-flow in a flow file, you can also push it onto the visualiser stack so the operator can see it:

```
panel_command({
  command: "flowdown.push_subflow",
  workspaceId: "<workspace-id>",
  path: "flowdown/handle-new-enquiry.flow.md",
  flowName: "handle-new-enquiry"
})
```

The operator sees breadcrumbs (`inbound-email-triage > handle-new-enquiry`) and can click back to the parent.

---

## Linter

The Flowdown linter validates flow files against structural, error-coverage, logic, reference, and style rules. Run it after writing a flow to catch problems.

Rules to know by heart (the ones that fail most often):
- **S5**: flow must have `## On Flow Error` — no exceptions
- **E1**: every step must have ON ERROR OR be caught by On Flow Error
- **E2**: every WAIT must have at least one ON TIMEOUT with a specific time
- **E3/E4**: every RETRY needs max count AND "still failing" fallback
- **L3**: every GOTO must target an existing step name
- **L5**: no infinite loops — backward GOTOs need a bounded exit
- **L6**: every branch path must terminate
- **Y1**: keywords must be UPPERCASE and bold

If the user has a linter command available, run it and fix any errors before opening the flow in the visualiser.

---

## Do not

- **Do not create a flow for trivial one-off instructions.** Flows are for reusable, repeatable processes. For a single-file fix, just do the work inline.
- **Do not use plain prose for decisions** — always use `**IF**` / `**ELSE**` so the linter can verify the branches.
- **Do not forget ON ERROR.** A flow without error coverage is invalid.
- **Do not reference flow files by path in `RUN FLOW:`** — use the flow name in backticks: `` `handle-new-enquiry` ``, not `` `flowdown/handle-new-enquiry.flow.md` ``.
- **Do not number your steps.** Step headers are `### Step Name`, not `### Step 1: Name` (v1.2 format).
- **Do not skip opening the visualiser** after authoring. The operator needs to see the result. Use `workspace_preview` with `mode: "wide"`.

---

## Reference

- Full specification: `planning/flowdown/FLOW-SPEC.md` in the agency-agent repo (v1.2)
- Example flows: `planning/flowdown/examples/` — four complete working flows to study
- Visualiser prototype: `planning/flowdown/ui-prototype/explorer-v6.html`
