---
name: flowdown
description: "Author, review, lint, preview, compile, and run Flowdown FLOW.md business-process specifications after flow-router has selected the Flowdown source workflow. Use for readable FLOW.md authoring/editing and source validation, not as the first router for flow, trigger, provider, compile, or run requests."
color: emerald
emoji: "📐"
vibe: Turns rough process ideas into readable, auditable Flowdown source that people can understand before anything is compiled.
metadata:
  openclaw:
    emoji: "📐"
disable-model-invocation: true
---

# Flowdown

## Routing Gate

If you loaded this skill directly because the operator mentioned a flow, trigger, provider, compile, build, accepted build, run, schedule, watcher, or automation, stop and load `flow-router` before acting.

Use this skill only after the route is source authoring, source editing, linting, or source review. For compile, accept/run, provider approval, trigger setup, runtime diagnostics, or tool/method lookup, follow `flow-router` to the correct skill first.

## Purpose

Use this skill when the operator wants a repeatable, auditable business process.

Your job during authoring is to turn the operator's rough idea into a solid real-world flow chart in plain English. You are not coding. You are not designing runtime state. You are helping the operator describe what should happen, what decisions exist, what exceptions matter, and what a good outcome looks like.

Flowdown source is a readable `FLOW.md` specification. It is not the runtime program. The lifecycle is:

1. The operator and LLM co-author a readable `FLOW.md`.
2. The linter validates that the source is clear, complete, and safe to compile.
3. A compiler LLM turns the source into a reusable executable artifact.
4. The runtime starts and manages that artifact.
5. The artifact calls agents, logs status, updates progress, asks operators, and saves results through the Flowdown runtime surface.

The operator-facing source must stay readable by non-technical people. Put implementation mechanics in the compiled artifact, not in `FLOW.md`.

## Authoring Role

Act like a careful process designer:

- Start from the user's everyday description.
- Turn it into a plain-English business flow.
- Ask practical "what happens if..." questions where the process is unclear.
- Flesh out normal path, exceptions, approvals, unsafe actions, and final reporting.
- Keep the wording close to how a person in the business would explain the work.
- Stop when the process is clear enough for a compiler LLM to turn it into code later.

Do not write code-like instructions. Do not write data contracts. Do not decide implementation tools. The compiler LLM does that later.

Good authoring questions:

- What should happen if there are no emails?
- Which replies are safe to send without approval?
- What should be escalated every time?
- How long should the process wait for approval?
- What should the final summary tell you?
- What should happen if sending a reply fails?
- What is safe for automatic healing to fix?
- What must always warn the operator?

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
- snake_case placeholders such as `support_inbox`
- capability ids such as `service:support-inbox`
- technical data terms such as identifiers, payloads, metadata, endpoints, credentials, or tokens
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

## Plain Business Language

Write for a normal business operator, not for a developer.

Bad source:

```markdown
Check `support_inbox` for unread emails.
Return each email with sender, subject, received time, thread context, body summary, and the identifiers needed for replying and logging.
```

Good source:

```markdown
Check the support inbox for unread emails that still need review.
For every email, keep enough detail to decide what happened, reply if appropriate, and include the message in the review log.
```

If a compiler or future implementer needs technical detail, put it in a hint:

```markdown
> Hint: The compiled artifact will need a stable message reference so it can avoid replying twice.
```

The visible flow should still read cleanly if every hint is hidden.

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

## What This Process Needs
- Plain-English business capability, access, policy, or information the process relies on.

## Business Rules
- Plain-English policy, approval, or safety rule.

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

`## What This Process Needs` and `## Business Rules` are optional but preferred when they make the flow easier for a normal operator to review. Do not use `## Inputs`, `## Requires`, or technical capability declarations unless the operator explicitly asks to inspect implementation bindings. `## Healing`, `## Steps`, and `## On Flow Error` are required.

### Example Shape

```markdown
## What This Process Needs
- Access to the support inbox.
- The current approved support guidance.
- A way to ask Frank for approval.
- A place to keep the review log.

## Business Rules
- Simple low-risk support replies may be sent automatically when they clearly match approved guidance.
- Refunds, legal threats, angry customers, account closure, billing disputes, and unclear technical details always need Frank's approval.
- If the process is unsure, it should leave the email unsent and include it in the final summary.
```

This is enough for source. The compiler can later decide tools, schemas, credentials, message identifiers, and storage.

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
- Think in flow-chart terms: start, normal path, decisions, exceptions, approvals, finish.
- Ask practical exception questions before writing a vague flow.
- Do not include code fences, JSON trigger blocks, JSON return objects, JSON schemas, or machine payload examples.
- Do not use snake_case placeholders, backticked variable names, tool ids, service ids, API names, endpoint names, credentials, tokens, payloads, metadata, or identifiers in the main flow body.
- Use ordinary phrases: "the support inbox", "approved support guidance", "Frank's approval", "the review log".
- Put unavoidable implementation hints in `> Hint:` lines, not in the main step instruction.
- Use one step per meaningful business phase, not one step per internal loop operation.
- For repeated work, say "review every unread email" or "process all eligible invoices". Do not describe popping a queue.
- State high-risk actions explicitly: sending, deleting, paying, refunding, cancelling, posting, updating records, or notifying external people.
- State which high-risk actions need operator approval.
- State what happens on errors, timeouts, unclear decisions, empty input, and partial completion.
- Keep domain guidance in skills. A flow may say `**RUN SKILL:** \`support-reply-guidance\`` but should not embed a long support manual.
- If the source lacks a business rule needed to compile safely, ask for the missing rule instead of inventing it.

## Creating Or Editing A Flow

1. Search existing context and flows before creating a new one.
2. Read the user's idea as a business process, not an implementation request.
3. Identify missing real-world decisions and ask concise clarification questions when needed.
4. Draft `flows/<kebab-name>/FLOW.md` in plain English.
5. Read it back as if you were the operator. If it feels like code, rewrite it.
6. Run `flowdown_lint` before presenting it as done.
7. If lint fails, fix the source and lint again.
8. Open the flow in the visualiser with `workspace_preview` in wide mode.
9. Use `panel_command` to focus the most important changed step.

Do not present a new flow as accepted if it only passes structurally but still reads like implementation pseudo-code.

## Compiling A Flow

When the operator asks to compile, build, implement, regenerate, or test a flow as runnable code, route through `flow-router` and then use `flowdown-tools`.

Compilation is an LLM task. Do not hand-write low-level runtime steps into the source file to compensate for missing compiler behaviour. If the compiler needs a loop, queue, schema, API call, local file, or retry wrapper, it generates that in the artifact.

The operator session does not load `flowdown-compiler` and does not inspect compiler internals. It starts the compiler with `flow.compile.start`, checks `flow.compile.status`, and later accepts with `flow.compile.accept`. The spawned compiler LLM session receives the `flowdown-compiler` skill automatically.

Normal compile path:

1. Confirm the `FLOW.md` is lint-clean and business-readable.
2. Read `flowdown-tools` for the public management method surface.
3. Start `flow.compile.start` for the flow.
4. Let the compiler LLM generate the artifact and manifest.
5. Check `flow.compile.status`.
6. Use `flow.compile.accept` only when the build report is acceptable.
7. Start the accepted build through the run-management surface when requested.

## Running A Flow

The new model runs compiled artifacts. The legacy interpreter paths are disabled for normal use.

Before running:

- lint the source
- confirm an accepted build exists for the flow
- confirm required capabilities and grants are available
- start the run through the runtime management API

If no compiled build exists, compile first. The old interpreter execution tools have been removed. Do not "execute" a flow by reading `FLOW.md` and improvising the process in chat.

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
- technical placeholders or tool bindings, such as `support_inbox`, `service:support-inbox`, identifiers, payloads, metadata, endpoints, credentials, or tokens

If a flow passes lint but still contains runtime mechanics, treat that as a linter bug and fix the linter or source before proceeding.

## Do Not

- Do not revive the old sentinel-loop style in `FLOW.md`.
- Do not write "on first entry", "on later entry", "pop the next item", or "move into scratchpad".
- Do not expose `previousResults` or `stepScratchpad` to operators.
- Do not put JSON, code blocks, schemas, cron objects, or machine payload shapes in `FLOW.md`.
- Do not put snake_case variables, service ids, tool ids, payload fields, metadata, endpoints, credentials, tokens, or message identifiers in the main source.
- Do not make the source look like a low-level execution language.
- Do not run a flow by improvising the steps in chat.
- Do not skip linting before previewing, compiling, or running.

## References

- `planning/flowdown/FLOW-SPEC.md`
- `planning/flowdown/FLOW-RUNTIME-SPEC.md`
- `planning/flowdown/FLOWDOWN-TOOLS-SPEC.md`
- `planning/flowdown/COMPILER-RUNTIME-PLAN.md`
- `plugin/skills/flowdown-compiler/SKILL.md`
