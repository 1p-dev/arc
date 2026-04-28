---
name: easy-flows
description: "Flowdown: the platform's readable process language. How to author flows, compile them into artifacts, run accepted builds, and surface live flow runs."
metadata:
  openclaw:
    emoji: "🪜"
disable-model-invocation: true
---

# Flowdown

Flowdown is how Easy does repeatable, auditable, or event-driven work. A flow is a readable markdown source file that describes a business process. A compiler LLM turns that source into an executable artifact; the runtime starts and manages the artifact; the UI shows the run live.

For step-by-step authoring (keywords, rules, how to write a correct flow), read the **`flowdown`** skill. This skill gives you the whole-system picture so you can recommend the right shape when a user asks for one.

## Why it exists

- **Repeatable.** You write a process once; it runs the same way every time.
- **Auditable.** Every step, every decision, every retry is logged. You can go back and read what happened.
- **Sharable.** A flow is a markdown file — another agent, another operator, another copy of the platform can load and run it.
- **Scheduled.** Flows can fire on cron, on an external change, or on demand.
- **Suspendable.** A flow can pause for an operator answer, for a timer, or for a child flow — and resume hours or days later exactly where it left off.

## The language at a glance

Flow files live at `flows/<name>/FLOW.md` inside a workspace. Markdown formatting is load-bearing:

- Keywords are bold uppercase: `**IF**`, `**STOP**`, `**RUN FLOW:**`.
- Error handlers sit in blockquotes: `> **ON ERROR:** ...`.
- Branch content is list items.
- Steps are named with `### Step Name` headers; they are identified by name, not number.

Thirteen primitives cover every control-flow construct:

`IF`, `ELSE`, `ELSE IF`, `GOTO`, `RETRY`, `STOP`, `RETURN`, `WAIT`, `RUN FLOW:`, `RUN SKILL:`, `RUN JOB:`, `ASK OPERATOR:`, `ON ERROR:`, `ON TIMEOUT:`.

Flow-level sections describe business needs, rules, healing policy, and triggers:

- `## What This Process Needs` — plain-English access, policy, information, or approval channels the process relies on.
- `## Business Rules` — policy, approvals, safety rules, and constraints.
- `## Healing` — what the runtime healing system may fix and when it must warn the operator.
- `## Trigger` — plain-English trigger intent. Machine trigger declarations belong in runtime metadata, not operator-facing source.

Step-level blockquotes add advisory guidance:

- `> Hint:` — one-line tribal knowledge.
- `> **Notes:**` — paragraph-length per-step detail (side-panel only, never clutters the compact card view).
- `> Skills:` — advisory context skills to load.

## How to run a flow

Flowdown v2 runs compiled artifacts. The old `flow_step` and `flowdown_run` interpreter paths are disabled for normal use.

Use this lifecycle:

1. Lint the `FLOW.md`.
2. Compile with `flow.compile.start`.
3. Check `flow.compile.status`.
4. Accept the build with `flow.compile.accept`.
5. Start the accepted artifact with `flow.runs.start`.

If no accepted build exists, compile first. Do not run by reading `FLOW.md` and improvising steps in chat.

## Runs management UI

Every run lives in `/manage/flows`:

- **List** with filters (Active / Completed / Failed / All), text search, and server-side pagination (20 per page).
- **Sidebar badge** shows live active-run count.
- **Cancel** any active run inline.
- **Click through** to the detail page.

Detail at `/manage/flows/:runId`:

- **Live visualiser** of the flow on the left. The currently-active step flashes.
- **Right rail** with run metadata, step states, inputs, the current step's scratchpad, and a reverse-chronological event log.
- **Clickable events and step rows** pan the visualiser to the affected card — the user can watch the run move through the graph.
- **Live updates** as the run progresses; no refresh needed.

## Visualiser (right-panel mode)

Separate from the runs page, agents can pop the flow visualiser into the right panel beside chat. The visualiser:

- Renders flows as a graph of cards connected by lines
- Animates changes when the flow file is edited live
- Lets the agent steer the view with a `panel_command` tool (focus a step, zoom, push / pop a sub-flow, close)
- Uses a rough-pencil style that keeps cards readable without feeling sterile
- Collapses single-branch IFs and inlines error / timeout handlers to cut visual noise
- Hides incoming lines on hub cards with 4+ incomers (click to toggle them back on)

The right-panel visualiser is a good choice when the operator wants to look at the flow structure without leaving the chat.

## Triggers (automation)

A flow can be wired to automatic firing through runtime trigger metadata. Two primitives ship:

- **`cron`** — fires on a cron expression matching wall-clock time. Supports ranges, lists, steps, weekday and month aliases. No quartz extensions.
- **`poller`** — fires when the output of a periodic probe changes. The stock probe does HTTP (GET / POST with headers); intervals clamp to a sensible floor. First tick seeds the baseline without firing so restarts don't flood.

Trigger states: `draft` (author stages it before going live), `active` (fires), `disabled` (paused). A platform-wide kill switch disables every trigger at once — flows themselves are untouched and can be re-enabled one by one when the incident is resolved.

A third primitive, **webhook**, is planned but not shipped yet.

## Operator-in-the-loop

Two primitives keep the operator in the loop from inside a flow:

- **`**ASK OPERATOR:**`** — pauses the run until the operator answers. The prompt can arrive through any configured channel (Telegram, Slack, WhatsApp, email, Discord, Signal, iMessage, LINE, in-app) and the reply resumes the run automatically.
- **`user_prompt`** (tool called from a step) — collects structured input via a UI form (text / select / multi-select / file / secret). Secrets go into the vault, masked in the UI, resolved at call time, auto-expire.

## Authoring principles (encoded in the flowdown skill)

Two principles the authoring guide teaches, driven by real failures:

1. **Steps say what, not how.** Step prose describes outcomes ("check all inboxes for unread emails"). Implementation detail belongs in `> Hint:` or `> **Notes:**`. Inline shell commands make flows brittle.
2. **Steps are phase boundaries, not loop bodies.** Each transition costs a full LLM dispatch. A backward GOTO across 5 steps costs 5× per item; batch iteration inside one step costs one dispatch.

## Routing

- The main agent's decision tree routes "run FLOW.md" style asks to the Flowdown v2 compile/accept/run lifecycle.
- `context_search` surfaces relevant flows alongside skills, memory, and FTS hits — agent-local flows get a boost over shared ones.
- `work-router` (force-loaded on main and coordinator) routes work to the right tier: chat answer / inline work / job / Flowdown v2.

## Creative compositions

- **Cron-triggered morning briefing.** A flow runs every weekday, pulls data from a few sources, composes a summary, and delivers it via the operator's preferred channel.
- **Poll → act → notify.** A poller watches an external endpoint; when its state hash changes, a flow kicks off to deal with the change, finishes, and announces the outcome.
- **Operator-gated deploy.** A flow runs a safe preflight, then `ASK OPERATOR:` for approval before doing anything destructive.
- **Flow-calls-job.** A lightweight flow detects a condition and calls `**RUN JOB:**` to hand off the heavy coordinated work to a job; the flow resumes when the job completes.
- **Sub-flow library.** Keep common subroutines as named flows; other flows call them with `**RUN FLOW:**`. Reuse instead of copy-paste.
- **Form-driven process.** A flow opens a `user_prompt` in its first step to gather inputs, then proceeds. Good for processes where you want structured input up front rather than mid-run.
- **Live editing.** With the visualiser open in the right panel, an agent can edit a flow file and the graph redraws. Useful for "watch me change this, is this what you want?" collaboration.

## What's not built yet

- Recovery after a platform restart for in-flight engine runs — current behaviour is to reap orphaned runs rather than resume them.
- Webhook trigger primitive — blocked on inbound unauthenticated route support.
- Flow listing / creation UI — today flows are created as files; a UI surface is planned.
- Triggers UI page — list / enable / disable / test-fire / kill-switch. Currently managed via tools and files.
- Rate limits and spam circuit-breaker for hot-firing triggers — designed but not enforced.

## Related skills

- `flowdown` — authoring, linting, compiling, and running Flowdown v2 flows
- `flowdown-compiler` — compile readable FLOW.md source into executable artifacts
- `trigger-setup` — operator-facing trigger wiring
- `provider-builder` — author a custom trigger provider when stock primitives don't fit
- `trigger-debugging` — diagnose "trigger isn't firing as expected"
- `easy-orchestration` — how flows compose with jobs
- `work-router` — routing between chat / flow / job tiers
