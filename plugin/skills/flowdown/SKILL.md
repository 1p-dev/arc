---
name: flowdown
description: "Author, review, lint, preview, compile, and run Flowdown FLOW.md business-process specifications. Use when the operator mentions flows, Flowdown, FLOW.md, repeatable processes, workflow drafting, flow compilation, or flow execution."
metadata:
  openclaw:
    emoji: "📐"
disable-model-invocation: true
---

# Flowdown

## Purpose

Use this skill when the operator wants a repeatable, auditable business process.

Flowdown source is a readable `FLOW.md` specification. It is not the runtime program. The lifecycle is:

1. The operator and LLM co-author a readable `FLOW.md`.
2. The linter validates that the source is clear, complete, and safe to compile.
3. A compiler LLM turns the source into a reusable executable artifact.
4. The runtime starts and manages that artifact.
5. The artifact calls agents, logs status, updates progress, asks operators, and saves results through the Flowdown runtime surface.

The operator-facing source must stay readable. Put implementation mechanics in the compiled artifact, not in `FLOW.md`.

## The Boundary

A flow describes the business process, decisions, approvals, external systems, allowed side effects, failure handling, healing policy, and final result.

A flow does not describe generated-code mechanics. Never write source text that tells the executor how to manage:

- queues
- current-item variables
- `previousResults`
- `stepScratchpad`
- dispatch payloads
- run IDs or dispatch IDs
- retry plumbing
- JSON payload wiring
- code fences
- JSON literals
- JSON trigger declarations
- JSON schemas
- local temp files
- API client implementation details
- "on first entry" / "on later entry" re-entry state

Those belong in the compiled program.

Bad source:

```markdown
### Classify next email
On first entry, read queue from previousResults["Collect unread support emails"]
and move it into stepScratchpad. On each later entry, pop the next email.
```

Good source:

```markdown
### Review unread support emails
Review every unread support email in the support inbox.
Classify each message as support request, sales enquiry, spam, or needs operator attention.

**IF** a message involves refunds, legal threats, angry customers, account closure, billing disputes, or unclear technical details
- **ASK OPERATOR:** "Approve the proposed handling for this message?"
- **WAIT** for operator response
  - **ON TIMEOUT:** after 4 hours, leave the message escalated and include it in the final summary

> **ON ERROR:** log the failure, leave unhandled messages escalated, and continue to the final summary
```

The compiler may implement the good source with a queue, loop, scratch file, cursor, JSON schema, trigger declaration, or helper functions. The source must not say that.

## File Layout

Every flow lives in the workspace under:

```text
flows/<kebab-flow-name>/FLOW.md
```

The heading must match the directory name:

```markdown
# Flow: daily-support-email-review
```

## Required Structure

Use this structure for every new flow:

```markdown
# Flow: flow-name

> One-line description.

## Trigger
When this process runs, in plain English. Do not include JSON, cron objects, code fences, or machine trigger declarations.

## Inputs
- `input_name` - what this input means and where it comes from

## Requires
- `kind:name` - why this capability is needed

## Assumptions
- "term" - what this term means in this flow

## Healing
Plain-language guidance for runtime healing.

### Safe to fix
- generated artifact defects that preserve this business process

### Warn operator
- any change to approvals, recipients, external side effects, or final outputs

### Notes
Context the healing system must use when judging failures.

## Steps

### Business Step Name
Plain English business instruction.

**IF** condition
- business action

> **ON ERROR:** recovery action

## On Flow Error
Catch-all handling for unhandled failures.
**STOP**
```

`## Inputs`, `## Requires`, and `## Assumptions` may be omitted only when genuinely empty. `## Healing`, `## Steps`, and `## On Flow Error` are required.

## Keywords

Use keywords only where they remove ambiguity for linting and compilation:

- `**IF**`, `**ELSE IF**`, `**ELSE**` for decisions
- `**GOTO**` only when a named business phase should be revisited
- `**RETRY** up to N times` for business-level retries
- `**WAIT**` with `**ON TIMEOUT:**` for suspension
- `**ASK OPERATOR:**` with `**WAIT**` for human decisions
- `**RUN FLOW:**`, `**RUN SKILL:**`, `**RUN JOB:**` for delegation
- `**RETURN**` for successful completion
- `**STOP**` for aborting or ending after failure
- `> **ON ERROR:**` for step-level error handling

Every `WAIT` must have an `ON TIMEOUT`. Every risky external side effect must have an explicit approval or safety rule.

## Authoring Rules

- Write business-readable prose. If an operator would say "this looks like code", rewrite it.
- Say what must happen, not how to implement it.
- Do not include code fences, JSON trigger blocks, JSON return objects, JSON schemas, or machine payload examples.
- Use one step per meaningful business phase, not one step per internal loop operation.
- For repeated work, say "review every unread email" or "process all eligible invoices". Do not describe popping a queue.
- State high-risk actions explicitly: sending, deleting, paying, refunding, cancelling, posting, updating records, or notifying external people.
- State which high-risk actions need operator approval.
- State what happens on errors, timeouts, unclear decisions, empty input, and partial completion.
- Keep domain guidance in skills. A flow may say `**RUN SKILL:** \`support-reply-guidance\`` but should not embed a long support manual.
- If the source lacks a business rule needed to compile safely, ask for the missing rule instead of inventing it.

## Creating Or Editing A Flow

1. Search existing context and flows before creating a new one.
2. Ask at most one pointed clarification if the business process is blocked by ambiguity.
3. Draft `flows/<kebab-name>/FLOW.md`.
4. Run `flowdown_lint` before presenting it as done.
5. If lint fails, fix the source and lint again.
6. Open the flow in the visualiser with `workspace_preview` in wide mode.
7. Use `panel_command` to focus the most important changed step.

Do not present a new flow as accepted if it only passes structurally but still reads like implementation pseudo-code.

## Compiling A Flow

When the operator asks to compile, build, implement, regenerate, or test a flow as runnable code, use the `flowdown-compiler` skill.

Compilation is an LLM task. Do not hand-write low-level runtime steps into the source file to compensate for missing compiler behaviour. If the compiler needs a loop, queue, schema, API call, local file, or retry wrapper, it generates that in the artifact.

Normal compile path:

1. Confirm the `FLOW.md` is lint-clean and business-readable.
2. Start `flow.compile.start` for the flow.
3. Let the compiler LLM generate the artifact and manifest.
4. Check `flow.compile.status`.
5. Use `flow.compile.accept` only when the build report is acceptable.
6. Start the accepted build through the run-management surface when requested.

## Running A Flow

The new model runs compiled artifacts. Prefer the compile/run path over old step-by-step agent execution.

Before running:

- lint the source
- confirm an accepted build exists for the flow
- confirm required capabilities and grants are available
- start the run through the runtime management API

If no compiled build exists, compile first. Do not "execute" a flow by reading `FLOW.md` and improvising the process in chat.

## Visualiser

Open or refresh a flow with:

```json
{
  "workspaceId": "<workspace-id>",
  "path": "flows/<flow-name>/FLOW.md",
  "mode": "wide"
}
```

Use `panel_command` to focus important steps after edits:

- `flowdown.focus_step`
- `flowdown.zoom_fit`
- `flowdown.open`
- `flowdown.push_subflow`
- `flowdown.pop_subflow`

## Linter Expectations

The linter must reject source that is structurally invalid, unsafe, or code-like.

Know these common failures:

- missing `## Healing`
- missing `## On Flow Error`
- `WAIT` without `ON TIMEOUT`
- risky side effect without approval or fallback
- dangling `GOTO`
- ambiguous `ELSE`
- `RETURN` or `STOP` used as prose
- runtime implementation mechanics in source, such as `previousResults`, `stepScratchpad`, queue popping, dispatch context, or current-item state
- code fences or JSON-like literals in source, such as a fenced cron trigger block or `**RETURN** { "handled": 0 }`

If a flow passes lint but still contains runtime mechanics, treat that as a linter bug and fix the linter or source before proceeding.

## Do Not

- Do not revive the old sentinel-loop style in `FLOW.md`.
- Do not write "on first entry", "on later entry", "pop the next item", or "move into scratchpad".
- Do not expose `previousResults` or `stepScratchpad` to operators.
- Do not put JSON, code blocks, schemas, cron objects, or machine payload shapes in `FLOW.md`.
- Do not make the source look like a low-level execution language.
- Do not run a flow by improvising the steps in chat.
- Do not skip linting before previewing, compiling, or running.

## References

- `planning/flowdown/FLOW-SPEC.md`
- `planning/flowdown/FLOW-RUNTIME-SPEC.md`
- `planning/flowdown/FLOWDOWN-TOOLS-SPEC.md`
- `planning/flowdown/COMPILER-RUNTIME-PLAN.md`
- `plugin/skills/flowdown-compiler/SKILL.md`
