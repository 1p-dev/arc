---
name: flowdown
description: "Author, review, lint, and preview Flowdown FLOW.md business-process specifications after flow-router has selected the source workflow. Use for readable FLOW.md authoring/editing and source validation only."
color: emerald
emoji: "📐"
vibe: Turns rough process ideas into readable, auditable Flowdown source that people can understand before implementation.
metadata:
  openclaw:
    emoji: "📐"
disable-model-invocation: true
---

# Flowdown

## Routing Gate

If you loaded this skill directly because the operator mentioned a trigger, provider, build, accepted build, run, schedule, watcher, or automation, stop and load `flow-router` before acting.

Use this skill only after the route is source authoring, source editing, linting, or source review. For build, accept/run, provider approval, trigger setup, diagnostics, or tool/method lookup, follow `flow-router` to the correct skill first.

## Purpose

Use this skill when the operator wants a repeatable, auditable business process.

Your job during authoring is to turn the operator's rough idea into a solid real-world flow chart in plain English. You are not coding. You are not designing runtime state. You are helping the operator describe what should happen, what decisions exist, what exceptions matter, and what a good outcome looks like.

Flowdown source is a readable `FLOW.md` specification. It is not the runtime program.

The operator-facing source must stay readable by non-technical people. Put implementation mechanics outside `FLOW.md`.

## Authoring Role

Act like a careful process designer:

- Start from the user's everyday description.
- Turn it into a plain-English business flow.
- Ask practical "what happens if..." questions where the process is unclear.
- Flesh out normal path, exceptions, approvals, unsafe actions, and final reporting.
- Keep the wording close to how a person in the business would explain the work.
- Stop when the process is clear enough for a later implementation stage.

Do not write code-like instructions. Do not write data contracts. Do not decide implementation tools.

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

A flow does not bind real systems. It may say "the support inbox", "approved
support guidance", "the review log", or "Frank's approval". It must not contain
provider ids, account ids, credentials, endpoint URLs, JSON binding objects, or
machine names such as `support_inbox`. The compiler turns those business
phrases into binding slots in a separate `bindings.json` file.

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
- binding JSON, provider IDs, account IDs, credential names, or endpoint URLs

Those belong outside the operator-facing source.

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

An implementation may use a queue, loop, scratch file, cursor, JSON schema, trigger declaration, or helper functions. The source must not say that.

## Plain Business Language

Write for a normal business operator, not for a developer.

Use everyday names for people, systems, choices, and outcomes. The operator
should be able to read the flow and say "yes, that is the process" without
understanding JSON, APIs, providers, schemas, bindings, payloads, jobs, runs, or
runtime tools.

If you need a technical note for the future compiler, hide it in a short
`Hint:` block. Do not let hints become the main flow text.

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

If a future implementer needs technical detail, put it in a hint:

```markdown
> Hint: The implementation will need a stable message reference so it can avoid replying twice.
```

The visible flow should still read cleanly if every hint is hidden.

Operator-facing words should sound like business work:

- "support inbox", not `supportInbox`
- "Zendesk connection", not `zendeskApiKey`
- "Telegram summary destination", not `operatorSummaryNotification`
- "ask Frank for approval", not `operator_ask`
- "send the daily summary", not "call runtime tool"
- "store the review log", not "write durable app state"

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

This is enough for source. The implementation can later decide tools, schemas, credentials, message identifiers, and storage.

## Keywords

Use keywords only where they remove ambiguity for linting and review:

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
- If the source lacks a business rule needed for safe automation, ask for the missing rule instead of inventing it.

## Creating Or Editing A Flow

1. Search existing context and flows before creating a new one.
2. Read the user's idea as a business process, not an implementation request.
3. Identify missing real-world decisions and ask concise clarification questions when needed.
4. Draft `flows/<kebab-name>/FLOW.md` in plain English.
5. Read it back as if you were the operator. If it feels like code, rewrite it.
6. Run the pre-lint checklist below before calling `flowdown_lint`.
7. Run `flowdown_lint` before presenting it as done.
8. If lint fails, fix the source and lint again.
9. Open the flow in the visualiser with `workspace_preview` in wide mode.
10. Use `panel_command` to focus the most important changed step.

Do not present a new flow as accepted if it only passes structurally but still reads like implementation pseudo-code.

## Pre-Lint Checklist

Before calling `flowdown_lint`, inspect the draft yourself and fix these common mistakes:

- `## Trigger` names exactly one activation mode: manual, scheduled, event-driven, webhook-driven, or poller-driven.
- If a schedule, provider, or trigger might be added later, mention that outside `## Trigger`; do not combine possible future modes with the current trigger.
- Every real decision uses bold uppercase keywords: `**IF**`, `**ELSE IF**`, and `**ELSE**`.
- Every action under `**IF**`, `**ELSE IF**`, or `**ELSE**` is indented by at least two spaces so the branch scope is visually obvious.
- Do not start ordinary prose with `If`. Use `When`, `Where`, or `For any...` unless it is a real Flowdown `**IF**` branch.
- Do not use `RETURN` or `STOP` as ordinary words. Use `**RETURN**` and `**STOP**` only as terminators.
- Keep each step to one meaningful business phase. If a step needs several independent decisions, split it into separate named steps.
- Read the source without hints. If the visible flow is still clear to a non-technical operator, it is ready to lint.

## Non-Source Requests

This skill does not handle operations outside source authoring, linting, review, and preview.

If the operator asks to build, implement, regenerate, test for real, run, start, stop, or activate a flow, stop using this skill and load `flow-router`. For build requests, `flow-router` must load `flowdown-compile`.

`flow-router` will choose the specialised skill:

- `flowdown-compile` for build work
- `flowdown-tools` for accepted-build, run, provider, trigger, or diagnostics operations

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
- Do not skip linting before previewing or handing source to another workflow.

## References

- `easy-flows`
- `flow-router`
- `flowdown-compile`
