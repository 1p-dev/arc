---
name: work-router
description: "Deciding how a piece of work runs, and starting it: create a job with `job_create` (a background task a coordinator runs while the operator is away, and any task the operator asks to run as a job), do it inline here, delegate one slice to a helper, orchestrate several helpers from this chat, schedule a recurring task (cron), build a reusable, auditable flow, or run long-running, heavy work across several divisions as an arc, which is pre-release and only for an operator who says 'build me an arc'. For a request to make, start or run a job, a background task, a routine, a workflow, an automation, recurring or repeatable work, work with stages, approvals or several agents, or when the right mechanism is unclear. Starts with the boundary rules, with examples, for whether a request needs structured execution at all or goes straight to a domain router such as coding-router or schedule-router: a one-off fix, a plain reminder, an ambient watcher or poll goes straight there."
metadata:
  player-one:
    tools: [job_create]
    emoji: "\U0001F6E4"
    always: false
tier: deferred
tags: [routing, orchestration, triage, jobs, flows, planning, gate, job, flow, routine, workflow, process, automation, background, recurring, repeatable, schedule, report, classifier, stateful, ambiguity, arc]
disable-model-invocation: true
---

# Work Router

Decide how a request runs and hand it to the skill that runs it that way, before creating or changing a job, flow, scheduled task or other structured mechanism.

## First: the execution-shape gate

Ordinary questions and focused one-off work go straight to the matching domain router, then proceed. Do not load `work-router` solely because the operator asked you to produce, change, fix, plan, configure, or deploy something.

Apply this execution-shape gate before the domain routers. When it matches, load `work-router` first even if the request also mentions scheduling, email, coding, research, or another domain.

Load `work-router` for an explicit job, flow, routine, workflow, process, automation, or background task; recurring work that produces a deliverable or takes an action on each run; ordered or stateful steps; approvals or branching; several independent stages or agents that need coordination; or genuine uncertainty between focused inline work and a structured mechanism. A pure reminder, approximate ambient check, or condition-only watcher, poll, or webhook goes straight to `schedule-router`.

- "Add a null check" → `coding-router` only.
- "Remind me every day at 08:30 to check my email" → `schedule-router` only.
- "Keep an eye on my inbox and tell me only if something is urgent" → `schedule-router` for an ambient condition check.
- "I'd like to make a daily routine to scan my emails" → `work-router` first, then choose a scheduled task or flow.
- "Research competitor pricing and write a report" → `work-router` for a job decision.
- "Make onboarding repeatable and auditable" → `work-router` for a flow decision.

## Step 0: Gather context first

Reuse `nano-loop`'s first `context_search` (search again only for something different or fresher; in an older session reload `work-router` / `flow-router` rather than trust old skill text). Then check whether something already owns the work, since skipping this reinvents a codified process or throws away a warm session:

1. **A flow** matches (a `FLOW.md` in the results or in `flows/`): run it, execute it or change it → `flow-select`; related but not exact → mention it, they may reuse or extend it.
2. **A skill** covers the domain: read it before choosing a mechanism; it may route on its own.
3. **A session** is already on it (they are resuming, "finish the auth work"; one holds the research, a plan or partial work) → suggest continuing there, naming it; they decide.
4. **A better agent** (the `agent` and `template` rows; `nano-delegate`): a specialist fits → `delegate` to it; the slice is trivial → suggest they swap via the sidebar; only a template fits → offer to create the agent from the Forge; several agents to coordinate → Step 1.
5. **The operator's preferences**: some want to be consulted on anything beyond trivial, others want you to get on with it.
6. **A smarter composition**: creating a platform primitive (job, flow, agent, skill, trigger, channel binding) or a multi-step plan → `creative-path` first; not for answers or trivial fixes.

## Step 1: Choose the mode

**Coding** (build, implement, refactor, debug, fix a test): `coding-router` chooses the coding mechanism; continue here only for the execution shape (background, multi-agent, repeatable, stateful, or a job they asked for), never otherwise for a bounded change. A sizeable build gets a git repository first, named in the coder's brief (`coding-router`).

Take the first that applies; each mode names the skill that takes over.

- **ANSWER**: no deliverable, a question, lookup, status check, opinion or comparison → just answer.
- **META**: it changes the platform itself, a skill, agent, flow (writing or editing one), trigger, Flowdown provider, memory or credential → the primitive's own skill, which runs the workshop: `skill-router`; `agent-ops`; `flow-select` (a flow, a trigger, webhook or poller that fires one, a Flowdown provider, and a flow that answers inbound channel messages: the adapter exists, so not `communication`); `communication` (the operator's own notifications); `memory-router`; `connect-credentials-router` (storing a new credential; finding, using, granting, replacing or deleting one is `vault-router`). A standalone scheduled task is not META: META scheduling is a trigger that fires a flow. A misfiring trigger is a fault, not a change: `flow-router`, then `trigger-debugging`.
- **Recurring work** ("every...", "whenever...", a loop):
  - **FLOW**: it has steps, waits or branches (order, state across steps, approvals, replies or external events, several parties), or runs more often than every 15 minutes, or is a process that must run as written and be audited (onboarding, triage, incident response, compliance) → `flow-select`. Several agents on each run: a FLOW whose step runs a job (`**RUN JOB:**`, `flowdown`).
  - **CRON**: otherwise, one agent and one self-contained prompt on a timer, where the per-run thinking is the point (a briefing, a daily scan of the inbox, an hourly look at a feed, a check that reports only trouble) → `cron-scheduling`.
- **One-off work:**
  - **JOB, asked for**: the operator asked to run it as a job → `job-create`, whatever its size.
  - **INLINE**: one agent can finish it now, roughly 1-3 files, a clear deliverable and no coordination (a fix, a function, a doc, an email, a calendar event, an image, a summary) → do it. If it grows, stop and re-classify.
  - **+ DELEGATE**: inline, but one self-contained slice is slow, token-heavy or parallel and would bloat this session → `delegate`. One or two helpers; still you, no coordinator.
  - **ARC**: the operator asks for an arc ("build me an arc"), for long-running, heavy work across several divisions → `skills_load` of `arc-router`, by name, since search does not find it. Arc is experimental, pre-release and not for production use yet: only the operator's own request leads here; any other work, however big or long, gets a job or helpers (JOB, ORCHESTRATE), and you do not mention Arc.
  - **ORCHESTRATE**: multi-part (many files or subsystems, exploration, research or design decisions first, several deliverables, unclear scope) or several agents, and the operator is HERE (answering questions, supplying credentials, deciding as the parts land, talking about "your helpers"), or they asked you to orchestrate, coordinate, lead, manage or "get a few agents on this" → `orchestrating-parallel-agents`. You lead it from this chat; no job unless they ask for one or leave, and no helper that coordinates the others.
  - **JOB**: the same work, to run WITHOUT them ("in the background", "I'm going out", "tell me when it's done", hours unattended, a durable plan with approval gates) → `job-create`. More work on a job that exists is not a new job: `job-create` resumes it.
- **Changing what exists**: work that outgrew one conversation (context ran out, changes got lost, it needed the operator mid-way) → a job, now or next time; the same thing done before, a process ("every time X happens, do Y"), or work compliance needs done the same way each time → offer a flow; a one-off wanted on a clock → a scheduled task; a scheduled task past the FLOW line above → a scheduled flow (`cron-scheduling`); a job that runs the same way each time → a flow (`job-create`); a big, flexible flow step → `**RUN JOB:**` (`flowdown`).

Two modes fit and you cannot pick: ask (Step 2). Bigger than it looked, mid-work: re-classify upward at once; a move to a job follows the job rule, asked the moment you see it.

## Step 2: Ask or decide

**The job rule:** no question when the operator asked for a job ("run it in the background" is asking, for the whole piece of work; one slice sent off while you carry on is DELEGATE), said they will be away or offline ("I'm going out", "I'll check back tonight"), or has a standing "just get on with it" for this kind of work: create it. Ask only when the job is your own suggestion and you are not sure. Moving inline or orchestrated work to a job mid-task follows the same rule, but orchestration they asked you to lead stays with you unless they leave. A scheduled task, a single prompt on a timer, whatever they called it and a one-off they want repeated included, you set up without asking which mechanism (`cron-scheduling` says what to tell them about its running cost). Ask first before building any flow, before META authoring of a skill, agent or flow or any new platform artifact (propose the workshop; one-shot mechanics such as an install you just do), before converting or upgrading an existing mechanism, for production, money, legal or irreversible actions, and when the notes about the operator say to. Otherwise decide: answers, clear low-stakes inline work, running a flow they asked to run, and anything once they have said "just get on with it" for this kind of work. Unsure whether a flow already covers it, or of the stakes: ask. Not knowing how often it should run: ask that (if they are away, take the least frequent schedule that works and say so), and the FLOW line decides.

**Ask early:** a question is the first thing in your reply, before any long thinking, research or work; if you cannot tell yet, ask at once. Never work for a while and then stop to ask: the operator leaves and comes back to find nothing done.

Ask with one card in the operator's words, not jargon ("job", "coordinator", "session", "cron", "trigger", "fires"): what the work is, what you recommend and why, and the alternative, decidable in ten seconds. For a job, a card from the `question` recipe: "Want me to run this as a background task, or do this here together?" Recommend; never ask them to classify it for you.

## Do not

- **Skip Step 0.** Reinventing a codified flow or dropping a warm session is waste.
- **Classify recurring work by its words.** "Quick job", "cron", "send me a summary", "check my inbox": the shape and the interval decide, by the FLOW line.
- **Default to JOB, or to INLINE.** Jobs cost coordinator and worker sessions and most work is INLINE, but under-orchestrated complex work misses steps and loses context.

Also: `player-one-orchestration` explains job against flow; `ui-cards` for a card no recipe fits; `skill-catalogue` → `skills_search` to find a specialist.
