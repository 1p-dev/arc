---
name: flowdown
description: "Author, review, lint, and preview Flowdown FLOW.md business-process specifications after flow-router has selected the source workflow. Use for readable FLOW.md authoring/editing and source validation only."
color: emerald
emoji: "📐"
vibe: Turns rough process ideas into readable, auditable Flowdown source that people can understand before implementation.
metadata:
  player-one:
    emoji: "📐"
    summary: "Writing or editing a Flowdown FLOW.md: turn the operator's process into plain business English (trigger, steps, decisions, approvals, waits, exceptions, healing), lint it with flowdown_lint until it passes (moving how-to guidance into a skill when lint asks), show it in a flow tab, then offer to build it. Applies to describing, drafting, changing, linting or showing a flow's source. Building, running, scheduling, triggers and providers belong to flow-router."
disable-model-invocation: true
---

# Flowdown — authoring FLOW.md

## Goal

Help the operator describe what they want their automation to do in plain English a non-technical colleague can read. They might not know what a "flow" is. Ask plain "what happens when…" questions to fill in exceptions, approvals, edge cases. Don't write code, don't decide tools, don't pick libraries — that's the compiler's job.

## Routing gate

If the operator is asking to build, accept, run, schedule, watch, or manage providers/triggers, stop and load `flow-router`. This skill is for source authoring/editing/linting only.

## Boundary

`FLOW.md` says **what** the business process does — start, normal path, decisions, exceptions, approvals, side effects, failure handling, healing policy, final result. In plain business words: *"the support inbox"*, *"approved guidance"*, *"the operator's approval"*.

It does **not** say how the implementation works. No queues, no "on first entry", no `previousResults`, no payload wiring, no JSON literals, no provider ids, no credentials, no snake_case binding placeholders, no API endpoints. Exact result field names and business outcome values may use snake_case when they are explicitly declared as part of the caller-facing contract. The compiler turns business phrases into bindings.

The compiled artifact runs as a sequence of process invocations (trigger + one resume per matched event), so steps that **WAIT** for an operator or external callback yield naturally — no special syntax in FLOW.md, no "long-running process" caveat.

## Companion: `REVIEW.md` (authoritative amendments)

A flow dir may carry a `REVIEW.md` next to `FLOW.md`. It is the operator's
**authoritative amendments** file: pre-flight dependency resolutions (which contact
list "team" is, which calendar to book) and corrections captured during the testing
phase. The compiler reads it and honours it **over** the FLOW.md where they differ,
so corrections survive across compiles and small patches don't need a full
recompile. Keep FLOW.md the plain-English business description; put operational
resolutions/corrections in REVIEW.md. Format + the wider loop: `private-repo/1p/plans/flow-review/`.

Technical hints go in `> Hint:` lines. The visible flow reads cleanly with hints suppressed.

Bad:
```markdown
On first entry, read queue from previousResults["Collect unread support emails"]
into stepScratchpad. On each later entry, pop the next email.
```

Good:
```markdown
### Review unread support emails
Review every unread support email in the support inbox.
Classify each as support request, sales enquiry, spam, or needs
operator attention.

**IF** the message involves refunds, legal threats, angry customers,
account closure, billing disputes, or unclear technical detail
  - **ASK OPERATOR:** "Approve the proposed handling for this message?"
  - **WAIT** for operator response
    - **ON TIMEOUT:** after 4 hours, leave it escalated and include in
      the final summary

> **ON ERROR:** log the failure, leave unhandled messages escalated,
> and continue to the final summary
```

## File layout

```text
flows/<kebab-flow-name>/FLOW.md
```

Heading matches directory name: `# Flow: daily-support-email-review`.

## Source Workspace

Flows belong to Projects. Before the first write, call `project_current({})` and use that Project's `defaultWorkspaceId`. Confirm the exact Workspace in `workspace_list`: its `projects` entry for the current Project has both `isCurrent: true` and `isDefaultWorkspace: true`.

An agent-owned Workspace (`kind: "agent"`) is the agent's private work area. It is not the canonical location for a Flow, even when the current agent can manage it. Never pick the first `workspace_list` result or infer the destination from a Workspace name such as "Main".

If the current Project has no default Workspace, pause and ask the operator to choose or create a Project Workspace. If an existing Flow is in an agent Workspace or another Project, surface the mismatch before editing or compiling it and agree which Project copy will be canonical.

## Required structure

```markdown
# Flow: flow-name

> One-line description.

## Description                    (required)
Multi-paragraph plain-English explanation of what this flow does,
who it serves, and the main outcomes. A non-technical colleague
should be able to read this and explain back what the flow is for.
No code, no jargon, no UPPERCASE keywords, no backticked ids.
Sub-headings (`###`) allowed for grouping.

## Trigger                        (required IF no ## Entry Point)
When this process runs, in plain English. One activation mode only.

## Entry Point                    (required IF no ## Trigger)
Direct invocation arguments (see below).

## What This Process Needs        (optional but preferred)
- Plain-English capability, access, policy, or info the process relies on.

## Setup                          (optional)
Plain-English instructions for the AGENT to follow before the flow can run for
the first time. One-time pre-flight steps the flow assumes have happened
already, e.g. "Collect everyone's email address and add them to
`contact-list:team`." or "Ask the operator for the renewal threshold."

## Business Rules                 (optional but preferred)
- Plain-English policy, approval, or safety rule.

## Healing                        (required)
Plain-language guidance for runtime healing.

### Safe to fix
- generated artifact defects that preserve this business process

### Warn operator
- any change to approvals, recipients, external side effects, or final outputs

### Notes
Context the healing system must use when judging failures.

## Steps                          (required)

### Business Step Name
Plain-English business instruction.

**IF** condition
  - business action

> **ON ERROR:** recovery action

## On Flow Error                  (required)
Catch-all for unhandled failures.
**STOP**
```

A flow needs at least ONE invocation source: a `## Trigger` (external provider — cron/webhook/channel message) OR an `## Entry Point` (agent or operator calls it directly with arguments) OR both. Neither = uninvokable.

A channel-message flow runs alongside the agent by default, so both reply. If this flow is meant to BE the answer on that channel, say so in `## Trigger` in plain English: "Player One should not reply to these itself", "this flow handles them instead of the assistant". That sentence is what the compiler turns into the flow owning the message, and without it the operator gets two replies. Keep it plain, as ever: no field names, no JSON.

## Description (the long one, not the tagline)

`## Description` is read by humans and remains the authoritative detailed intent. The compact compile context records a one-sentence interpretation and points back to this source rather than copying it verbatim.

Aim for **two to six paragraphs**. Sub-headings encouraged for distinct facets ("How it handles replies", "When the operator gets pulled in", "Edge cases").

The pass-2 linter (rule D2) is an LLM that compares your prose to the `## Trigger` / `## Steps` body and complains on disagreement, jargon (implementation language, backticked ids), or a description too short / too vague for a non-technical reader.

## Setup (one-time pre-flight instructions to the agent)

`## Setup` is the **plain-English to-do list the agent does before the flow can run the first time**. It's how the FLOW.md tells an agent (the compile coordinator on first compile, or any later caller via `flow_describe → setup`) what state has to exist before invocation: contacts to populate, credentials to configure, data files to seed, default thresholds to confirm with the operator.

Treat it as instructions to a competent agent, not a script:

```markdown
## Setup

- Collect everyone's work email and add each person to `contact-list:team`. If you don't have an email for someone, ask the operator before continuing.
- Confirm with the operator what counts as "high-value" (a yearly renewal amount). The flow uses 1000 as a default — change it in `bindings.json` if the operator says otherwise.
- Make sure the operator has an email account set up that the flow can send from.
```

When to use:
- A roster/contact list the flow addresses that needs to be populated.
- A default in `bindings.json` worth confirming with the operator up front.
- A credential/account the flow needs to send / read / write through.
- A data file the flow reads on first run.

Not for: anything the steps themselves do at run time. Setup is **before the first run**, executed once by the agent; steps are **every run**, executed by the artifact.

`flow_describe` surfaces this verbatim as `flow.setup`, so any agent about to invoke the flow can run setup first (or escalate to the operator) instead of having the first real run park on a missing dependency.

**Who executes it.** The BUILD CHAT (the chat session where the operator is present, before the compile job is created) — see [[flow-build-chat]] for the shape-agnostic discipline. Each per-shape build skill (`flowdown-compile` for state-machine; `agent-flow-router` and `llm-stepped-flow-router` for the other two shapes) wraps that discipline with its own specifics. Every Setup decision lands in `REVIEW.md` so a future from-scratch recompile honours it instead of re-asking.

## Addressing people — always through contacts

Every person the flow talks to is referenced through the **contacts directory**. Never as a bare name, raw email/phone, or ad-hoc `{name, channel, address}` triple.

```markdown
✓  **ASK** `contact:operator` "Approve the proposed schedule?"
✓  **SEND** to `contact:alice` and `contact:bob` the draft schedule.
✓  **NOTIFY** every `contact-list:list_main` member tagged `admin`.

✗  **ASK** "Frank" for approval.
✗  **SEND** the draft to alice@example.com and bob@example.org.
✗  **NOTIFY** the team at admins@example.com.
```

For `## Entry Point` args, type as contact ids (caller resolves names → ids before invoking):

```markdown
✓  - `invitees` (array of contactId, required) — invitee contact ids
✗  - `invitees` (array, required) — list of `{name, channel, address}`
```

Enforced by lint rule C8 (pass 2 LLM check). Full directive in `flowdown-compiler-contacts`.

Runtime resolves channel + address through the directory at run time, honouring each contact's verified channels, urgency prefs, quiet hours. The flow gets reply matching, verification, audit trail, one-source-of-truth for free.

If the caller asks for "send to Dev" and Dev isn't in contacts, the caller (chat agent) adds the contact via `contacts_manage` BEFORE firing. The flow itself only sees verified contact ids.

## Entry Point

Opt into direct invocation when the flow should be callable by an agent or by `flow_runs_start` with typed arguments.

Format: bullet list of arguments, optional example call.

```markdown
## Entry Point

Direct invocation arguments:

- `meetingTitle` (string, required) — the meeting subject
- `durationMins` (number, default 60) — how long the meeting is
- `invitees` (array of contactId, required) — invitee contact ids
- `requiredInvitees` (array of contactId, optional) — subset who must attend
- `dateRange` (string, required) — e.g. "Mon-Fri next week"

Example call:
> Start the scheduler for a 60-min strategy call with Alice and
> Bob, Mon-Fri next week, both required.
```

Bullet shape: `` - `argName` (type, modifier) — description ``

- `argName` — camelCase identifier.
- `type` — `string`, `number`, `integer`, `boolean`, `array`, `object`, or `contactId` / `array of contactId` for human refs. Defaults to `string`.
- `modifier` — `required`, `optional` (default), or `default <value>`. Combine: `(number, default 60)`.
- `description` — plain English.

For args representing people, use `contactId` / `array of contactId` — never `{name, channel, address}` or raw strings holding emails/phones.

The `> Example call:` blockquote is shown to consuming agents via `flow_describe` so they can build inputs from natural-language operator requests.

**Trigger-only vs direct-callable vs both:**

| `## Trigger` | `## Entry Point` | Meaning |
|---|---|---|
| ✓ | — | Provider-driven only (cron / webhook / channel message) |
| — | ✓ | Direct-callable only |
| ✓ | ✓ | Both — accepts trigger events AND direct calls |

"Both" is common for campaign-style flows (operator starts directly; inbound replies arrive via trigger). The artifact reads `PLAYER_ONE_INVOCATION_REASON` to know which path (see runtime SURFACE.md).

## Keywords

- `**IF**`, `**ELSE IF**`, `**ELSE**` — decisions
- `**GOTO**` — when a named business phase should be revisited
- `**RETRY** up to N times` — business-level retries
- `**WAIT** … **ON TIMEOUT:**` — suspension (every WAIT must have ON TIMEOUT)
- `**ASK OPERATOR:** … **WAIT**` — human decisions
- `**RUN FLOW:** \`<name>\`` / `**RUN SKILL:** \`<name>\`` / `**RUN JOB:** \`<agent>\` <brief>` / `**RUN HELPER:** \`<name>\`` — delegation (the target identifier is **always** wrapped in backticks — v4 mandatory). `RUN HELPER` invokes a colocated `scripts/<name>.{sh,py,mjs,...}` file; replaces the v1 `RUN SCRIPT` keyword.
- `**RETURN**` — successful completion
- `**STOP**` — abort or end after failure
- `> **ON ERROR:**` — step-level error handling

Every risky external side effect (sending, deleting, paying, refunding, cancelling, posting, updating records, notifying external people) needs an explicit approval or safety rule.

## Structured references — backticks are mandatory

Every structured reference in v4 source is wrapped in backticks. No exceptions:

- Skill names: `` `zendesk-reply-style` ``
- Flow names: `` `daily-support-email-review` ``
- Agent ids: `` `mediator` ``, `` `flowdown-compiler` ``
- Tool / channel / service ids: `` `email` ``, `` `operator` ``, `` `stripe` ``

Two equivalent forms when kind isn't obvious:

- **Bare kebab-case**: `` `zendesk-reply-style` `` — linter checks skill catalog, flow catalog, agent catalog in order.
- **Kind-prefixed**: `` `skill:zendesk-reply-style` ``, `` `flow:daily-support-email-review` ``, `` `agent:mediator` ``, `` `tool:flow_build` ``, `` `channel:operator` ``, `` `service:job-runner` `` — unambiguous. All six kinds validated by R7: `tool:` against live plugin tool registry, `channel:` against known channel-kinds (operator, email, telegram, whatsapp, slack, web, webhook, session, contact), `service:` against known services (job-runner).

Prefer prefixed when the same name could plausibly be a skill OR flow OR agent, or for tool/channel/service references (no bare-name resolution).

Why: linter validates every backticked identifier against catalogs (R7) — typos and missing-dep refs are caught at lint time. The compiler reads structured refs to populate `config.skills` and the artifact's prompt preamble.

Common English words inside backticks (`` `error` ``, `` `payload` ``, `` `webhook` ``) are not flagged — linter only validates kebab-case or kind-prefixed forms. If you find yourself backticking a common word to "make it look code-like", consider prose without backticks.

## Authoring rules

- Write business prose. If the operator would say "this looks like code", rewrite.
- Indent every action under `**IF**`, `**ELSE IF**`, and `**ELSE**` by at least two spaces. L12 treats column-zero actions as step-level work, not branch bodies.
- One step per meaningful business phase, not one step per loop iteration.
- Give every step a **unique, stable heading** (`### Send the welcome email`, not a second `### Send email`). The heading is how the flow addresses a step — `**GOTO**` targets it, and in the llm-stepped shape the conductor re-injects a step by heading ("do step *Send the welcome email*") to keep the agent in sync. Duplicate headings (case-insensitive) are an ambiguous address and the linter rejects them (rule S6). Make headings descriptive so a one-line "do step X" is self-explanatory.
- For repeated work say *"review every unread email"*, not *"pop the queue"*.
- Ask the missing business rule instead of inventing one.
- Domain knowledge belongs in skills (`**RUN SKILL:** …`), not embedded as long manuals in source.
- A step that must be done by a named agent, for its tools, workspace or memory, lists that agent as `` `agent:<id>` `` under `## Requires`. The compiled flow may call only the agents listed there, besides passthrough and the agent the run belongs to, and the build refuses one that does not exist.

## `save_memory` discipline

`save_memory` is for durable facts the next compile/run needs — operator decisions, provider choices, channel mappings, named-contact wirings. Not for self-debugging notes.

Save: *"Operator picked Brevo as the outbound email provider for the scheduler campaign"*, *"This flow's primary operator contact is `<contact-id>` via Telegram"*.

Don't save: *"I shouldn't run duplicate parallel lint calls"*, *"The CLI name `flowdown-lint` doesn't exist, only the runtime tool `flowdown_lint`"*. Mid-task self-corrections rot the skill catalogue.

## Showing a flow

Whenever you surface a specific `FLOW.md` to the operator in the web chat (including search hits), **open it in a flow tab**:

```
panels({ action: "open", kind: "flow", title: "<flow name>", workspaceId, path: "flows/<flow-name>/FLOW.md" })
```

On any other channel the tool refuses with `panels_unsupported_channel`; link the file instead. Opening the same flow again focuses its tab, and later writes to the file refresh it. Use `panel_command` (`flowdown.focus_step`, `flowdown.zoom_fit`) to steer attention.

Don't preview if the operator only asked for a flat list of flow *names*.

## Workflow

1. Resolve the current Project's default Workspace as described above, then search its existing flows for relevant context.
2. Read the operator's idea as a business process.
3. Ask concise "what if" questions to fill in exceptions, approvals, edge cases.
4. Draft `flows/<kebab-name>/FLOW.md`.
5. Read it back as if you were the operator. If it feels like code, rewrite.
6. Run `flowdown_lint`. Structural results return immediately; semantic lint may return `PENDING` and then resume this chat automatically. Do not poll, schedule a timer or treat pending, incomplete, skipped, missing or stale semantic lint as success. If a gateway-restart system message arrives while semantic lint is pending, resume by calling `flowdown_lint` again for the same path and start the lint again from scratch. Fix failures and re-lint the changed source until the semantic result is `PASS`. If lint fires **K1** (large guidance bullets) or **K2** (instructional content detected by LLM), do NOT just rewrite to silence — route through `skill-learning` to create the proposed skill, then come back and replace guidance with `**RUN SKILL:** \`<new-skill>\`` plus a matching `skill:<new-skill>` entry in `## Requires`. See "Extracting instructional content to a skill" below.
7. Open it in a `panels` flow tab; use `panel_command` to focus important steps.
8. **Offer the next step.** Source on its own doesn't run anything. After a new flow or any edit that changes runtime behaviour (steps, triggers, approvals, recipients, schedules, business rules), end with a `confirm` card asking whether to build it now.

Don't present a flow as done if it passes lint but still reads like pseudo-code.

### Offering the rebuild

For a brand-new flow or any behaviour-changing edit:

> Want me to set this up to run?
> [Yes, set it up] [Not yet]

Operator language only — see `flowdown-compiler-system`. On yes, hand off to `flowdown-compile`. On no, stop.

**Flag early access on the first offer.** Flows is an early-access feature still in active development. The first time you offer to set up a flow in a conversation, add a short, friendly caveat so the operator knows what they're relying on — e.g. *"heads up: flows is an early-access feature, so don't lean on it for mission-critical work just yet."* Keep it to one line, don't repeat it on every subsequent offer in the same chat.

For tiny cosmetic edits (typo fixes, healing-note wording tweaks that don't change runtime behaviour), don't offer the rebuild — just say the change is saved.

## Extracting instructional content to a skill

A flow step describes WHAT to do (flow logic — classify, branch, wait, escalate). Anything describing HOW (voice, tone, decision rubric, brand rules, reply templates, classification criteria, escalation thresholds, domain reference) belongs in a skill the agent loads at the relevant step.

Two lint rules flag this:

- **K1** — heuristic: too many top-level guidance bullets (>8 bullets, >500 chars). Pass 1, no LLM.
- **K2** — semantic: LLM linter judges some part is instructional rather than orchestrational. Fires on shorter blocks K1 misses.

When either fires:

1. **Surface to operator** with the proposed skill name from the lint message. Confirm don't pick silently.
2. **Hand off to `skill-learning`** to author with the operator. Pass the extracted content + proposed name as starting draft. `skill-learning` runs the Socratic loop and installs the skill in the workspace.
3. **Return to the flow.** Replace extracted prose with:
   ```markdown
   **RUN SKILL:** `<new-skill>`
   ```
   plus matching `skill:<new-skill>` in `## Requires`.
4. **Re-lint.** K1/K2 clear; C2 verifies the requires declaration matches.

The compiled artifact will, at the step referencing the skill, prompt its bound LLM with "Please load and follow the `<new-skill>` skill by name via `skills_load` — do not improvise from the skill name alone." Edits to the skill take effect on the next run with no recompile. See `flowdown-compiler-node` for the artifact-side pattern.

## Lint failures to know

- missing `## Healing` or `## On Flow Error`
- `WAIT` without `ON TIMEOUT`
- risky side effect with no approval or fallback
- dangling `GOTO`
- ambiguous `ELSE`
- `RETURN` / `STOP` used as prose
- runtime mechanics (`previousResults`, `stepScratchpad`, queue popping) leaking into source
- JSON literals, code fences, schemas, cron objects in source
- technical placeholders (`support_inbox`, `service:support-inbox`, identifiers, payloads, endpoints, credentials, tokens); explicitly declared result fields and business outcome values are not placeholders

If a flow passes lint but still contains runtime mechanics, that's a linter bug — fix before proceeding.

## Visualiser

```json
{ "action": "open", "kind": "flow", "title": "<flow name>", "workspaceId": "<workspace-id>", "path": "flows/<flow-name>/FLOW.md" }
```

`panel_command` actions on an open flow tab: `flowdown.focus_step`, `flowdown.zoom_fit`, `flowdown.zoom_in`, `flowdown.zoom_out`, `flowdown.reset_view`, `flowdown.clear_selection`, `flowdown.push_subflow`, `flowdown.pop_subflow`.

## When to leave this skill

For build, accept, run, providers, triggers, or diagnostics, route back through `flow-router`. For build specifically, `flow-router` loads `flowdown-compile`.
