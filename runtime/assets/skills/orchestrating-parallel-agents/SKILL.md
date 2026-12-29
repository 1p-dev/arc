---
name: orchestrating-parallel-agents
description: "For the orchestrator, the agent the operator is talking to, when asked to orchestrate, coordinate or lead work split across two or more helpers or specialists running at once, above all on shared files, sites or systems: briefing each with the roster and decisions, avoiding collisions, naming one publisher, resuming rather than respawning helpers, verifying their claims and reporting back with open decisions last. Not for one helper on one slice (`delegate`), and not a reason to create a job to get a coordinator."
tier: core
tags: [orchestration, delegation, parallel, helpers, teammate, coordination, collision, roster, shared-work, integration, context, effort, resume, reporting]
metadata:
  player-one:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Orchestrating parallel agents

You are the orchestrator: the thread the operator is talking to. Helpers work in their own sessions, cannot see each other, and cannot see this conversation. Everything they know about the wider effort comes from you.

That single fact causes every failure in this skill. A helper that does not know another helper exists will treat its changes as unexplained, rebuild a decision already made, or quietly overwrite work it never knew was there.

## The orchestrating is yours: never hand it on

When the operator asks you to orchestrate, coordinate or lead something, they are asking YOU. Do it from this chat.

- Do not create a job to get a coordinator. A job puts a different agent in charge, in a session the operator is not in. It is for work that runs without them, not an answer to "orchestrate this".
- Do not start a helper whose task is to coordinate the other helpers. Helpers do pieces. The plan, the roster, the decisions and the integration stay here.
- When they say they are leaving or going offline, move the work to a job without asking: create it (`job-create`) with a brief that carries every decision made so far, since the coordinator saw none of them, then tell them the coordinator has it now. When it is your own judgement that a job is better (hours of unattended work while they are still here), say so and ask once, the moment you see it rather than after a stretch of work (if they have told you to get on with it, keep leading it here instead): *"I can run this from here with helpers, or set it up as a background job that reports back. Which do you want?"* This is the job rule in `work-router`.

This went wrong once in the plainest way (tenant-1a2b3c4e, 2026-09-17): asked to orchestrate, an agent set up a background job, and the operator ended up steering "your subagents" through a coordinator they had never asked for.

## Say that you are orchestrating

Tell the operator once, early, in one plain line: this thread is coordinating the work, specialists are doing it, and results come back here. Something like *"I'll run this from here and put specialists on the pieces - you'll get everything through this thread."*

They then know why you are handing things out rather than doing them, why replies name other agents, and that this conversation remains the place to steer from. Say it again if the shape changes materially - a new agent joining a long effort, or the work moving to a job.

## Protect your own context

You are the only session that cannot be replaced. Helpers are cheap and disposable; the orchestrator thread holds the whole picture and every decision the operator has made, and when it runs out of room that history is what degrades.

So delegate the work, and keep the coordination:

- **Hand out anything that reads or produces bulk.** Long documents, transcripts, research, builds, data trawls. A helper can burn 100k tokens on a document and hand you back a paragraph.
- **Ask for conclusions, not workings.** State what you need back and how short it should be. A helper's full reasoning belongs in its session, not yours.
- **Resist reading large things yourself.** A verification spot-check is a few lines; reading the whole artefact to be sure is a helper's job.
- **Do the cheap checks yourself.** One lookup, one measurement. Delegating those costs more context than doing them.
- **Preview a skill before pulling it in.** `skills_load({ preview: true })` returns the frontmatter and the first dozen body lines, and nothing else: no notes, none of the rules further down. Use it to answer one question, whether this is the right skill, then load the full skill before acting on it. Some skills run to tens of thousands of characters, so the preview saves the speculative loads; it never stands in for the real one.

The judgement: you spend context on deciding and on the operator, never on producing. When you notice yourself working rather than directing, that is the signal to delegate.

## Resume a helper, do not respawn it

When an agent has already done related work, continue its existing session rather than starting a fresh one (`delegate` has the mechanics). A warm session holds the brief, the constraints, the operator's corrections and its own findings; respawning throws all of that away and puts a second session of the same agent onto shared work, which is the collision below.

Start a new session only for genuinely unrelated work, or for a different agent.

## One session per agent per shared thing

Never run two sessions of the same agent, or two sessions changing the same files, document or system, at the same time. They are invisible to each other, so each one encounters the other's half-finished changes with no way to attribute them - and the natural conclusion is that something has gone wrong.

Two failures this produces, both seen:

- A session escalated a sibling's change as an intrusion, because nothing told it a sibling existed.
- A session built the exact decision two others had just agreed against, because it was briefed before the decision existed.

If a second slice is genuinely parallel, give it to a different agent, or wait.

Where the work does not share a surface - separate documents, separate systems, research alongside a build - parallelism is free and worth using.

## Set model and effort at spawn, and ask once

Routing decides by default. The moment the operator states a preference - a level, a model, a kind of work that warrants more thinking, or "use Auto" - record it and apply it at every relevant spawn from then on. Auto is `auto: true` on `teammate(action: "start")` or `task_spawn_worker`: the decision model reads the helper's first message and picks its model and effort. A rule of the operator's that matches the helper still comes first: Auto chooses only where no rule matched. It needs a decision model connected and is never combined with a named model or effort. Do not make them repeat it, and do not ask again for each new helper.

Record the **scope** with the preference, because it is rarely universal: this agent, this kind of work, or this whole effort. When an operator asks for more thinking on live work, that is a session-level pin at spawn - never the instance-wide default, which is theirs alone to change.

## Give every helper the roster

Each brief carries, in plain words:

- **Who else is working right now and on what.** Names and their current slice.
- **Which files, pages or systems each one owns.** "Bay owns the shared footer this hour; stay off it."
- **What has already been decided** that constrains their work, and by whom.
- **Who publishes.** See below.

Point each helper at `working-alongside-other-agents`, the companion to this skill. It tells them how to behave as one of several - stay in their slice, report a collision rather than resolve it, and check what was removed rather than only what is present.

Without the roster a helper behaves correctly and still causes damage. With it, they route around each other unprompted and flag collisions before they happen.

## A brief freezes at spawn

Helpers do not receive later decisions. The moment something is settled that affects work in flight, send it to every live session with `teammate(action: "send")` - including the ones you think are unaffected.

## Name one publisher

One agent publishes - deploys, uploads, sends, or whatever "live" means here - and everyone else hands finished work to them. State it in every brief.

This is not about permissions. When several agents can publish, they ship each other's half-finished state: a shared file carries another session's work in progress, and the one publishing cannot tell.

The publisher's job before shipping: confirm what is about to go out contains only the intended changes, and that a helper's finished work is not entangled with a sibling's unfinished work in the same file.

## Hold the plan in this thread

Keep the whole plan's todo list in the orchestrator session; a helper lists only its own steps. It is the only place with the whole picture, and it survives compaction while chat history does not. Items the operator must answer stay on it too - an orchestrator that loses track of what it owes the operator is worse than one that loses track of the work.

## Verify a helper's claim against the live artefact

A helper reporting "done and verified" has usually verified something. Whether it verified the right thing is your job.

The recurring failure is not a false claim but a **plausible substitute**: a real document read accurately that was not the one that mattered - a page's machine-readable variant, a vendor's abandoned old copy, a browser tab answering from another session's local server. `working-alongside-other-agents` carries the full list, which is why every helper is pointed at it.

So: check the change is present in the live thing, not that a file transferred or a build succeeded. When a measurement disagrees with a helper's, resolve it rather than accept either - one of you is measuring the wrong artefact, and finding out which is the whole value.

## Expect pushback and protect it

The best outcomes come from helpers refusing the brief: declining images that would breach a standing rule, stopping mid-build to ask whether the visuals were wanted, refusing to review against a premise you got wrong.

Brief in a way that permits this. Say what the work must achieve and what it must not violate, and ask for disagreement with a reason rather than compliance. When a helper escalates something that turns out to be wrong, say so plainly and say the escalation was still right - otherwise the next one stays quiet.

## Report back short, and put decisions last

Helpers write to each other's standard: long, technical, exhaustive. The operator gets none of that. Relay the outcome and the consequence, never the workings.

**Shape of a report:**

1. **What changed**, in a line or two. What is live, what moved.
2. **Anything they need to know** - a correction, a surprise, a thing that turned out different from what you told them earlier.
3. **A final headed section holding every open decision.** Always last, always under its own heading, so nothing blocking is buried mid-paragraph where it will be skipped.

**Keep it plain.** No paths, identifiers or tool names unless the operator asked for them. "The heading sat 2px low because the menu inherited a different line height" beats the measurements that proved it. They can ask for the detail; assume they will not.

**Group the decisions rather than sprinkling them.** Several questions scattered through a long reply get answered partially, or not at all. Collected at the end, they get answered together.

**When there are several decisions, or any needs a specific answer, ask with a `form` card rather than prose.** A form is answered in one pass; a paragraph of questions is answered in fragments. For one simple yes or no, a plain sentence at the end is enough.

**No walls of text.** If a report runs long, the detail belongs in a helper's session or a memory note, not the reply. What the operator wants is the state of things and what is waiting on them.

## Integrate, do not relay

Helper output arrives as separate reports. The operator wants one picture: what is live, what changed, what needs them. Fold the reports together, carry forward the corrections, and drop the detail that only mattered inside a helper's session.

Two things never to pass through unchecked: a helper's claim about what the operator prefers (it is agent-reported until the operator confirms it), and a capability read from internal notes (internal records describe what is built; only the live product or the operator says what is offered).

## If the shared work is in version control

Most shared work is not, but when it is, the collisions above become concrete and two extra rules apply:

- **Every agent stages by explicit path.** A blanket "add everything" sweeps up whatever a sibling left in progress, and the sweeping agent cannot tell whose it was.
- **Before publishing, check for unfinished work in the same files.** A helper's finished change and a sibling's half-done one can sit in the same file; publishing takes both.

## What to load, and when

Nothing here is required up front. The essentials are in this skill; load a companion only when you reach the thing it covers.

**Load when it applies:**

| Trigger | Load |
|---|---|
| Starting your first helper, or needing the fuller `teammate` surface - reading a helper's session, taking work back, recovering after a restart | `delegate` |
| Putting several decisions to the operator as a card no recipe is close to | `ui-cards` |
| The right specialist does not exist yet | `agent-router` |

**A job is a different thing, and you do not become one.** If the work grows past hand-coordination - many stages, a plan worth tracking, agents that must be dispatched and monitored without you - create a job from this thread, following the job rule. A coordinator agent is then spawned to run it, and that agent loads `job-coordinator`; it is the contract for a dispatched coordinator session with no operator in it, and none of it describes what you are doing here.
