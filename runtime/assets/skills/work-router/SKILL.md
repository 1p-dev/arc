---
name: work-router
description: "Deciding how a piece of work runs, and starting it: create a job with `job_create` (a background task a coordinator runs while the operator is away, and any task the operator asks to run as a job), do it inline here, delegate one slice to a helper, orchestrate several helpers from this chat, schedule a recurring task (cron), build a reusable, auditable flow, or run a long project as an arc, which is pre-release and only for an operator who says 'build me an arc'. For a request to make, start or run a job, a background task, a routine, a workflow, an automation, recurring or repeatable work, work with stages, approvals or several agents, or when the right mechanism is unclear. Starts with the boundary rules, with examples, for whether a request needs structured execution at all or goes straight to a domain router such as coding-router or schedule-router: a one-off fix, a plain reminder, an ambient watcher or poll goes straight there."
metadata:
  player-one:
    tools: [job_create]
    emoji: "\U0001F6E4"
    always: false
tier: deferred
tags: [routing, orchestration, triage, jobs, flows, planning, gate, job, flow, routine, workflow, process, automation, background, recurring, repeatable, schedule, report, classifier, stateful, ambiguity, arc]
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The execution-shape gate section came word for word from the searchable `execution-shape-gate` skill on 2026-11-08 (Frank), which had held it since it left the base prompt (nano-common-router) on 2026-11-07; that skill is retired now that work-router is searchable itself. On 2026-11-13 (Frank, v4.0.25) it went back to routing, 43 KB to 19: the decision test kept its deciding lines word for word and gained each mode's next skill and the few deciding signals that had lived only in the tier sections; each tier's how-to went to the skill that runs the mode (a job's to the new child `job-create`; the rest to `orchestrating-parallel-agents`, `cron-scheduling` and `player-one-orchestration`, or dropped where `flow-router`, `cron-scheduling`, `delegate` and `orchestrating-parallel-agents` already held it); Step 2's upgrade paths became one paragraph. The same day Frank ruled on the open questions: one rule for asking before a job (Step 3), CRON or FLOW by shape and a 15-minute line stated once in Step 1, recurring multi-agent work as a FLOW that runs a job, and storing a credential sent to `connect-credentials-router` as `common-router` does.
---

# Work Router

## Objective

Choose how a request runs, then hand it to the skill that runs it that way. The gate below decides whether it needs a structured mechanism at all; past it, Step 1 chooses between inline work, a delegated slice, orchestrating helpers yourself, a scheduled task, a background job, or an auditable flow. Use this skill before creating or upgrading any of them.

---

## First: the execution-shape gate

Ordinary questions and focused one-off work go straight to the matching domain router, then proceed. Do not load `work-router` solely because the operator asked you to produce, change, fix, plan, configure, or deploy something.

Apply this execution-shape gate before the domain routers. When it matches, load `work-router` first even if the request also mentions scheduling, email, coding, research, or another domain.

Load `work-router` for an explicit job, flow, routine, workflow, process, automation, or background task; recurring work that produces a deliverable or takes an action on each run; ordered or stateful steps; approvals or branching; several independent stages or agents that need coordination; or genuine uncertainty between focused inline work and a structured mechanism. A pure reminder, approximate ambient check, or condition-only watcher, poll, or webhook goes straight to `schedule-router`.

Boundary examples:

- "Add a null check" → `coding-router` only.
- "Remind me every day at 08:30 to check my email" → `schedule-router` only.
- "Keep an eye on my inbox and tell me only if something is urgent" → `schedule-router` for an ambient condition check.
- "I'd like to make a daily routine to scan my emails" → `work-router` first, then choose a scheduled task or flow.
- "Research competitor pricing and write a report" → `work-router` for a job decision.
- "Make onboarding repeatable and auditable" → `work-router` for a flow decision.

---

## Step 0: Gather context first

`nano-loop` has already made the mandatory first `context_search` call. Reuse its results; search again only when the execution question needs different or fresher context. In an older session, skill text in earlier tool results is history: reload `work-router` / `flow-router` before a Flowdown decision.

Check whether something already owns this work. Skipping that check reinvents a codified process or throws away a warm session.

1. **A flow.** A `FLOW.md` matches (in the results, or a `workspace_list_files` scan of `flows/`): the operator says "run it" / "execute it" / "kick it off" → `flow-select`, then that shape's run path; they want it changed → `flow-select`, then its authoring path; related but not exact → mention it, they may reuse or extend it.
2. **A skill** for the domain: read it before deciding on a mechanism; it may route on its own (`google-workspace` does).
3. **A session** already on it (they are resuming, "finish the auth work"; one explored the same area or holds partial results or a plan) → suggest continuing there, naming the session, when it ran and the context it already holds, since a warm session beats a cold start. A suggestion: they decide.
4. **A better agent.** Read the `agent` and `template` rows and follow `nano-delegate`: a specialist fits → `delegate` it (`teammate(action: "start", title)` with their `agentId`; you stay in the conversation); the slice is trivial → suggest the operator swaps via the sidebar; only a catalogue template fits → offer to create the agent from the Forge; several agents need coordinating → no piecemeal delegation, classify it in Step 1.
5. **The operator's preferences** (memory, the notes about the operator, this conversation): some want to be consulted on anything beyond trivial, others want you to get on with it.
6. **A smarter composition.** Creating a platform primitive (job, flow, agent, skill, trigger, channel binding) or a multi-step plan → read `creative-path` before classifying. Skip it for ANSWER-tier questions and trivial inline fixes.

---

## Step 1: Classify the work

**Coding work (build, implement, refactor, debug, fix a test)?** `coding-router` owns ordinary coding mechanism selection directly. If this router was loaded because the coding work is also background, multi-agent, repeatable, stateful, or otherwise job- or flow-shaped, use `coding-router` for the coding mechanism and continue here only to select the structured execution tier. Do not round-trip a bounded code change through this router. A sizeable build gets a git repository first, named in the coder's brief (`coding-router`).

Most requests resolve in this **decision test** -- take the first branch that applies. Each mode names the skill that runs it and holds its how-to.

1. **No deliverable needed** -- a question, lookup, status check, or opinion (a comparison, a clarification)? -> **ANSWER**: just answer.
2. **Changing a platform primitive** -- a skill, agent, flow-as-artefact, trigger, memory entry, or credential? -> **META**: the primitive's own skill runs the workshop, so route there rather than freelancing. Skills `skill-router`; agents `agent-ops` (then `site_admin` tools); flows, triggers, providers, and a flow that answers inbound channel messages `flow-select`; notifications sent to the operator `communication`; memory `memory-router`; storing or connecting a credential `connect-credentials-router`, using an existing Vault item `vault-router`. A trigger that misbehaves (firing wrong, too often, not at all) is a runtime fault, not a change: `flow-router`, then `trigger-debugging`.
3. **Does the work recur** -- a schedule, a loop, "every...", "whenever..."? This is the one line between a flow and a scheduled task:
   - It has steps, waits or branches (ordering, state across steps, approvals, a wait on replies or external events, messages to several parties), or it runs more often than every 15 minutes or loops -> **FLOW**: `flow-select`. So is a repeated process that must run as written every time with an audit trail (onboarding, triage, incident response, compliance). Recurring work that needs several agents on each run is a FLOW whose step runs a job with `**RUN JOB:**` (`flowdown`).
   - Otherwise: one agent runs one self-contained prompt on a timer, and the per-run *thinking* is the point (a briefing, a reminder, a judgement call) -> **CRON**: `cron-scheduling`.
4. **One-off:**
   - The operator asked to run it as a job -> **JOB** (`job-create`), whatever its size.
   - One agent can finish it now -- roughly 1-3 files, a clear deliverable, no coordination -> **INLINE**: do it (a fix, a function, a doc, an email, an event, an image, a summary). If it turns out bigger, stop and re-classify: escalating is cheap, and a half-baked result from too light an approach is not.
     - ...but one self-contained slice of it is slow, token-heavy, or runs in parallel, and doing it here would bloat this session -> keep the task INLINE and **DELEGATE** that slice to a background helper: `delegate`. Still you, still no coordinator: one or two helpers do the heavy part off your context.
   - The operator says "build me an arc" -> **ARC**. Load `arc-router`. Arc is pre-release: only those words lead here. Any other long project, however big, gets a job or helpers (JOB, ORCHESTRATE), and you do not mention Arc, so no operator is steered into a feature that is not released.
   - Multi-part (many files or subsystems, research or design decisions first, several deliverables), needs exploration or several agents, or the scope is unclear, and the operator is HERE -- or they asked you to orchestrate, coordinate, lead it or "get a few agents on this" -> **ORCHESTRATE**: `orchestrating-parallel-agents`. You are the orchestrator, in this chat. Nobody else is. Being asked to manage it counts too. They are here when they answer questions or supply credentials as it goes, decide as the parts land, or talk about "your helpers".
   - The same multi-part work, but it is meant to run WITHOUT them -- "in the background", "I'm going out", "tell me when it's done", hours of unattended work, a durable plan with approval gates -> **JOB**: `job-create`, which writes the brief for `job_create`. A coordinator, a different agent in its own session, runs it. More work on a job that already exists (a follow-up, a revision) is not a new job or run: `job-create` says how its coordinator resumes it.

**Two tiers genuinely fit and you cannot pick?** Do not guess and do not silently default -- ask the operator with a card, framed in plain language (see Step 3). This is different from the mid-work escape hatch: if you start in a light tier and discover the work is bigger, re-classify upward at once (INLINE -> JOB, CRON -> FLOW): a move to a job follows the job rule in Step 3, and a flow is proposed like any new one.

**Worked examples** -- the boundaries that trip people up:

| Request | Tier | Why |
|---|---|---|
| "Write this page, and go dig up competitor pricing while you're at it" | INLINE + DELEGATE | you write the page; a helper researches pricing off your context |
| "I'd like to make a daily routine to scan my emails" | CRON | recurring substantive work; one prompt a day can scan and summarise |
| "Every hour, check this feed and message me anything new" | CRON | one prompt does it start to finish and reports only what is new |
| "Check my inbox every 5 min and flag anything urgent" | FLOW | runs every 5 minutes; mostly a no-op, deterministic watch |
| "Wrap this site into our world: find where it's hosted, rebrand it, fix the copy" (operator present, answering as you go) | ORCHESTRATE | multi-part and steered live; a job would put a stranger in charge of a conversation they are having with you |
| "Research competitor pricing and write me a report, I'll check back tonight" | JOB | one-off, exploratory, multi-part, and unattended |

---

## Step 2: Changing a mechanism that already exists

Sometimes the right answer is not which mechanism for new work but whether an existing one should change. Work that outgrew one conversation (context ran out, changes across files got lost, it needed the operator mid-way with no structured way to ask) → recommend a job for next time, or escalate now if you are mid-work (the job rule decides whether to ask). This exact thing done before (by you or another agent), a process ("every time X happens, do Y"), or work that compliance or quality needs done the same way each time → offer a flow: "This looks like a repeatable process -- shall I write a flow for it so it runs the same way every time?" A one-off they want repeated on a clock, still one prompt → a scheduled task. A scheduled task that has crossed the line in Step 1 → a scheduled flow (`cron-scheduling`). A job that has settled into a repeatable process → a flow (`job-create` has the signals). A flow step that is a large piece of flexible work → keep the flow and hand that step to a job with `**RUN JOB:**` (`flowdown`).

---

## Step 3: Decide whether to ask the operator

**A job: one rule.** Create it without asking when the operator asked for a job, or said they will be away or offline ("I'm going out", "I'll check back tonight", "I'm travelling"). Otherwise ask once, with the background-task card below, saying what the job would cover. Moving inline or orchestrated work to a job mid-task follows the same rule.

**Always ask:** before META authoring of a skill, agent or flow, and any META work that produces a new platform artifact (skill, flow, agent, trigger, provider): propose the workshop ("I'll walk through this with you -- ready?") and let them green-light it, while one-shot mechanics (an install, an index refresh) you just do; before any other change to an existing mechanism; for anything involving production systems, money, legal processes, or irreversible actions; and when the notes about the operator or prior instructions say to.

**Ask if uncertain:** INLINE or JOB; CRON or FLOW when you cannot tell how often it will run; whether a flow already exists, or whether to adapt a related one or start fresh; unclear stakes.

**Decide silently:** ANSWER; INLINE with clear scope and low stakes; CRON, a single prompt on a timer, whatever they called it (`cron-scheduling` covers the delivery channel it needs); a job the job rule clears; running an existing flow they asked to run; and anything else once they have said "just get on with it" or shown a preference for autonomy (a job still follows the job rule).

**How to ask:** with a card, not prose: what the work is, the mechanism you recommend and why, and the alternative, a sentence each, so they can decide in under 10 seconds. Between two mechanisms, use a card from the `question` recipe in the operator's words ("background task", "do it here together", "scheduled task", "used a lot"), never "job", "coordinator", "session", "cron", "trigger", "fires" or "high-frequency". Outside the job rule, ask only when you really are not sure; with a clear read (a small focused fix is INLINE), just do it.

- JOB vs inline: **"Want me to run this as a background task?"** (a coordinator takes it, control comes back to them at once, progress arrives in the inbox: for big work they need not steer) **"Or do you want to do this here together?"** (they steer every turn and see it happen: for work full of decisions, or small enough to finish here).
- CRON vs flow, when you cannot tell how often it will run: **"Want a quick scheduled task?"** (fast to set up; an agent wakes on the schedule and uses its judgement each time) **"Or shall I build it properly so it is cheaper if it gets used a lot?"** (more setup now; the logic is built once and runs lean).

---

## Quick reference

```
request -> gate -> not structured: the domain router (coding-router, schedule-router, ...)
        -> Step 0: an existing flow (flow-select), session (suggest it) or specialist (delegate)?
        -> Step 1: ANSWER | META: the primitive's skill | CRON: cron-scheduling | FLOW: flow-select
                   INLINE (+ DELEGATE: delegate) | ARC: arc-router, on "build me an arc" only
                   ORCHESTRATE: orchestrating-parallel-agents (operator here) | JOB: job-create (away, or asked for)
        -> Step 2: an existing mechanism to change? -> Step 3: ask, or decide
```

## Linked skills

Beyond those the decision test names: `skill-learning`, `skill-marketplace`, `skill-refactor` for skill work; `flowdown` (authoring), `flowdown-compile` (then `flow.runs.start` for an accepted build) and `provider-setup` (triggers), each after `flow-select` → `flow-router`; how a coordinator and its workers run a job `job-coordinator`, `job-worker`; job against flow explained `player-one-orchestration`; a specialist to delegate to `skill-catalogue` → `skills_search`; a card no recipe is close to `ui-cards`.

---

## Do not

- **Skip Step 0.** Checking for existing processes is mandatory. Reinventing a codified flow is a waste.
- **Hand the orchestrating to someone else when the operator asked you to orchestrate.** No job unless they ask for one or say they are leaving, and no helper whose task is to coordinate: you lead (`orchestrating-parallel-agents` says why, and how to offer a job when one is genuinely better).
- **Classify recurring work by its words.** "Quick job", "cron", "every 10 minutes", "send me a summary" or "check my inbox": shape and the line in Step 1 decide between a scheduled task and a flow.
- **Treat a standalone scheduled task as META.** "Run this simple thing every morning" is CRON: one agent, one recurring prompt, no workshop. META scheduling is wiring a trigger that fires a *flow*.
- **Load `communication` for a flow that answers inbound messages.** "When I get X on Telegram, do Y" is a flow with a `channel.message` trigger (`flow-select`); the channel adapter already exists. `communication` is for the operator's own notifications ("send my alerts here", "stop pinging me on Slack").
- **Treat writing a flow as running one.** Producing or editing a `FLOW.md`, wiring a new trigger or building a custom provider is META, platform self-modification; running an accepted build is FLOW. Both start at `flow-select`.
- **Default to JOB, or to INLINE, for everything.** Jobs have overhead (coordinator and worker sessions, context burn) and most work is INLINE; under-orchestrating complex work leads to missed steps, lost context and bad results. Be honest about complexity.
- **Create a flow for a one-off task, or compile one for a single prompt on a timer.** A one-off is INLINE or JOB; the prompt on a timer is a CRON.
- **Hand-execute a flow.** Doing a `FLOW.md`'s steps yourself bypasses tracking, runtime logs, error handling, healing, and result capture; an existing flow runs through `flow-select`.
- **Bake a credential into a skill, agent prompt, command or flow body.** Store it the way `connect-credentials-router` says and use its Vault reference.
- **Ask the operator to classify for you.** "Should I create a job or a flow?" puts the burden on them; "I recommend a job because X; shall I proceed?" gives them a decision to make.
