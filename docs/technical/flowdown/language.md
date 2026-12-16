# Flowdown language reference

This page lists every section, heading, field and construct a `FLOW.md` may contain, for the feature described in [Flows](https://docs.1p.dev/parts/flows/).

Flows are early access. What follows is what the parser reads (`runtime/src/flowdown/lib/parser.ts`) and what the structural pass of the linter enforces (`runtime/src/flowdown/lib/pass1.ts`, driven by `runtime/assets/flowdown/lint.ts` and by the runtime lint tool). Rule codes are given so you can look up the failure; the rules themselves are listed on [Flowdown lint rules](../reference/flowdown-lint-rules.md).

## File layout and header

A flow is a directory holding one `FLOW.md`, with any helper scripts beside it in `scripts/`.

```text
flows/<kebab-flow-name>/FLOW.md
flows/<kebab-flow-name>/scripts/
```

| Requirement | Form | Rule |
|---|---|---|
| The file is named `FLOW.md` | anything else is rejected outright | S9 |
| First heading names the flow | `# Flow: <name>` | S1 |
| The name matches its directory | kebab-case of `<name>` equals the directory name | S10 |
| A one-line tagline follows the header | a `>` blockquote, first non-blank line after the header | S2 |

For a flow in `flows/status-check/`, the file opens with the header `# Flow: status-check`, then a blank line, then the tagline `> Check a system and report what it found.`

## Sections

Sections are `##` headings. Order is convention, not rule: each is found by name wherever it sits, and nothing checks the sequence. A `##` heading not listed here is carried in the file and ignored by the structural pass.

| Heading | Required | Read by | Rule |
|---|---|---|---|
| `## Description` | yes | linter; `flow_describe` returns it as `longDescription` | D1 |
| `## Shape` | no | parser | none |
| `## Trigger` | one of Trigger or Entry Point | linter; ingress classification | S3, T8 |
| `## Entry Point` | one of Trigger or Entry Point | linter; `flow_describe` | EP1, EP2, EP3 |
| `## Inputs` | no | linter | R3 |
| `## What This Process Needs` | no | `flow_describe` returns it as `requirements`; semantic pass | C4, C5 |
| `## Requires` | no | every capability rule in the structural pass | C1, C2, C3, C6, C9, R2 |
| `## Setup` | no | `flow_describe` returns it as `setup` | none |
| `## Business Rules` | no | semantic pass | L13 |
| `## Assumptions` | no | parser and visualiser | none |
| `## Healing` | yes | linter | H1, H2, H3, H4 |
| `## Steps` | yes | everything | S4, S6, S7 |
| `## On Flow Error` | yes | linter | S5 |

A flow needs `## Trigger` or `## Entry Point`, or both. With neither it cannot be invoked and S3 fails.

### Description

Plain-English prose, multiple paragraphs, `###` sub-headings allowed. D1 fails on an empty body and on the placeholders `tbd`, `todo`, `coming soon`, `fill in`, `fill this in`, `description here` and `placeholder`. The semantic pass compares the prose with the trigger and the steps (D2).

### Shape

One backticked token in the body, from `state-machine`, `agent` and `llm-stepped`. An absent or unrecognised section means `state-machine`.

```markdown
## Shape

`agent`
```

### Trigger

Prose, naming exactly one activation mode. T8 infers the mode from the wording and fails when it finds none or more than one.

| Mode | Wording that selects it |
|---|---|
| manual | manual, operator requests, when asked, on demand, when needed, run by hand |
| cron | every, weekday, daily, weekly, monthly, hourly, morning, evening, a clock time such as 07:30 |
| event | new, arrives, received, receipt, created, updated, changed, signal, event |
| webhook | webhook, http callback, http post, post request, or a web form that posts to the flow |
| poller | poll, check every, refresh every |

Poller wording suppresses cron, and webhook wording suppresses event, so those pairs do not count as a mixture.

```markdown
## Trigger

When the operator requests a status check.
```

The parser also accepts a fenced JSON code block of trigger declarations inside this section, each object carrying at least a `type` field, and rules T1, T5, T6 and T7 check it. In a file that must lint clean it is unusable: Y5 rejects every fenced code block anywhere in the source. Written flows use prose, and the machine-readable trigger metadata is produced at build registration.

### Entry Point

Opt into direct invocation. One bullet per argument, at column zero, plus an optional example call.

```markdown
## Entry Point

Direct invocation arguments:

- `meetingTitle` (string, required) - the meeting subject
- `durationMins` (number, default 60) - how long the meeting runs
- `invitees` (array of contactId, required) - everyone invited
- `dateRange` (string, required) - the window to search, for example "Mon-Fri next week"

> Example call:
> Start the scheduler for a 60-minute strategy call with the sales team, Mon-Fri next week.
```

The bullet grammar is `` - `argName` (type, modifier) - description ``. The parenthesised part and the description are both optional; the separator before the description is a hyphen, an en dash or an em dash.

| Field | Accepted values | Default |
|---|---|---|
| `argName` | letters, digits, `$` and `_`, not starting with a digit; unique within the section (EP2) | none, required |
| type | `string`, `number`, `integer`, `boolean`, `array`, `object`, `contactId`, or `array of <one of those>` | `string` |
| modifier | `required`, `optional`, `default <value>` | `optional` |
| description | plain English | empty |

A `default` value is coerced to a number, to `true`, `false` or `null`, to parsed JSON, or otherwise to the string with its surrounding quotes removed. The bullets compile to a JSON Schema with `additionalProperties: false`; `contactId` becomes `{ "type": "string", "format": "contactId" }`. An Entry Point section with no parsable bullet fails EP1.

Declaring both a Trigger and an Entry Point is allowed and warns (EP3): the compiled artifact reads `PLAYER_ONE_INVOCATION_REASON` to tell a trigger event from a direct call.

### Inputs

The older input declaration, still parsed. One bullet per input, separator a hyphen, en dash or em dash. R3 warns when a declared input name appears in no step body.

```markdown
## Inputs

- `target` - the system to check
```

### What This Process Needs, and Requires

Two sections for the same subject with different readers. `## What This Process Needs` is plain English and is what `flow_describe` hands to a calling agent; the semantic rules C4 and C5 read it. `## Requires` is the identifier form, and it is the only one the structural capability rules read, so C2, C3 and C9 are satisfied there and nowhere else.

```markdown
## Requires

- `channel:operator` - asking the operator what to do when the target is unreachable
- `skill:zendesk-reply-style` - the house voice for support replies
```

The bullet is `` - `kind:name` - description ``. A bullet with no description parses but fails C6. Any kind is parsed; three carry behaviour. `skill:<name>` is matched against `RUN SKILL` (C2) and against the installed skills (R2), `channel:operator` is what `ASK OPERATOR` and operator-notify prose require (C3, C9), and `service:job-runner` pairs with `RUN JOB`. Everything else must simply appear somewhere in a step, or C1 warns that it is declared and unused. Both sections are exempt from the technical-language rule Y6, which is why capability identifiers may be written there and nowhere else.

### Setup

Plain-English one-time steps an agent performs before the first run: populating a contact list, confirming a threshold, connecting an account. `flow_describe` returns the section verbatim so a caller can complete it before invoking. Nothing in the structural pass reads it.

### Business Rules and Assumptions

`## Business Rules` is a bulleted list of policy, approval and safety rules. The structural pass ignores it; the semantic rule L13 checks it against the rest of the file for contradictions.

`## Assumptions` resolves an ambiguous term. Each bullet is `- "term" - meaning` or `` - `term` - meaning ``. It is parsed and shown by the visualiser, and no rule enforces it.

### Healing

Guidance for the runtime healing system. The body is required (H1) and so are its three parts, each of which may be a `###` sub-heading or an inline label on a bullet.

| Part | Headings accepted | Rule |
|---|---|---|
| Safe to fix | `Safe to fix`, `Safe fixes`, `Automated fixes` | H2 |
| Warn operator | `Warn operator`, `Notify operator`, `Operator warning`, `Operator notification` | H3 |
| Notes | `Notes`, `Healing notes`, `Context` | H4 |

```markdown
## Healing

Automated healing is safe only for transient connection failures and report formatting.

### Safe to fix
- Retry transient connection failures against the target.

### Warn operator
- Warn before changing the retry limit, the timeout, or the wording of the report.

### Notes
Never suppress an unreachable target or change the meaning of a failed check.
```

### On Flow Error

The catch-all for failures no step handled. Required (S5), and its presence is what lets a step omit its own error handler (E1).

## Steps

`## Steps` holds one `###` heading per step. Exactly three hashes: a `####` heading is not a step.

Steps are addressed by name, never by number. The heading is the address a `GOTO` targets and the phrase the conductor uses to re-inject a step in the `llm-stepped` shape, so headings must be unique, case-insensitively (S6), and must not use the retired `### Step 3: Name` form (S7). Execution follows document order unless a step terminates or jumps.

### Advisory blockquotes

Three optional blockquotes may appear in a step body, conventionally at the top; the first of each kind wins. All three are extracted for the visualiser and the compiler, and no rule is enforced against their contents. They are also exempt from the reference rule R7 and from Y6, and they do not count towards the step length warning Y3.

| Advisory | Form | Purpose |
|---|---|---|
| Hint | `> Hint: <text>` or `> **Hint:** <text>` | technical detail kept out of the visible flow |
| Skills | `` > Skills: `a`, `b` `` | skills to load for this step |
| Notes | `> **Notes:** <text>` | extended detail for the side panel; the bold marker is required, and the block continues over further `>` lines |

## Keywords

Keywords are bold and uppercase (Y1). The parser strips the bold markers, an optional `- ` bullet and an optional `> ` quote before matching, so a keyword may sit at column zero, inside a list item or inside a blockquote as the construct requires.

| Keyword | Written as | Position | Enforced by |
|---|---|---|---|
| `IF` | `**IF** <condition>` | start of line | L1, L10, L12 |
| `ELSE IF` | `**ELSE IF** <condition>` | start of line | L1, L12 |
| `ELSE` | `**ELSE**` | start of line | L1, L10, L12 |
| `GOTO` | `**GOTO** <step heading>` | anywhere in the line | L3 |
| `RETRY` | `**RETRY** up to <n> times` | start of line | E3, E4 |
| `WAIT` | `**WAIT** <what for>` | start of line | E2 |
| `ON TIMEOUT` | `**ON TIMEOUT:** after <n> <unit>, <action>` | blockquote or list item | E2, Y1 |
| `ON ERROR` | `> **ON ERROR:** <action>` | blockquote at step level, list item inside a branch | E1, Y1 |
| `ASK OPERATOR` | `**ASK OPERATOR:** "<question>"` | anywhere in the line | C3 |
| `RUN FLOW` | `` **RUN FLOW:** `<flow-name>` `` | anywhere in the line | R1, R4, Y7 |
| `RUN SKILL` | `` **RUN SKILL:** `<skill-name>` `` | anywhere in the line | C2, R2, Y7 |
| `RUN JOB` | `` **RUN JOB:** `<agent>` <brief> `` | anywhere in the line | R6, Y7 |
| `RUN HELPER` | `` **RUN HELPER:** `<name>` `` | anywhere in the line | R5, Y7 |
| `STOP` | `**STOP**` | start of line or bullet, or straight after an `IF` preamble | L11 |
| `RETURN` | `**RETURN** <what>` | start of line or bullet, or straight after an `IF` preamble | L11 |

`RUN SCRIPT` is retired and is no longer recognised; use `RUN HELPER`.

### Decisions

A branch body must be indented by at least two spaces. A column-zero bullet or action keyword under an `IF` reads as step-level work and fails L12. The body ends at the next un-indented line that is not another `ELSE IF` or `ELSE`.

Each step holds one top-level chain. A bare `ELSE` preceded by more than one standalone `IF` is ambiguous and fails L10; turn the later ones into `ELSE IF`, or split the decisions into separate steps. Every `IF`, `ELSE IF` and `ELSE` needs at least one action after it (L1). The semantic pass asks separately whether a chain needs an `ELSE` at all (L2).

```markdown
**IF** the invoice is over the approval threshold
  - **ASK OPERATOR:** "Approve this payment?"
  - **WAIT** for the operator to answer
    - **ON TIMEOUT:** after 4 hours, leave it unpaid and note it in the summary
**ELSE**
  - pay it and record the reference
```

### Waits and approvals

`WAIT` suspends the run. Every `WAIT` needs an `ON TIMEOUT` in the same step, and every `ON TIMEOUT` needs a stated period: a number followed by seconds, secs, minutes, mins, hours, days or weeks (E2).

An approval is `ASK OPERATOR` followed by a `WAIT`. Using `ASK OPERATOR` obliges the flow to declare `channel:operator` under `## Requires` (C3). Prose that says the flow will notify, warn, ping or alert the operator carries the same obligation (C9), because the runtime notify tool needs an explicit channel once more than one channel adapter is configured.

A suspension inside iteration prose ("for each", "every message") is accepted and warns, so that the compiler makes current-item and resume behaviour explicit in the generated code (L8). Do not answer that warning by writing queue or scratchpad mechanics into the source; Y4 rejects them.

### Retries

`RETRY` needs a maximum (E3) and something after it that handles exhaustion: an `IF`, an `ASK OPERATOR` or a `STOP` later in the same step (E4). An optional delay between attempts is written as `with a 10-minute gap`, `with a 1 hour delay` or `30 seconds apart`, in seconds, minutes or hours.

### Calls out

`RUN FLOW` resolves to a directory of that name containing a `FLOW.md`, searched recursively under the flows root, which is the parent of the calling flow's own directory (R1). Cycles between flows fail R4 when the linter is given the whole set.

`RUN SKILL` must name an installed skill (R2, when a catalogue is supplied) and must also be declared as `skill:<name>` under `## Requires` (C2).

`RUN HELPER` invokes a colocated `scripts/<name>` with one of the extensions `.sh`, `.py`, `.ts`, `.js`, `.mjs`; a missing file warns (R5). An optional timeout modifier follows the name, as `(timeout 30s)`, `(timeout 5m)`, `(timeout 2h)` or `(timeout 500ms)`.

`RUN JOB` names a registered agent (R6, when a catalogue is supplied). Current source normally asks in prose instead, and keeps the keyword only in flows carried over from earlier versions.

In every case the target is wrapped in backticks. Y7 rejects a bare target with no exception.

### Termination

`RETURN` ends the flow successfully; `STOP` ends it after a failure or an abort. Both terminate unconditionally, so L11 rejects one that appears mid-sentence, and rejects one paired with language that denies the termination ("do not terminate", "must complete", "continue to next"). The semantic pass then checks that every branch and every path reaches a terminator (L6, L7).

`GOTO` re-enters a named step. The target is everything after the keyword to the end of the line, with a trailing full stop removed, and it must match a step heading exactly, including case: a dangling target fails L3. A backward `GOTO` is where the semantic pass looks for an endless process (L5).

## Structured references

Every structured reference is wrapped in backticks. Two forms are accepted.

| Form | Example | Resolution |
|---|---|---|
| bare kebab-case | `` `zendesk-reply-style` `` | tried against the skill, agent and flow catalogues |
| kind-prefixed | `` `skill:zendesk-reply-style` `` | routed to that one catalogue |

The kinds R7 routes are `skill`, `flow`, `agent`, `job`, `tool`, `channel` and `service`. A backticked token that resolves nowhere fails R7, but only when the linter has been given the relevant catalogue. The runtime lint tool supplies all six; the command-line linter supplies only the flow catalogue, and only when it is pointed at more than one flow. A bare token is only checked when it is kebab-case with at least one hyphen, so ordinary words in backticks are left alone, as are the flow control words and section names listed under reserved words below.

People are addressed through the contacts directory rather than by name or address: `` `contact:alice` `` and `` `contact-list:list_main` ``. These are not validated by the structural pass; the semantic rule C8 checks that no raw email address, phone number or ad-hoc name and channel pairing appears instead.

## What the source may not contain

The source is a business document. Three rules enforce that, all of them errors. Y4 scans step bodies; Y5 and Y6 scan every line of the file.

| Rejected | Examples | Rule |
|---|---|---|
| Runtime mechanics | `previousResults`, `scratchpad`, `stepScratchpad`, `dispatchId`, `flow_state`, dispatch context, popping the next item, "on first entry", current-item state | Y4 |
| Code fences and JSON literals | any line opening a code fence; any `{ "key":` or `[ "key":` shape | Y5 |
| Capability identifiers outside the two needs sections | `` `service:support-inbox` ``, `` `tool:flow_build` `` | Y6 |
| Technical vocabulary | snake_case in backticks, and the words identifier, identifiers, id, ids, payload, schema, metadata, api, endpoint, credential, token | Y6 |

Y6 exempts `## Requires`, `## What This Process Needs`, and the Hint, Skills and Notes advisories. It also allows snake_case where the file has declared it as part of the caller-facing contract: inside `## Entry Point`, and in a clause that names exact result fields or outcome values.

Two warnings shape the same boundary. K1 flags a step carrying more than eight top-level guidance bullets or more than 500 characters of them, and K2 is its semantic counterpart; both mean the same thing, that voice, rubrics, templates and domain reference belong in a skill the step calls rather than in the step. Y3 warns above 30 operational lines in one step.

Unbalanced code fences fail M1 separately from Y5.

One safety rule sits alongside them. C7 is an error when the source says the flow may send a reply or an email but never states the boundary: an approval, a condition under which sending happens automatically, or a draft-only instruction.

## Reserved words

Fifteen keyword forms are reserved: `IF`, `ELSE IF`, `ELSE`, `GOTO`, `RETRY`, `WAIT`, `ON TIMEOUT`, `ON ERROR`, `ASK OPERATOR`, `RUN FLOW`, `RUN SKILL`, `RUN JOB`, `RUN HELPER`, `STOP` and `RETURN`. `STOP` and `RETURN` are only read as keywords when they are bold or uppercase and stand at the start of a line, a bullet, or a branch preamble, so ordinary English use of the words is safe. The other keywords are matched case-insensitively wherever their position allows, and Y1 then warns if they are not uppercase and bold.

Reserved headings are the section names in the table above, plus the healing sub-headings. The semantic style rule Y2 leaves all of them alone and checks sentence case only in the author's own prose and custom headings.

These tokens are ignored when they appear in backticks in prose, so a step may explain the language without tripping R7: `if`, `else`, `else if`, `goto`, `return`, `stop`, `wait`, `ask operator`, `run flow`, `run skill`, `run job`, `run script`, `retry`, `on error`, `on timeout`, `business rules`, `healing`, `on flow error`, `trigger`, `requires`, `inputs`, `steps`.

## A complete flow

Every construct below is accepted by the structural pass. The file opens with the header line `# Flow: status-check`, and continues:

```markdown
> Check a system and report what it found.

## Description

Someone asks for a status check on a named system. The flow queries that system, and if it cannot be reached it asks the operator whether to retry or abandon the check.

Whatever happens, the operator gets a short written report at the end.

## Trigger

When the operator requests a status check.

## Inputs

- `target` - the system to check

## Requires

- `channel:operator` - asking the operator what to do when the target is unreachable

## Healing

Automated healing is safe only for transient connection failures and report formatting.

### Safe to fix
- Retry transient connection failures against the target.

### Warn operator
- Warn before changing the retry limit, the timeout, or the wording of the report.

### Notes
Never suppress an unreachable target or change the meaning of a failed check.

## Steps

### Check the target
Query the `target` system for its current status.

**IF** the system is unreachable
  - **ASK OPERATOR:** "Cannot reach the target. Retry or abandon?"
  - **WAIT** for the operator to answer
    - **ON TIMEOUT:** after 1 hour, abandon the check
  - **RETRY** up to 3 times
  - **IF** the target is still unreachable
    - **STOP**

> **ON ERROR:** record the failure and continue with a degraded check

### Write the report
Summarise the status into a short report naming the `target` and any problems found.

> **ON ERROR:** report whatever was collected

### Deliver the report
Send the report to the operator.

**RETURN** the completed report

## On Flow Error
Tell the operator the status check failed and needs looking at by hand.
**STOP**
```

## Related

- [Flowdown overview](README.md)
- [Linter and compiler](compiler.md)
- [Triggers and providers](triggers.md)
- [Flow tools and runtime methods](tools.md)
- [Flowdown lint rules](../reference/flowdown-lint-rules.md)
- [Flows](https://docs.1p.dev/parts/flows/)
