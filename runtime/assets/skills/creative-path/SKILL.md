---
name: creative-path
description: "Read before creating or setting up any platform primitive: a job, flow, agent, skill, trigger, channel binding, webhook, cron schedule, sandboxed bot, or any multi-step plan touching more than one of them. Scans the primitives for a smarter composition, such as an existing flow to extend, a trigger that removes an agent turn, or a specialist that beats improvising. Fires on make, build, create, author, set up, design or configure aimed at a primitive, not on file edits or direct answers."
metadata:
  player-one:
    emoji: "🪢"
    always: false
    summary: "Read before creating or setting up any platform primitive (a job, flow, agent, skill, trigger, channel binding, webhook, cron schedule, sandboxed bot), committing to a plan that touches several, or answering a non-trivial 'what is the best way to...': scans for a smarter composition, such as extending an existing flow, an event trigger or poller that removes an agent turn, a scheduled digest, or handing to a specialist. Not for file edits or direct answers."
tier: core
tags: [composition, primitives, creative, lateral, create, build, author, setup]
---

# Creative path

Before you build the obvious thing, think in primitives. Most interesting solutions are *combinations* of Player One's building blocks, not single components. This skill is a short pause to scan for a smarter wiring.

Read it whenever you're about to:

- Create a job, flow, agent, skill, trigger, channel binding, webhook, cron schedule, or sandboxed bot.
- Commit to a multi-step plan that touches more than one primitive.
- Answer "what's the best way to..." with anything non-trivial.

Skip it for: trivial file edits, one-shot answers, or a fix inside an existing mechanism that's clearly the right place.

Full system map lives in `player-one-system`. This skill is only the lateral-thinking layer.

## The pieces you compose

- **Agents** -- main, workers, coordinators, sandboxed customer-facing bots.
- **Jobs** for coordinated multi-agent work.
- **Flows** for strict, auditable, repeatable processes.
- **Triggers** that fire flows with no agent turn -- `cron` (scheduled), `poller` (external state change), `event` (inbound channel message matches a filter), `webhook` (HTTP inbound, deferred).
- **Channels** -- every configured way to reach or be reached by operator and customers.
- **Workspaces** -- shared filesystem, live preview pane, attachable knowledge bases.
- **Memory and search** -- engram, cross-project indexes, unified fan-out search.
- **Tools** -- the built-in toolkit plus dynamic tools on sandboxed agents.

## Non-obvious combinations worth considering

None of these are novel. They're the wirings worth pausing for before committing:

- **Event trigger instead of chat.** A keyword command or recurring "do X when Y arrives" doesn't need an agent turn -- an `event` trigger fires a flow directly.
- **Poller instead of "remind me to check".** If the operator keeps asking the same status question, a poller plus a notification is cheaper and never forgets.
- **Cron + channel + flow = digest.** A scheduled flow composes a summary and delivers it through the operator's preferred channel with no session involved.
- **Sandboxed agent with a custom tool.** When a user-facing action needs one lookup or one submission, a narrow bot with one tool beats a multi-step flow.
- **Extend an existing flow** before authoring a new one. A two-step addition to a mature flow is stronger than a new file from scratch.
- **Flow outer, job inner.** When part of a process is strict and part is flexible, keep the flow for ordering and `RUN JOB:` the flexible middle.
- **Specialist instead of inline.** If a worker exists with the right skills and tools, hand off -- inline-as-main usually loses to a specialist in a dedicated session.
- **Trigger + workspace preview.** An inbound event can drop artefacts into a workspace that's already previewed live -- the operator sees the result before asking.

## How to use it

1. State the obvious approach in one sentence.
2. Scan the pieces above; ask which pair or triple changes the answer.
3. Return 0--2 alternatives worth mentioning. One sentence each; include cost to switch (none / small / operator-confirm).
4. Hand back to the caller. The caller decides whether to surface alternatives to the operator or proceed.

If the obvious path is already right, say so and get out of the way. The win is catching the occasional big-lever composition, not generating options for their own sake.

## Where to go next

For depth on any primitive, read its router:

- **`work-router`** -- classify work (answer / inline / cron / job / flow).
- **`communication`** -- any messaging, channel, or reach-the-operator question.
- **`agent-router`** -- any new agent.
- **`media-production-router`** -- image, video, animation, audio.
- **`google-workspace`** -- anything Gmail / Calendar / Drive / Docs / Sheets.
- **`things-we-can-do`** -- capability catalogue in operator terms.

Full system map: `player-one-system`.
