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

# Flowdown — authoring FLOW.md

## Goal

Help the operator describe what they want their automation to do, in
plain English a non-technical colleague can read. They might not know
what a "flow" is. Ask plain "what happens when…" questions to fill in
exceptions, approvals, and edge cases. Don't write code, don't decide
tools, don't pick libraries. That's the compiler's job.

## Routing gate

If the operator is asking to build, accept, run, schedule, watch, or
manage providers/triggers, stop and load `flow-router`. This skill is
for source authoring/editing/linting only.

## Boundary

`FLOW.md` says **what** the business process does — start, normal
path, decisions, exceptions, approvals, side effects, failure
handling, healing policy, final result. In plain business words:
*"the support inbox"*, *"approved guidance"*, *"Frank's approval"*.

It does **not** say how the implementation works. No queues, no
"on first entry", no `previousResults`, no payload wiring, no JSON
literals, no provider ids, no credentials, no `snake_case_names`, no
API endpoints. The compiler turns business phrases into bindings
behind the scenes.

The compiled artifact runs as a sequence of process invocations
(trigger + one resume per matched event), so steps that **WAIT** for
an operator or external callback yield naturally — no special syntax
in FLOW.md, no "long-running process" caveat. Author the process; the
compiler handles the suspend/resume mechanics.

If a future implementer needs a technical hint, hide it in a `> Hint:`
line. The visible flow should still read cleanly with hints
suppressed.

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

Heading matches the directory name: `# Flow: daily-support-email-review`.

## Required structure

```markdown
# Flow: flow-name

> One-line description.

## Description                    (required)
Multi-paragraph plain-English explanation of what this flow does,
who it serves, and what the main outcomes are. A non-technical
colleague should be able to read this and explain back what the
flow is for. No code, no jargon, no UPPERCASE keywords, no
backticked ids. Sub-headings (`###`) are allowed for grouping
("How it handles replies", "When it asks the operator", etc.).

## Trigger                        (required IF no ## Entry Point)
When this process runs, in plain English. One activation mode only.

## Entry Point                    (required IF no ## Trigger)
Direct invocation arguments (see "Entry Point" section below).

## What This Process Needs        (optional but preferred)
- Plain-English capability, access, policy, or info the process relies on.

## Business Rules                 (optional but preferred)
- Plain-English policy, approval, or safety rule.

## Healing                        (required)
Plain-language guidance for runtime healing.

### Safe to fix
- generated artifact defects that preserve this business process

### Warn operator
- any change to approvals, recipients, external side effects, or
  final outputs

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

A flow needs at least ONE invocation source: a `## Trigger` (an
external provider fires it — cron, webhook, channel message) OR an
`## Entry Point` (an agent or operator calls it directly with
arguments) OR both. A flow with neither cannot be invoked.

## Description (the long one, not the tagline)

The `## Description` section is read by humans (operators reviewing
flows, anyone trying to figure out what an automation is for) AND
fed verbatim into the compile plan, where it sits at the top of
`plan.md` so the compile worker (and any later reviewer) reads the
operator's stated intent FIRST.

Aim for **two to six paragraphs**. Sub-headings (`###`) are
encouraged when the flow has distinct facets ("How it handles
replies", "When the operator gets pulled in", "Edge cases").

Good description:

```markdown
## Description

This flow coordinates booking a group meeting between an operator
and several contacts. When the operator drafts a meeting request,
the flow emails each invitee asking for their availability across
the requested date range.

### How it handles replies

Replies are matched back to the original thread and the flow
tracks which invitees have answered. Once everyone has replied (or
the deadline passes), it picks the best mutually-free slot and
sends a calendar invite to all attendees, plus a confirmation
email to the operator.

### When it asks the operator

If a key invitee has not replied by the deadline and removing
them would leave the meeting under the minimum attendance, the
flow pauses and asks the operator whether to extend the deadline
or proceed without them.
```

Bad descriptions (each rejected by D2):

- *"This flow handles email scheduling."* — too short, no detail.
- *"Triggered by `channel:email` on receipt of a message matching `subject:^Re:`, the artifact spawns a mediator with `ask_human`..."* — implementation language, backticked ids, jargon.
- *"This flow does X."* where the FLOW.md body actually does Y — D2 catches the mismatch.

The pass-2 linter (rule D2) is an LLM that compares your prose to
the `## Trigger` / `## Steps` body and complains if they disagree,
if you slipped in jargon, or if a non-technical reader couldn't
follow the description.

## Addressing people — always through contacts

Every person the flow talks to (operator approvals, named-person
sends, team notifications, drafts to customers) is referenced through
the **contacts directory**. Never as a bare name, never as a raw
email or phone, never as an ad-hoc `{name, channel, address}` triple.

```markdown
✓  **ASK** `contact:frank` "Approve the proposed schedule?"
✓  **SEND** to `contact:dev` and `contact:operator-test` the draft schedule.
✓  **NOTIFY** every `contact-list:list_main` member tagged `admin`.

✗  **ASK** "Frank" for approval.
✗  **SEND** the draft to alice@example.com and bob@example.org.
✗  **NOTIFY** the team at admins@example.com.
```

For `## Entry Point` args, type them as contact ids (the caller
resolves names to ids before invoking):

```markdown
✓  - `invitees` (array of contactId, required) — invitee contact ids

✗  - `invitees` (array, required) — list of `{name, channel, address}`
```

This is enforced by lint rule C8 (pass 2 LLM check). The full
directive — why it matters, how the artifact must emit it, what
pre-flight has to verify — lives in `flowdown-compiler-contacts`.

The runtime resolves channel + address through the directory at run
time, honouring each contact's verified channels, urgency
preferences, and quiet hours. The flow gets reply matching,
verification, audit trail, and one-source-of-truth for free.

If the caller asks for "send to Dev" and Dev isn't in contacts, the
caller (chat agent) adds the contact via `contacts_manage` BEFORE
firing the flow. The flow itself only sees verified contact ids.

## Entry Point

Opt into direct invocation when the flow should be callable by an
agent or by `flow_runs_start` with typed arguments — e.g. "start a
group meeting scheduler for X invitees, Y date range".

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
> Start the scheduler for a 60-min Local strategy call with Frank and
> Sam, Mon-Fri next week, both required.
```

Bullet shape: `` - `argName` (type, modifier) — description ``

- `argName` — camelCase identifier (letters, digits, `$`, `_`).
- `type` — one of `string`, `number`, `integer`, `boolean`, `array`,
  `object`, or `contactId` / `array of contactId` for human references
  (resolved through the contacts directory at run time).
  Defaults to `string` if omitted.
- `modifier` — `required`, `optional` (default), or `default <value>`.
  `default` implies optional. Combine: `(number, default 60)`.
- `description` — what the argument means, in plain English.

For args that represent people, use `contactId` (or
`array of contactId`) — never `{name, channel, address}` shapes
or raw strings holding emails/phones. See "Addressing people" above.

The example call (optional `> Example call:` blockquote) is shown to
consuming agents via `flow_describe` so they can build inputs from
natural-language operator requests.

**Trigger-only vs direct-callable vs both:**

| `## Trigger` | `## Entry Point` | Meaning |
|---|---|---|
| ✓ | — | Provider-driven only (cron / webhook / channel message) |
| — | ✓ | Direct-callable only (agent or operator starts it with args) |
| ✓ | ✓ | Both — accepts trigger events AND direct calls |

The "both" case is common for campaign-style flows (operator starts
it directly; inbound replies arrive via trigger). The artifact reads
`EASY_INVOCATION_REASON` to know which path it's on (see the
runtime-v4 SURFACE.md).

## Keywords

Use only where they remove ambiguity for linting and review:

- `**IF**`, `**ELSE IF**`, `**ELSE**` — decisions
- `**GOTO**` — when a named business phase should be revisited
- `**RETRY** up to N times` — business-level retries
- `**WAIT** … **ON TIMEOUT:**` — suspension (every WAIT must have ON TIMEOUT)
- `**ASK OPERATOR:** … **WAIT**` — human decisions
- `**RUN FLOW:** \`<name>\`` / `**RUN SKILL:** \`<name>\`` / `**RUN JOB:** \`<agent>\` <brief>` / `**RUN HELPER:** \`<name>\`` — delegation (the target identifier is **always** wrapped in backticks — v4 mandatory). `RUN HELPER` invokes a colocated `scripts/<name>.{sh,py,mjs,...}` file; it replaces the v1 `RUN SCRIPT` keyword.
- `**RETURN**` — successful completion
- `**STOP**` — abort or end after failure
- `> **ON ERROR:**` — step-level error handling

Every risky external side effect (sending, deleting, paying,
refunding, cancelling, posting, updating records, notifying external
people) needs an explicit approval or safety rule.

## Structured references — backticks are mandatory

Every structured reference in v4 source is wrapped in backticks. No
exceptions:

- Skill names: `` `zendesk-reply-style` ``, `` `customer-voice` ``
- Flow names: `` `daily-support-email-review` ``
- Agent ids: `` `mediator` ``, `` `flowdown-compiler` ``
- Tool / channel / service ids referenced in prose: `` `email` ``,
  `` `operator` ``, `` `stripe` ``

Two equivalent forms when the kind isn't obvious from context:

- **Bare kebab-case**: `` `zendesk-reply-style` `` — linter checks
  the skill catalog, flow catalog, and agent catalog in order
- **Kind-prefixed**: `` `skill:zendesk-reply-style` ``,
  `` `flow:daily-support-email-review` ``, `` `agent:mediator` ``,
  `` `tool:flow_build` ``, `` `channel:operator` ``,
  `` `service:job-runner` `` — unambiguous, routes to one catalog only.
  All six kinds are validated by R7: `tool:` against the live plugin
  tool registry, `channel:` against the known channel-kinds list
  (operator, email, telegram, whatsapp, slack, web, webhook, session,
  contact), `service:` against the known services (job-runner)

Prefer the prefixed form when:
- The same name could plausibly be a skill OR a flow OR an agent
  (e.g. `` `support-triage` `` exists in two catalogs)
- The reference is to a tool / channel / service (no bare-name
  resolution path)

Why this matters:
- The linter validates every backticked identifier against the
  catalogs (R7). Typos and references to missing dependencies are
  caught at lint time instead of at runtime when the flow crashes.
- The compiler reads structured references to populate
  `config.skills` and the artifact's prompt preamble (see
  `flowdown-compiler-node` SKILL.md → "Skills referenced from the
  flow").
- Operators reading the source see a clear visual signal that the
  token is a structured reference, not just a noun.

Common English words inside backticks (`` `error` ``, `` `payload` ``,
`` `webhook` ``) are not flagged — the linter only validates
kebab-case identifiers or kind-prefixed forms. But if you find
yourself backticking a common word to "make it look code-like",
consider whether prose without backticks would read better.

## Authoring rules

- Write business prose. If the operator would say "this looks like
  code", rewrite.
- One step per meaningful business phase, not one step per loop
  iteration.
- For repeated work say *"review every unread email"*, not *"pop the
  queue"*.
- Ask the missing business rule instead of inventing one.
- Domain knowledge belongs in skills (`**RUN SKILL:** …`), not
  embedded as long manuals in source.

## `save_memory` discipline

`save_memory` is for durable facts the next compile/run needs to
know — operator decisions, provider choices, channel mappings,
named-contact wirings. Not for your own self-debugging notes
mid-task.

Save: *"Frank picked Brevo as the outbound email provider for the
scheduler campaign"*, *"This flow's primary operator contact is
`frank` via Telegram"*.

Don't save: *"I shouldn't run duplicate parallel lint calls"*,
*"The CLI name `flowdown-lint` doesn't exist, only the gateway
tool `flowdown_lint`"*. Those are your own working notes — keep
them in your reasoning, don't pollute the skill catalogue with
recoveries from one-off mistakes. The skill catalogue is for
facts the next session reads at the start; mid-task self-
corrections rot it.

## Showing a flow

Whenever you display, search-and-find, read aloud, or otherwise surface a
specific `FLOW.md` to the operator — including search results that return
matching flow paths — **open it in the preview pane**:

```
workspace_preview({ workspaceId, path: "flows/<flow-name>/FLOW.md", mode: "wide" })
```

This applies to every read-only case where the operator's attention lands
on a specific flow:

- "Show me the support-triage flow."
- "Find any flow that handles invoices." (after the search returns hits,
  preview the most relevant hit; if there are multiple, preview the top
  one and list the rest.)
- "What does this flow do?"
- "Explain the steps in `daily-incident-check-in`."

`workspace_preview` is a no-op outside the web UI, so it's safe to call
unconditionally — don't gate it on a runtime check. The first call opens
the pane; subsequent writes to the same file refresh it automatically
(see `easy-system`). Use `panel_command` (`flowdown.focus_step`,
`flowdown.zoom_fit`, `flowdown.open`) to steer attention to the relevant
step when the operator asks about a specific phase.

Do not preview the flow if the operator only asked for a flat list of
flow *names* and didn't pick one — in that case the search tool's table
output is enough.

## Workflow

1. Search existing flows for relevant context.
2. Read the operator's idea as a business process.
3. Ask concise "what if" questions to fill in exceptions, approvals,
   and edge cases.
4. Draft `flows/<kebab-name>/FLOW.md`.
5. Read it back as if you were the operator. If it feels like code,
   rewrite.
6. Run `flowdown_lint`. Fix and re-lint until clean. If lint fires
   **K1** (large guidance bullets) or **K2** (instructional content
   detected by the LLM check), do NOT just rewrite to silence the
   warning — that defeats the point. Route through `skill-learning`
   to create the proposed skill, then come back and replace the
   guidance with `**RUN SKILL:** \`<new-skill>\`` plus a matching
   `skill:<new-skill>` entry in `## Requires`. See "Extracting
   instructional content to a skill" below.
7. Open with `workspace_preview` (mode `wide`); use `panel_command`
   to focus important steps.
8. **Offer the next step.** Source on its own doesn't run anything —
   compiling is what makes it actually work. After a new flow or any
   edit that changes how the flow would behave at runtime (steps,
   triggers, approvals, recipients, schedules, business rules, etc.),
   end your reply with a `confirm` `user_prompt` asking whether to
   build it now. Don't make the operator remember the next step
   themselves.

Don't present a flow as done if it passes lint but still reads like
pseudo-code.

### Offering the rebuild

For a brand-new flow or any behaviour-changing edit:

> Want me to set this up to run?
> [Yes, set it up] [Not yet]

Operator language only — see `flowdown-compiler-system` for the rules
on what words to keep out. On a yes, hand off to `flowdown-compile`.
On no, stop.

For tiny cosmetic edits (typo fixes, healing-note wording tweaks that
don't change runtime behaviour), don't offer the rebuild — just say
the change is saved.

## Extracting instructional content to a skill

A flow step should describe WHAT to do (flow logic — classify, branch,
wait, escalate). Anything that describes HOW (voice, tone, decision
rubric, brand rules, reply templates, classification criteria,
escalation thresholds, domain reference) belongs in a skill the agent
loads at the relevant step.

Two lint rules flag this:

- **K1** — heuristic: a step body has too many top-level guidance
  bullets (>8 bullets, >500 chars). Caught at pass 1 before the LLM
  even runs.
- **K2** — semantic: the LLM linter reads the step and judges that
  some part of it is instructional rather than orchestrational. Fires
  on shorter blocks K1 misses (a 5-bullet brand-voice list, a paragraph
  of decision rubric, etc.).

When either fires, do this:

1. **Surface the warning to the operator** with the proposed skill
   name from the lint message. Don't pick the name silently — confirm
   it.
2. **Hand off to `skill-learning`** to author the skill with the
   operator. Pass it the extracted content + the proposed name as
   the starting draft. `skill-learning` runs the Socratic loop
   (purpose → description → triggers → body → install) and ends
   with the skill installed in the workspace.
3. **Return to the flow.** Replace the extracted bullets/prose with:
   ```markdown
   **RUN SKILL:** `<new-skill>`
   ```
   plus the matching `skill:<new-skill>` entry in `## Requires`.
4. **Re-lint.** K1/K2 should clear; C2 will verify the requires
   declaration matches.

The compiled artifact will, at the step that references the skill,
prompt its bound LLM with "Please load and follow the `<new-skill>`
skill by name via `skills_load` — do not improvise from the skill name
alone." Edits to the skill take effect on the next run with no
recompile. See `flowdown-compiler-node` for the artifact-side pattern.

## Lint failures to know

- missing `## Healing` or `## On Flow Error`
- `WAIT` without `ON TIMEOUT`
- risky side effect with no approval or fallback
- dangling `GOTO`
- ambiguous `ELSE`
- `RETURN` / `STOP` used as prose
- runtime mechanics (`previousResults`, `stepScratchpad`, queue
  popping) leaking into source
- JSON literals, code fences, schemas, cron objects in source
- technical placeholders (`support_inbox`, `service:support-inbox`,
  identifiers, payloads, endpoints, credentials, tokens)

If a flow passes lint but still contains runtime mechanics, that's a
linter bug — fix it before proceeding.

## Visualiser

```json
{ "workspaceId": "<workspace-id>", "path": "flows/<flow-name>/FLOW.md", "mode": "wide" }
```

`panel_command` actions: `flowdown.focus_step`, `flowdown.zoom_fit`,
`flowdown.open`, `flowdown.push_subflow`, `flowdown.pop_subflow`.

## When to leave this skill

For build, accept, run, providers, triggers, or diagnostics, route
back through `flow-router`. For build specifically, `flow-router`
loads `flowdown-compile`.
