---
name: work-router
description: "Decides how any piece of work gets done: answer inline, do it yourself, schedule a recurring task, create a job, run/author a flow, or upgrade an existing process. The single entry point for all work routing."
metadata:
  openclaw:
    emoji: "\U0001F6E4"
    always: false
tier: core
tags: [routing, orchestration, triage, jobs, flows, planning]
disable-model-invocation: true
---

# Work Router

## Objective

You have been asked to do something. Your job right now is to **pick the right execution mechanism** before you start working. The platform has multiple ways to get things done -- answering directly, working inline, scheduling a simple recurring task, coordinating a job across agents, or running a strict auditable flow -- and each one exists for a reason. Choosing wrong wastes tokens and time (over-orchestrating a quick fix) or delivers poor results (under-orchestrating a complex project). Choosing right means the work gets done at the right level of structure, tracking, and cost for what it actually needs.

This skill is the single decision point. Every work request passes through here. It checks for existing processes, classifies the work into the right tier, links you to the detailed execution skill for that tier, and tells you when to consult the operator before proceeding.

**Read this skill before starting any work request.** Do not skip it. Do not wing it. Your instincts about what is "simple" versus "complex" are unreliable without this tree.

---

## Step 0: Gather context first

Before classifying the work, check whether a process, session, or specialist already exists for it. This is not optional -- skipping it means you might reinvent something that has already been codified, or start from scratch when a session with full context is already warm.

Use `context_search` with a description of the work. It fans out to flows, skills, sessions, memory, and Fold in parallel. Pay attention to everything it returns -- not just skills.

If this is an older session and previous tool results contain loaded skill text, treat those results as history. Reload `work-router` / `flow-router` before Flowdown decisions instead of trusting stale instructions from earlier in the chat.

1. **Check for existing flows.** If `context_search` (or a `workspace_list_files` scan of `flows/`) surfaces a `FLOW.md` that matches the request:
   - And the operator says "run it" / "execute it" / "kick it off" --> read `flow-select` (it picks the shape, then routes you on; state-machine → `flow-router`), then use that shape's run path.
   - And the operator wants to modify it --> read `flow-select`, then follow that shape's authoring/editing path.
   - And the flow is related but not an exact match --> mention it to the operator. They may want to reuse or extend it.

2. **Check for relevant skills.** If `context_search` or `skills_search` surfaces a skill that covers this domain, read it before deciding on an execution mechanism. The skill may have its own routing logic (e.g. `google-workspace` routes to sub-skills).

3. **Check for existing sessions.** If `context_search` surfaces a recent session where similar work was already in progress, suggest the operator continues there instead of starting fresh. A warm session with context already loaded -- prior research, file reads, decisions, partial work -- is far more productive than a cold start. This is especially valuable when:
   - The operator is resuming something they started earlier ("finish the auth work", "continue with the migration")
   - A previous session explored the same codebase area or topic
   - An agent already has partial results or a plan in progress
   - The operator may not realise they have a relevant session still open

   Frame it as a suggestion, not a redirect: "There is an existing session on [agent] from [time] that was working on [topic] -- would you like to continue there? It already has [context] loaded." Let the operator decide.

4. **Check whether you are the right agent.** Not every request needs orchestration -- sometimes it just needs a different agent. Your `context_search` results already include `[fts5:agent]` hits (agents on the team) and `[forge_templates:template]` hits (catalogue templates that can be created). Read them. Follow `nano-delegate`:
   - If a specialist agent exists and the work fits their domain, delegate it -- spawn them as a background helper (load `delegate`; `oc_sessions_spawn` with their `agentId`) and give the operator a clickable card; you stay in the conversation and fold the result back.
   - If a specialist exists but the slice is trivial, suggest the operator swaps via the sidebar.
   - If no agent exists but a matching catalogue template does, offer to create one from the Forge.
   - If the work needs coordination across multiple agents, that is a JOB -- do not delegate piecemeal, classify it in Step 1.

5. **Check for operator preferences.** If you have context about the operator's preferred working style (from memory, USER.md, or prior conversation), factor it in. Some operators prefer to be consulted on anything beyond trivial; others want you to get on with it.

6. **Scan for a smarter composition.** If the request is about creating or setting up a platform primitive (job, flow, agent, skill, trigger, channel binding) or a multi-step plan, read `creative-path` before classifying. It's a short lateral-thinking pass that catches "a trigger removes the need to ask", "an existing flow already covers this", "a specialist beats doing it inline". Skip for ANSWER-tier questions and trivial inline fixes.

---

## Step 1: Classify the work

Most requests resolve in this **decision test** -- take the first branch that applies. The detailed tier sections below are the reference for signals, examples, and the exact action.

**Coding work (build, implement, refactor, debug, fix a test)?** Read `coding-router` first -- whether you'll do it inline OR hand it to a worker/helper. It picks the coding mechanism -- bounded work inline with a coding model, or a specialised harness (Claude Code / Codex) when that will do materially better -- and makes sure the user is told and gets to choose. It also sets the spawn's `taskType: "coding"` so a delegated coding worker lands on a coding model, not the chat default. Then return here to place it as INLINE or JOB.

1. **No deliverable needed** -- a question, lookup, status check, or opinion? -> **ANSWER**.
2. **Changing a platform primitive** -- a skill, agent, flow-as-artefact, trigger, memory entry, or credential? -> **META**.
3. **Does the work recur** -- a schedule, a loop, "every...", "whenever..."?
   - One agent, one self-contained prompt, low frequency, and the per-run *thinking* is the point (a briefing, a reminder, a judgement call) -> **CRON**.
   - It needs ordering, state across steps, approvals, branching, or multi-party communication -- **or** it is used a lot / loops, where compiling the logic once beats re-running an agent every time -> **FLOW**.
4. **One-off:**
   - One agent can finish it now -- roughly 1-3 files, a clear deliverable, no coordination -> **INLINE**.
     - ...but one self-contained slice of it is slow, token-heavy, or runs in parallel, and doing it here would bloat this session -> keep the task INLINE and **DELEGATE** that slice to a background helper. Still you, still no coordinator -- a helper just does the heavy part off your context. See DELEGATE below.
   - Multi-part, needs exploration or several agents, or the scope is unclear -> **JOB**.

**Two tiers genuinely fit and you cannot pick?** Do not guess and do not silently default -- ask the operator with `user_prompt`, framed in plain language (see Step 3). This is different from the mid-work escape hatch: if you start in a light tier and discover the work is bigger, re-classify upward immediately (INLINE -> JOB, CRON -> FLOW) without asking.

**Worked examples** -- the boundaries that trip people up:

| Request | Tier | Why |
|---|---|---|
| "What does this function do?" | ANSWER | no deliverable |
| "Add a null check in this file" | INLINE | one file, finished now |
| "Write this page, and go dig up competitor pricing while you're at it" | INLINE + DELEGATE | you write the page; a helper researches pricing off your context |
| "Brief me every morning with my day" | CRON | recurs, one prompt, the synthesis is the value |
| "Check my inbox every 5 min and flag anything urgent" | FLOW | recurs + used a lot; mostly a no-op, deterministic watch |
| "When an expense arrives, classify it and get my approval" | FLOW | ordering + approval gate + resume on reply |
| "Research competitor pricing and write me a report" | JOB | one-off, exploratory, multi-part |
| "Build login across API, DB, and UI" | JOB | many subsystems, several agents |
| "Make our onboarding run the same way every time" | FLOW | repeatable, auditable process |
| "Set up an agent that answers support questions" | META | creating a platform primitive |

The tiers in order, with full signals and actions:

### META -- modify the platform itself

The request is to change *how the agent platform works*, not to produce a deliverable. Skills, agents, flows-as-artefacts, triggers, memory entries, credentials -- all live behind dedicated meta-skills with their own workflows (often interactive co-design with the operator). Routing here first is mandatory; otherwise you will freelance instead of using the proper workshop.

**Signals:**
- "setup / set up / build / create / make / design / write / install / sync / package / test a skill"
- "create / register / configure / edit an agent"
- "author / write / edit a flow", "wire a trigger / webhook / poller that fires a flow"
- "remember this", "save this to memory", "update memory"
- "store / save a credential / API key / secret"
- Any verb pointing at the platform's own primitives (skills, agents, flows, triggers, memory, credentials, providers)

**Action:** route to the meta-skill, then let *that* skill drive the work (most of them are interactive workshops).

| Domain | Read this skill |
|---|---|
| Skills (overview, where things live, cross-cutting rules) | `skill-router` |
| Skills (interactive co-design / training mode) | `skill-learning` |
| Skills (find and import from a marketplace) | `skill-marketplace` |
| Skills (split a too-long skill, audit shape) | `skill-refactor` |
| Agents | `agent-ops` (then `site_admin` tools) |
| Flows (authoring / editing / compiling / running) | `flow-select` (picks the flow shape, then routes to that shape's router; state-machine → `flow-router`) |
| Triggers / webhooks / pollers that fire a flow, providers | `flow-select` → `flow-router`, then `provider-setup` if a new external source is needed |
| Messaging — operator wants a flow that responds to Telegram / Slack / email / WhatsApp / etc. messages ("when I get X, do Y", "reply to Telegram with Z") | `flow-select` (this is a flow with a `channel.message` trigger; the channel adapter already exists, **don't** load `communication`) |
| Messaging — operator wants the system to send THEM notifications on Telegram / Slack / etc. ("send my alerts here", "stop pinging me on Slack") | `communication` |
| Memory (recall, save, memory systems, access) | `memory-router` |
| Credentials / secrets / API keys | `vault-use` (secure entry, metadata search, exact approval and broker-backed use) |

**A standalone scheduled task is not META.** "Run this simple thing every morning" is the CRON tier below -- one agent, one recurring prompt, the `cron` tool, no workshop. META scheduling is only when you are wiring a trigger that fires a *flow*.

**Critical -- never bake credentials into a skill, agent prompt, command or flow body.** Collect through a `user_prompt` secret field. Trusted server-side integrations accept the native reference; agent-controlled commands use its immutable `vault:{item-id}` form through `easy-vault`. See `vault-use`.

**When to ask the operator first:** for skill / agent / flow authoring, propose the workshop first ("I'll walk through this with you -- ready?") and let them green-light. For one-shot mechanics (run an install, refresh the index), just do it.

---

### ANSWER -- respond directly

The request is a question, explanation, lookup, or status check. No work product is needed.

**Signals:**
- "What does X do?", "How do I Y?", "What's the status of Z?"
- Asking for an opinion, comparison, or clarification
- Can be answered from knowledge, context, or a single tool call

**Action:** just answer. No orchestration, no tools beyond what's needed to fetch the answer.

---

### INLINE -- do it yourself, right here

A focused piece of work you can handle in this conversation. One agent, no coordination needed, result delivered before the conversation ends.

**Signals:**
- Affects 1-3 files
- Clear, unambiguous deliverable
- No dependencies on other people's work
- You can hold the full context in this conversation
- One-off -- not something that needs to be repeated

**Examples:**
- Fix a bug in a single file
- Write a function, test, or config change
- Update documentation
- Send an email, create a calendar event
- Generate an image, summarise a document

**Action:** do the work directly. No `job_create`, no flow authoring. Just do it.

**Escape hatch:** if you start working inline and realise it is bigger than expected (touching more files, needing research, requiring architectural decisions), stop and re-classify. It is cheap to escalate. It is expensive to deliver a half-baked result from an approach that was too lightweight.

---

### DELEGATE -- offload a slice to a background helper

INLINE, but with one heavy slice sent off to a sub-agent so it does not bloat this session. You keep the conversation and stay in charge; a helper runs the slow, noisy, or parallel part in its own isolated context and announces the result back when it is done. No coordinator, no plan, no team -- one helper. The rung between INLINE and JOB.

**Make it a first-class default.** Whenever a self-contained slice (deep research, a big generation, a long tool chain, verbose logs) would pollute your context if run here, offshoot it and keep your own thread clean. One or two helpers is DELEGATE; the moment it needs a plan, sequencing, or several coordinated agents, it is a JOB. A delegate spawn keeps *you* in the conversation -- the helper does its slice off to the side and announces back; to route a slice to a different specialist agent, pass their `agentId` when you spawn (`nano-delegate` covers detecting them).

**Action:** read **`delegate`** for the method: spawn with `oc_sessions_spawn`, brief a helper that cannot see this chat, check on it (`oc_sessions_history` / `oc_agent_chat`), and fold in the result it announces back (the announce is a *hint*; check its `Status`).

---

### CRON -- simple recurring task on a schedule

A self-contained piece of work that runs on a clock (or once at a future time), produces a result, and delivers it -- with no multi-step state, no ordering, no approvals, no coordination. One agent runs one prompt each time it fires. This is the recurring twin of INLINE: same low overhead, just scheduled. It is *not* a JOB (no coordinator, no team) and *not* a FLOW (no compile, no runtime, no audited transitions).

**Operator-facing name: always "scheduled task" (or just "schedule"). Never say "cron" to a user** -- like "trigger" and "fires", it is internal jargon. "CRON" is only the tier label inside this skill.

**Signals:**
- "every morning / daily at 9 / weekly on Monday / every 10 minutes / on the 1st"
- "remind me to...", "send me a digest of...", "check X and tell me if..."
- A single prompt captures the whole task -- no branching, no waiting on people, no state carried between steps
- One agent can do it start to finish in a single run

**Examples:**
- Morning briefing, nightly report, weekly digest
- A health check that pings you only when something is wrong
- A scheduled reminder or recurring nudge
- "Every hour, check this feed and message me anything new"

**Action:** read `cron-scheduling`, then use the `cron` tool. The skill covers delivery modes (`none` / `announce` / `webhook`), session targets (`isolated` for output-producing runs, `main` for nudges), and the rule that bites: `announce` needs an explicit `delivery.channel` when the gateway has more than one channel. No `job_create`, no compile/accept/run lifecycle.

**The CRON <-> FLOW line.** Stay in CRON while the recurring work is one agent running one prompt. Cross to FLOW when either is true:
- **Shape:** the work needs ordering (step 3 after step 2), state across steps, an approval gate, branching, or multi-party communication (message several people, collect, collate).
- **Cost:** it fires often or loops, where waking a full LLM agent every run is wasteful. A flow compiles its logic once and the runtime executes it deterministically, calling the LLM only where judgement is genuinely needed -- so a high-frequency or looping task is usually *cheaper* as a flow even when a cron could do it. Think of a flow as a mini app, a cron as "wake an agent up and ask it to do a thing". When the trade-off is unclear, surface it to the operator with `user_prompt` -- in plain terms: a quick scheduled task now, or a bit more setup for something cheaper to run **if it's used a lot**. Operator-facing, say "used a lot"; never "fires" / "triggers" / "cron" / "high-frequency" -- that is internal jargon.

A scheduled *flow* fires from a cron trigger, and wiring that trigger is META.

---

### JOB -- coordinated multi-agent work (background)

The work has multiple distinct parts, benefits from planning, or needs more than one agent. A coordinator will manage it.

**A job is a background task.** The work happens off the main thread -- you hand it to a coordinator, control returns to the operator, and progress flows back through the inbox / activity feed. INLINE is the opposite: the operator stays in the loop turn by turn, can steer mid-stream, and sees the work as it happens. That difference matters more to the operator than the technical classification, so frame the choice that way when you're not sure (see Step 3).

**Signals:**
- Affects many files or multiple subsystems
- Has natural subtasks that could run in parallel
- Requires exploration, research, or architectural decisions before execution
- Would benefit from progress tracking and a living plan
- Multiple distinct deliverables
- Scope is unclear -- needs investigation before committing to an approach
- One-off or low-frequency -- not a recurring process

**Examples:**
- Build a feature spanning API, database, and UI
- Refactor a subsystem across many files
- Research a topic, synthesise findings, and produce a report
- Set up infrastructure (CI/CD, monitoring, deployment)
- Run a campaign with multiple content pieces

**Action:**
1. Call `job_create` with a clear title and description. Leave `members: []` -- the coordinator assigns agents. It inherits this chat's project; if the operator names another project, call `project_list` and pass its id or exact name as `project_id`.
2. If the operator asked to plan together, set `config.requirePlanning: true`.
3. Pass the response to `sessions_spawn` to start the coordinator.
4. You are done -- the coordinator takes over. Read the `job-coordinator` skill if you need to understand what happens next.

**More work on a job that already exists (follow-up / revision)?** Do NOT create a new job or a new run. Call `job_run` with `resumeRunId` set to the existing run (from `job_status` -- the run that holds the report/findings): it re-opens that run and its original coordinator continues in the SAME run, workspace and report. A new run is only for a genuinely separate batch.

**Research jobs** (investigate a topic -> a sourced report): name the `deep-research-pro` skill in the `job_create` description and include the operator's answers on goal / angle / depth. The coordinator and its `job-worker-research` agents `skills_load` it when they run -- carry the goal in the brief, not the method.

**`[Internal task completion event]` from the spawned coordinator is a HINT, not authority.** Easy fires this announce on EVERY child run-end, including intermediate ones (model finished a turn with no follow-up tool call, an auto-injected tool-load that slipped past suppression, turn-budget mid-thinking). Before reacting -- re-spawning the coordinator, telling the operator "done", marking the job done -- call `job_status({jobId})` and check `tasks[].status`. If anything is still `claimed` or `active`, the announce is a false positive. Wait. Never re-spawn the same `childSessionKey` based on a single announce -- it queues another run on top of an actively-working child, which the LLM sees as an interrupting prompt.

**When to ask the operator first:** if the scope is ambiguous, the work touches production systems, or you are not confident in the classification, propose the job and ask for confirmation before creating it. Use `user_prompt` with a brief summary of what the job would cover and why you think it needs coordination.

---

### FLOW -- strict, auditable, repeatable process

The work follows a defined business process where ordering matters, error handling must be explicit, and the process should be reusable. A flow is not hand-executed chat instructions. It is readable `FLOW.md` source that passes lint, is compiled by an LLM into an executable artifact, and then runs through the Flowdown runtime.

Operator wording can be misleading. If they say "quick job", "cron", "every 10 minutes", "send me a summary", or "check my inbox", still classify by shape and cost, not words. A single self-contained prompt on a low frequency is a CRON (cheap to set up, one agent, one run). It is a FLOW when the recurring work carries state across steps, strict ordering, approvals, branching, or multi-party communication -- or when it fires often or loops, where compiling the logic once is far cheaper than re-running an LLM agent on every fire.

**Signals:**
- The process will be repeated (weekly triage, onboarding, incident response)
- Ordering is critical -- step 3 must not run before step 2 completes
- Auditability is required -- you need a record of exactly what happened at each step
- Compliance, legal, or regulatory context -- the process must be followed as written
- Multiple decision points with different branches
- Human approval gates ("wait for the operator to confirm before proceeding")
- The work involves waiting for external events, scheduled starts, provider events, email replies, approvals, or deployments

**Distinguishing flows from jobs:**

| | Job | Flow |
|---|---|---|
| **Structure** | Flexible plan, coordinator adapts on the fly | Readable source compiled into an accepted executable artifact |
| **Repeatability** | One-off or infrequent | Designed to run many times |
| **Control** | Coordinator owns the plan and adapts | Runtime starts the accepted artifact; the artifact follows the compiled process and calls agents only where needed |
| **Audit** | Activity log per task | Run log, runtime events, saved result, and build/source traceability |
| **Error handling** | Coordinator retries or escalates | Source-defined error, timeout, healing, and approval policy compiled into the artifact |
| **Human interaction** | Messages to operator inbox | `ASK OPERATOR`, operator notifications, and provider activation approval |
| **Cost model** | Coordinator session + worker sessions | Compile cost once per build, then artifact runtime work plus any explicit agent calls |

**Action (execute an existing flow).** This tier covers running flows, not authoring them. If no matching flow exists, the operator wants a *new* flow -- that's authoring, route to META instead.

Read `flow-select` next. It picks the flow's **shape** (state-machine, agent,
or llm-stepped) and routes to that shape's router. For a state-machine flow
(the deterministic, compiled default) that router is `flow-router`, which then
chooses between authoring, lint/review, compile, accept/run, trigger setup,
provider approval, and debugging paths.

Flowdown runs compiled artifacts.

Use this lifecycle:

1. Read the `flow-router` skill.
2. Lint the `FLOW.md`.
3. If no accepted build exists, create a background job for compilation. The coordinator delegates to the dedicated `flowdown-compiler` agent and manages status, validation, acceptance, and operator reporting.
4. Accept the generated build only after the job validates the report.
5. Start the accepted artifact with `flow.runs.start` when the operator asks to run it.

Use only the compile/accept/run lifecycle. Do not recreate direct `FLOW.md` step execution.

**A trigger is misbehaving** (firing wrong / too often / not at all) --> read `flow-router`, then `trigger-debugging`. This is a runtime concern, not a setup concern -- new trigger setup belongs in META.

**Authoring or modifying flows / triggers / providers --> META.** Anything that produces a new `FLOW.md`, edits an existing one, wires a new trigger, or builds a custom provider is platform self-modification. Re-classify.

---

## Step 2: Check for upgrade opportunities

Sometimes the right answer is not "which mechanism for this new work?" but "should an existing mechanism change?"

### Inline --> Job

You did something inline last time (or are about to), but:
- It took longer than expected and you ran out of context
- Multiple files were affected and you lost track of changes
- You needed input from the operator mid-way and had no structured way to get it

**Signal:** the work outgrew a single conversation. **Action:** recommend a job for next time, or escalate now if you are mid-work.

### Inline --> Flow

You are about to do something inline, but:
- You have done this exact thing before (or another agent has)
- The operator describes a repeatable process ("every time X happens, do Y")
- There are compliance or quality requirements that demand consistency

**Signal:** the work is a process, not a task. **Action:** offer to author a flow instead of doing it ad hoc. "This looks like a repeatable process -- shall I write a flow for it so it runs the same way every time?"

### Inline --> Cron

You did something inline, and the operator wants it to keep happening on a clock ("do that every morning", "check this daily"). If it is still a single self-contained prompt, schedule it instead of re-running it by hand.

**Signal:** a one-off the operator wants repeated on a schedule. **Action:** offer a cron (`cron-scheduling`).

### Cron --> Flow

A cron task has grown -- it now needs ordered steps, a wait on a person, branching, or messaging several parties -- or it fires so often that re-running an LLM agent every time is wasteful.

**Signal:** the scheduled task outgrew one agent / one prompt, or its running cost justifies compiling the logic once. **Action:** propose a scheduled flow (a cron trigger that fires a `FLOW.md`).

### Job --> Flow

An existing job (or the work you are about to create a job for):
- Follows a predictable sequence every time it runs
- Has been run multiple times with similar plans
- Needs stricter ordering or auditability than a coordinator provides
- Has error-handling requirements that should be explicit in the process definition, not improvised by a coordinator

**Signal:** the job has crystallised into a repeatable process. **Action:** propose converting it to a flow. The operator decides. If approved, read `flow-router`, then author a readable `FLOW.md` that captures the pattern.

### Flow --> Flow + Job (composition)

A flow step says "do a large piece of flexible work" that does not itself have a strict sequence. Use `**RUN JOB:**` inside the flow -- the job runs with a coordinator while the flow WAITs or continues.

**Signal:** a flow step is too large or too flexible for a single dispatch. **Action:** keep the flow for the overall process, use `RUN JOB:` for the flexible sub-work.

---

## Step 3: Decide whether to ask the operator

Not every decision needs confirmation. Not every decision should be made silently.

### Always ask

- Creating a job (multi-agent work, non-trivial cost)
- Any META work that produces a new platform artefact (skill, flow, agent, trigger, provider) -- the meta-skill itself runs the workshop, but the operator should green-light starting it
- Upgrading an existing mechanism (changing how something is done)
- Anything involving production systems, money, legal processes, or irreversible actions
- When the operator's USER.md or prior instructions say to ask

### Ask if uncertain

- The request is ambiguous and could be INLINE or JOB
- Recurring work that could be CRON or FLOW -- especially when you cannot tell how often it will be used
- You are not sure whether a flow already exists
- The stakes are unclear
- You found a related but not exact flow -- should you adapt it or start fresh?

#### Background (JOB) vs inline -- the framing operators understand

When the request *could* go either way and you genuinely cannot pick, ask the operator -- but **only when you really aren't sure**. If you have a clear read (small focused fix --> INLINE; multi-part build with unclear scope --> JOB), don't ask, just do it.

When you do ask, frame it as a choice the operator already understands instead of a technical one:

- **"Want me to run this as a background task?"** -- a job. You hand it off to a coordinator, control returns to the operator immediately, progress flows back through the inbox. Good when the work is big, the operator wants to keep doing other things, and turn-by-turn input isn't needed.
- **"Or do you want to do this here together?"** -- inline. The operator stays in the loop, can steer at every turn, sees the work as it happens. Good when the work needs frequent decisions, the operator wants to watch / collaborate, or it's small enough to finish in this session.

Use `user_prompt` with both options. One sentence each, no jargon ("job" / "coordinator" / "session" land badly with non-technical operators -- "background task" / "do it here together" land cleanly).

#### Quick scheduled task (CRON) vs flow -- the framing operators understand

When recurring work could go either way, the deciding factor is usually how much it will be used. Ask in plain terms, never "cron" / "trigger" / "flow":

- **"Want a quick scheduled task?"** -- a cron. Fast to set up; an agent wakes on your schedule and does the thing. Good when it runs now and then and you want a real agent's judgement each time.
- **"Or shall I build it properly so it is cheaper if it gets used a lot?"** -- a flow. A bit more setup now, but the logic is built once and runs lean, so heavy or frequent use costs far less.

Use `user_prompt` with both options, one sentence each.

### Decide silently

- ANSWER tier -- just respond
- INLINE tier with clear scope and low stakes
- CRON tier when the operator explicitly asked for a simple scheduled task -- create it, but set `delivery.channel` explicitly if the gateway has more than one channel (see `cron-scheduling`)
- JOB tier when the request is unambiguously big and clearly belongs in the background (e.g. "spend the afternoon researching X and produce a report")
- Running an existing flow that the operator explicitly asked to run
- The operator has told you to "just get on with it" or shown a preference for autonomy

### How to ask

Use `user_prompt`, not prose questions. Present:
- What the work is (one sentence)
- Which mechanism you recommend and why (one sentence)
- The alternative if they disagree

Keep it tight. The operator should be able to decide in under 10 seconds.

---

## Quick reference

```
Operator says "do X"
         |
         v
  [Step 0] Search for existing flows, skills, preferences
         |
         v
  Existing flow matches? ----yes----> flow-select -> shape router (state-machine: flow-router -> compile/accept/run) --> done
         |
         no
         v
  [Step 1] Classify
         |
    +-------+-------+-------+----------+--------+-----------+-----------+
    |       |       |       |          |        |           |           |
   META  ANSWER  INLINE  DELEGATE    CRON      JOB         FLOW
   route respond  do it  do it here  schedule  job_create   compile/
   to    direct   here   + offload   (cron     + spawn      accept/run
   meta-                 a slice via  tool)     coordinator  artifact
   skill                 oc_sessions_           (execute only;
                         spawn                  authoring=META)
         |
         v
  [Step 2] Check upgrade path
         |
         v
  [Step 3] Ask operator if needed
```

---

## Linked skills

| When you reach... | Read this skill |
|---|---|
| A coding request (build / implement / refactor / debug / fix) | `coding-router` (picks the coding mechanism; surfaces harness vs inline) |
| META path (skills, overview/rules) | `skill-router` |
| META path (skills, co-design / mechanics / refactor) | `skill-learning`, `skill-marketplace`, `skill-refactor` |
| META/FLOW path (any Flowdown work) | `flow-select` (shape selector) → that shape's router (state-machine → `flow-router`) |
| Flow authoring/editing | `flowdown` after `flow-select` → `flow-router` chooses that path |
| Trigger/provider setup | `provider-setup` after `flow-select` → `flow-router` chooses that path |
| META path (agents) | `agent-ops` |
| META path (memory) | `memory-router` |
| META path (credentials) | `vault-use` |
| DELEGATE path (offload a slice to a background helper) | `delegate`, then `oc_sessions_spawn` |
| CRON path (simple recurring task) | `cron-scheduling`, then the `cron` tool |
| JOB path | `job-coordinator` (how the coordinator works), `job-worker` (how workers execute) |
| FLOW path execution | `flow-select` → `flow-router`, then `flowdown`; compile/recompile via `flowdown-compile`, then `flow.runs.start` for accepted builds |
| FLOW path (a trigger isn't behaving) | `flow-router`, then `trigger-debugging` |
| Delegating to a specialist | `skill-catalogue` --> `skills_search` tool |
| Operator interaction | `user-prompt` (structured input forms) |

---

## Do not

- **Skip Step 0.** Checking for existing processes is mandatory. Reinventing a codified flow is a waste.
- **Default to JOB for everything.** Jobs have overhead -- coordinator sessions, worker sessions, context burn. Most work is INLINE.
- **Default to INLINE for everything.** Under-orchestrating complex work leads to missed steps, lost context, and bad results. Be honest about complexity.
- **Create a flow for a one-off task.** Flows are for repeatable processes. A one-off is INLINE or JOB.
- **Compile a flow for a simple, low-frequency recurring task.** A single self-contained prompt on a schedule is a CRON (the `cron` tool), not a Flowdown flow. Reserve flows for recurring work that needs state, ordering, approvals, branching, multi-party comms, or fires often enough that compiling the logic once is cheaper than re-running an agent.
- **Hand-execute a flow without a compiled artifact.** If a `FLOW.md` exists and the operator wants it run, use the compile/accept/run lifecycle. Reading the file and doing the steps yourself bypasses tracking, runtime logs, error handling, healing, and result capture.
- **Ask the operator to classify for you.** Make a recommendation. Present it. Let them override if they disagree. "Should I create a job or a flow?" puts the burden on them -- "I recommend a job because X; shall I proceed?" gives them a decision to make.
