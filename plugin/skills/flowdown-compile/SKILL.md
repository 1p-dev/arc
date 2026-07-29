---
name: flowdown-compile
description: Start Flowdown compile/recompile work correctly from the operator chat by dispatching it as a managed compile job. Default is one job per attempt; small in-place edits (trigger-filter tweaks, prompt wording, threshold changes) may reuse an open existing job. The job runs a coordinator that delegates to a compile worker; this skill owns the operator-facing pre-flight and result delivery only.
color: indigo
emoji: "🏗️"
vibe: Compile job per attempt (reuse for small tweaks) — pre-flight in chat, dispatch to a coordinator, report back in plain English.
metadata:
  openclaw:
    emoji: "🏗️"
tier: core
tags: [flowdown, compile, jobs, coordinator, builds]
disable-model-invocation: true
---

# Flowdown Compile — operator-chat entry

Use when the operator wants to compile, recompile, build, regenerate, or make a `FLOW.md` runnable. Coordinator + worker behaviour live in `flowdown-compile-coordinator` and the per-kind worker skill (today `flowdown-compiler-node`).

## What you'll find

Operator just asked you to compile / build / make-it-run a flow. You're in main / build chat. Your job:

- Read the `FLOW.md` they're pointing at.
- Resolve the compile's external needs silently (existing providers, credentials, contacts) and only ask about real gaps.
- Create a fresh compile job and spawn the coordinator. The coordinator runs a two-spawn flow: plan agent (`flowdown-compile-plan` + `flowdown-compiler-architect`) writes `plan.md`, then compile worker (`flowdown-compiler-node`) reads the plan and produces the artifact. You don't write the artifact, you don't call `flow.build`.
- When the job returns, tell the operator what changed in their world. Plain English, no `flow_build_…` ids.

**You do not author the FLOW.md from this skill.** If source doesn't exist or needs heavy rewriting, switch to `flowdown` and author it first. Authoring + compiling in the same session burns context and ships un-previewed source into doomed compiles.

## Path — strict order, no skipping

Each step is a gate: don't begin N until N-1 is complete. Spawning the coordinator with gaps in steps 1-6 produces a doomed compile (coordinator can't fix what's not wired).

### Step 0 — Load `flow-build-chat` (BLOCKING)

`load [[flow-build-chat]]` before doing anything else with the operator. It carries the shape-agnostic build-chat discipline AND the beta notice you must give the operator at the start of every build chat. Skipping this skips the notice — don't.

### Step 1 — Get all tools you'll need (BLOCKING)

You need the `job-admin` toolset, plus the `flowdown_lint`, `project_current`, `workspace_list`, `workspace_read_file`, `user_prompt`, `contacts_manage`, and `skills_refresh` tools.

Bumps are scarce; if you pull tools mid-task they may not appear in time. If `flowdown_lint`, `job_create`, or `teammate` do not show up, tell the operator the toolset is not available this turn and stop — do not improvise with shell.

### Step 2 — Resolve the Project Workspace (BLOCKING)

Apply `flow-build-chat`'s Workspace gate. Call `project_current({})`, use that Project's `defaultWorkspaceId`, then confirm the exact entry in `workspace_list({})` has `projects[].isCurrent: true` and `projects[].isDefaultWorkspace: true`. Use its real UUID. `isDefault` is the installation-wide Workspace flag, not Project ownership.

Never select the first Workspace result or an agent-owned Workspace (`kind: "agent"`) as the Flow source. If the source exists only outside the current Project's default Workspace, resolve the target Project with the operator before compiling. **Never use placeholders like `00000000-0000-0000-0000-000000000000`**.

### Step 3 — Read the source (BLOCKING)

If FLOW.md exists: `workspace_read_file`. If it doesn't yet exist: stop — you're at design time, route to `flowdown`.

**Read the FLOW.md sections that frame pre-flight per [[flow-build-chat]]** — the shape-agnostic read+resolve+record discipline:
- `## Description` — what the flow IS FOR (frames every gap-closing call).
- `## What This Process Needs` — the operator's DECLARED requirements (reconcile against the inventory in step 4).
- `## Setup` — operator-authored pre-flight instructions to YOU; execute in step 5.

This Step 3 then layers state-machine specifics (the defaultable/un-defaultable dependency split below) on top.

**Also read `REVIEW.md` in the same flow dir if it exists.** It holds the operator's
AUTHORITATIVE amendments — pre-flight dependency resolutions (e.g. *"the team" =
contact list `list_main`*) and corrections from earlier testing rounds. Anything it
resolves is already answered: don't re-ask it in step 5, and pass it to the
coordinator as a resolved input. The compiler honours `REVIEW.md` over `FLOW.md`.
See `planning/flow-review/`.

Enumerate every concrete dependency the artifact will need: external accounts (Gmail, Telegram, Zendesk, …), credentials, named business phrases, named contacts, schedules, recipients, automation toggles. Write the list as plain text — you'll walk it in step 5. **Split them (coordinator-stability Finding 2):** *defaultable* config/policy/source gaps can take a `bindings.json` default and proceed; *un-defaultable* recipient/roster gaps (which contact list, who is on the team) have no safe default and MUST be resolved with the operator here (or be already answered in `REVIEW.md`) — otherwise the compile will park asking. Record un-defaultable resolutions to `REVIEW.md` so they persist.

If the source has `## Entry Point`, the flow is direct-callable — surface this to the operator in plain English:

> *"Once compiled, this will be callable as `flow_runs_start('group-meeting-scheduler', { meetingTitle, durationMins, invitees, dateRange })`. You'll also be able to start it from the chat by name."*

Operator confirms the shape matches. If they wanted different args, fix in `flowdown` BEFORE proceeding.

### Step 4 — Inventory existing state (BLOCKING)

For each dependency from step 3, check in order:

1. source-adjacent `compilation-notes.md` (prior decisions)
2. `flow.providers.list({workspaceId})` (channels + external sources, also workspace `*` for channel adapters)
3. catalogue connection references with durable assignment or ready direct broker bindings for each active external integration
4. contacts directory via `flow.runtime.contacts.primary` / `flow.runtime.contacts.find` — primary operator in `list_main`, named contacts FLOW.md mentions, plus any list the flow is wired to (`bindings.listId` or `contactListId` Entry Point arg). For CRUD load [[contacts-manage]] — it has the batch-paste-and-add recipe (dedup, cohort-list suggestion, channel attachment). Read [[contacts-system]] first for the mental model.
5. skills FLOW.md references via `**RUN SKILL:**` — present in workspace skills dir or global catalogue?
6. existing flow config / accepted build manifest in this workspace
7. operator's prior instructions in this chat

Output a single "have X / missing Y" summary to yourself (not yet shown to operator).

### Step 5 — Close every gap, in this chat (BLOCKING)

| Gap | Action |
|---|---|
| **Missing connection** — provider/credential not set up | Run the catalogue connection or `provider-setup` ritual IN THIS CHAT. Don't defer to coordinator. |
| **Missing contact** — primary operator absent, or named contact missing | Load [[contacts-manage]] and use `contacts_manage` / `contact_lists_manage` IN THIS CHAT. For a batch, follow the "Batch add" recipe (parse, dedup against chosen list, surface collisions, confirm, write). If cohort is bounded (event/project/customer/campaign), suggest a new list per "Recommending a new list". |
| **Missing skill** — `RUN SKILL:` target not in catalogue | `skills_refresh`. If still missing, install (workspace skills dir). |
| **Operator choice** — business decision (which Gmail, what schedule, what threshold) | One `user_prompt` per gap. Plain English. Persist to `compilation-notes.md` BEFORE moving on, AND record durably in `REVIEW.md` (the layer the compiler honours on any future recompile). |
| **`## Setup` steps authored in FLOW.md** — operator's pre-flight to-do list (collect emails into a list, confirm a default, configure a credential, seed a data file) | Execute each WITH the operator per [[flow-build-chat]]: read the instruction, ask any answers it needs, take the actions you can. **Record every operator answer + action you took to `REVIEW.md`** before moving past it — same Piece 1 durability rule [[flowdown-revise]] enforces. For a binding change use `flow_patch({set, note})` (writes REVIEW.md automatically); otherwise append a one-line amendment directly. |

Don't proceed to step 6 with any gap open.

Not gaps (false positives — don't waste a round-trip):

- Outbound on a configured channel-message provider (`channel_send` uses it).
- `operator_notify` routes — already wired via contacts directory.
- Runtime read verbs (`rt.state.*`, `rt.contacts.*`) — see `flowdown-tools`.

### Step 6 — Lint the FLOW.md (BLOCKING)

`flowdown_lint({ path })`. Authoritative.

- `ok: true` → continue.
- `ok: false` → fix against reported errors (route to `flowdown` if structural), then re-lint. ONE call per re-lint, NOT three in parallel. **If a rule code in the output is unfamiliar OR a finding seems wrong for what the source actually does, load [[flowdown-lint]] first** — it carries the rule definitions, so you can judge whether the finding is correct or the linter has a bug before "fixing" the source against a phantom rule. (2026-05-26: a session burned several turns reverse-engineering two real linter bugs from source because the rules weren't in context.)
- Tool can't be invoked → stop, tell operator linter is unavailable. Don't show file as ready. Don't do a "manual structural pass".

`flowdown_lint` is a gateway tool, not a shell binary — no `flowdown lint`. Your prose read is not a substitute (it checks Y7, R2, R6, R7, K1, K2, C2 rules that prose-eye misses).

### Step 7 — Persist chat-side decisions to `compilation-notes.md`

`compilation-notes.md` is for per-flow durable facts (operator decisions, provider choices, contact wirings). `save_memory` is for cross-flow durable facts. Neither is for mid-task working notes — keep those in reasoning. See `flowdown` § "save_memory discipline".

Append (or create) `<flow-dir>/compilation-notes.md`:

```yaml
origin:
  chat_session_id: <session id, from runtime context>
  chat_url: https://<host>/chat/agent/<agentId>/<topic>/<sessionId>
  operator: <operator name or id>
  created_at: <ISO timestamp>

decisions:
  - <plain-English heading>: <operator's wording>

# Only if source has ## Entry Point
entry-point:
  example-call: <the > Example call: line, verbatim>
  args:
    - meetingTitle (string, required)
    - durationMins (number, default 60)
    - invitees (array, required)
```

This is the breadcrumb back to the design conversation. Three months from now, the next agent walks flow dir → `compilation-notes.md` → chat URL → full design context.

For new compiles, also persist:
- stable catalogue connection references with durable assignment or ready direct broker-binding choices (never echo descriptors, never log, never project secrets)
- provider settings at `trigger-providers/<name>/PROVIDER.md`

### Step 8 — Start the compile job

Two rules before starting the coordinator with `teammate`:

- **If you looped back to Step 5, re-run Step 4 inventory.** A fix in one place can change inventory (freshly-added skill flips a `RUN SKILL:` from missing to present; freshly-saved credential changes the check). Spawning against stale inventory ships the same doomed compile twice.
- **Recompile-after-setup-fix = REUSE the prior compile job.** Adding a missing skill, approving a broker binding, or wiring a provider does not change the flow design. Per "Spawning the compile job" below.

### Step 9 — Wait for coordinator, deliver in plain English

Translate `{status, buildId, ...}` into operator language. No `flow_build_...` ids; say what changed in their world.

### Step 10 — Hand into the testing phase (do not stop at "accepted")

An accepted build is the START of testing, not the finish. "It compiled" is not "it
does what the operator meant" — grounded decisions and real side effects still need
checking. After delivering the accepted build, **offer to test it with the operator**
on their real cases, and run that loop:

1. Run the flow on a real case (shape decides how — see `flow-router` → "Build
   includes a testing phase"). Confirm the DECISION and the SIDE EFFECT, not just
   that it ran.
2. Each correction the operator gives → write it to the flow's `REVIEW.md`.
3. Recompile (reuse the job per the rules above); the coordinator reads `REVIEW.md`,
   so the correction is applied and prior decisions aren't re-litigated — the
   operator's input is never wasted.
4. Repeat until the operator's real cases behave correctly, grounded.

See `planning/flow-review/` for the full loop (per-shape testing skills + the
cheaper revise/patch-on-existing-files path are the next build).

## Updating a built flow — route by change size (don't always full-compile)

When the operator wants to **change an already-built flow**, pick the smallest path
that fits — only a structural change needs a from-scratch compile:

| Change | Path |
|---|---|
| **Config value** — a list id, threshold, tone, timeout, data-source path (anything in `bindings.json`) | `flow_patch({workspaceId, flowName, set:{<key>:<value>}, note})` — re-accepts in seconds, no recompile, records it in `REVIEW.md`. |
| **Code-level** — a new branch, a fixed condition, a reworded hard-coded step, a new output field | Write the correction to `REVIEW.md`, then spawn ONE `flowdown-compiler` worker that loads **`flowdown-revise`** and edits the existing build in place (no coordinator, no plan/build split). |
| **Structural** — steps added/removed/reordered, trigger-kind change, the first `RUN SKILL`/`RUN FLOW` in a step, ask-schema shape change, template switch | Full compile — the coordinator path below. |

The code-level path is the cheap revise: the flow dir is self-contained (`plan.md` + `artifact.mjs` + `REVIEW.md` + `build-info.json` all co-located), so the revise worker edits what changed and re-accepts. Start one `flowdown-compiler` chat with `teammate(action:"start")`; its brief should tell it to load `flowdown-revise`, apply the correction in `flows/<flow>/REVIEW.md`, and re-accept. Easy attaches the authoritative sender route as typed metadata outside `message`, so never embed a callback or return session key in the brief. The worker replies to the incoming typed `fromSessionKey` and may copy the incoming `replyId` into cosmetic `replyTo`. `flowdown-revise` owns the contract + invariants. Do NOT route a revise through the compile coordinator.

## Spawning the compile job — fresh vs. reuse

Before spawning, check whether there's already an open compile job for this flow. If yes, decide reuse vs fresh by: *does this edit change the shape of the artifact?* If no → reuse and tell the operator. If yes → fresh, briefly say why.

A fresh job is not free:

- Spawns new coordinator + worker (~30-60s startup)
- Discards previous worker's warm context — template choice, `compilation-notes.md` decisions, sample-event reasoning, package selection
- Scatters audit trail across N jobs rather than "attempt N+1 of the same edit thread"

**Reuse for any small edit on an open job** — proactively suggest it. "Small" means: tweak that doesn't change artifact shape:

- Tightening a trigger filter (e.g. add a `TEST:` subject prefix gate)
- Adjusting a prompt's wording, greeting, signoff
- Renaming a healing note
- Fixing a typo or rephrasing prose
- Raising/lowering a numeric threshold
- Adding / removing a single skill name from a step that already had a `**RUN SKILL:**` reference
- **Recompile after setup fix** — installed a missing skill, connected a catalogue service, prepared a direct broker binding or wired a provider, and FLOW.md itself did not change. The previous coordinator's plan is still valid.

> "Small change — I'll reuse the existing compile job (id `<job-id>`) so we keep the worker's context. Recompiling now."

**Fresh job** when any of:

- Steps added/removed/reordered
- The first `**RUN SKILL:**` / `**RUN FLOW:**` / `**RUN JOB:**` reference in a step that previously had none
- Trigger source kind changes (cron → webhook, channel-message → poller)
- New `## Requires` entries of a different kind, or removal of declared requirements
- Ask schemas change shape (new oneOf branches, new required fields)
- Template choice changes (e.g. operator-approval → agent-classify)
- Previous job closed, errored, cancelled, or older than ~24h

> "This adds a new step + a `RUN SKILL` reference, so I need a fresh compile job — the worker has to re-plan the artifact shape."

When unsure, ask the operator — cheaper than burning a coordinator on a guess.

Slug for a fresh job must be unique (`job_create` rejects duplicates). Include flow name + a unique suffix:

```json
{
  "title": "Compile <flow name> Flow - <unique phrase>",
  "slug": "compile-flowdown-<flow-slug>-<unique-suffix>",
  "shortDescription": "Compile <flow name> into an accepted runnable Flowdown build.",
  "description": "<job brief — see below>",
  "members": [{
    "agentId": "flowdown-compiler",
    "role": "Flowdown compiler",
    "capabilities": [
      "Compile readable FLOW.md source into a maintainable runnable mini-app",
      "Smoke-test the artifact through flow.build and return the accepted build id"
    ]
  }],
  "autoRun": true,
  "strategy": "captain"
}
```

If `members` is rejected, retry without it and keep the requirement in the brief.

`job_create` sends this brief and starts the coordinator itself. Continue only when it returns `status: "accepted"`; an error means no compile work is running. Keep its deterministic coordinator `sessionKey` for progress checks.

Keep the coordinator's returned canonical `sessionKey`. Progress and results arrive through explicit teammate sends and coordinator lifecycle events; `replyId` is optional correlation only.

### A run ending is not a reply — verify before reacting

Never infer task completion from a worker's final assistant text or an internal run-end. A turn can stop before the task is complete, after an interruption, or while waiting for another queued input. Only an explicit teammate message or the task lifecycle event is communication back to the coordinator.

Before reacting (re-spawn, mark job done, tell operator "coordinator finished"):

```
job_status({jobId})
worker_list({jobId, includeTerminal: true})
// → check tasks[].status
//   - any 'claimed' or 'active' → false positive, keep waiting, DO NOT respawn
//   - all 'done'/'failed' → real, surface to operator
```

**Never start a replacement chat based on one run-end.** If verification shows the task is still claimed, or `worker_list` shows an active or uncertain worker, keep the existing canonical session key and wait or send a targeted follow-up to it. The same rule applies in `job-coordinator` and `flowdown-compile-coordinator`.

### Job brief

The chat's pre-flight resolves operator-facing gaps. It does NOT resolve the structural gates `flowdown-compile-coordinator` § "Decision gates" owns (webhook vs polling, stale-trigger cleanup, RUN SKILL → config.skills wiring, pre-flight ladder, acceptance review). Those are the coordinator's job. DO NOT tell the coordinator "pre-flight is done" or "skip Section 0".

```text
Compile the Flowdown source at <FLOW.md path> into an accepted runnable build.

Workspace id: <workspace id>
Flow path: <FLOW.md path>
Flow name: <flow name>

Chat pre-flight findings (INPUTS to coordinator's Section 0 — NOT a free pass to skip it):
- Catalogue connections verified by chat: <list stable connection references and requested capability/access, OR "none referenced">
- Direct broker bindings verified by chat: <list binding name, consumer and purpose, OR "none referenced">
- Contacts verified by chat: <list each contact id confirmed, OR "none referenced">
- Operator-choice answers from chat: <list operator decisions captured, OR "none">
- Pending operator-choice gaps: <list ambiguities, OR "none">

Coordinator instructions:
- Follow `flowdown-compile-coordinator`. Run § "Decision gates" (Section 0) IN FULL — it is your job, not the chat's. Chat findings are inputs; they DO NOT replace the Q&A. In particular:
    * Webhook vs polling decision is yours to make and write verbatim.
    * Stale trigger rows clean themselves: accepted builds auto-sync `flow_trigger_state` rows for the same workspace+flow, so the coordinator does NOT need to inspect or pre-clean them.
    * RUN SKILL refs → `config.skills` wiring is yours to specify. Artifact passes `config.skills` to `rt.callAgentText` / `rt.ask_agent` / `rt.ask_human` via `skills:` option; gateway auto-prepends SKILL.md bodies. No hand-rolled `skillPreamble` (deprecated).
- Dispatch two downstream task workers in order with `task_spawn_worker`, per `flowdown-compile-coordinator` § "Spawn 1" and § "Spawn 2":
    1. **Plan agent** — agentId "flowdown-compiler", loads `flowdown-compile-plan` (loads `flowdown-compiler-architect`), full discovery, writes `<basePath>/plan.md`, `task_complete`.
    2. **Compile worker** — agentId "flowdown-compiler", loads `flowdown-compiler-node`, reads `plan.md`, writes artifact + manifest + bindings, calls `flow_build`, `task_complete`.
  Between the two, run the verify-the-plan HARD GATE (plan.md exists, all sections present, no `awaiting_operator`). Do NOT collapse them into one worker.
- If an operator-choice gap surfaces, stop and report back to chat as a plain-English question.
- Resume gracefully when a worker looks stuck: read job_status and session_digest, check workspace for partial artifacts. Retry fresh only when you can name why the previous worker stopped.
- Run § "Acceptance review" AFTER worker returns {status: "accepted"}, BEFORE notifying chat. A green build is necessary but not sufficient.
- Notify originating chat with accepted build id, smoke run id, registered trigger subscriptions, and any provider follow-up.
```

## Telling the operator what's happening

Operator-language rules in `flowdown-compiler-system` § "Speak like a person, not a system". Three compile-lifecycle specifics:

**After starting — one short line:**
> Setting it up now — I'll let you know once it's running.

Don't live-narrate "doing the checks / starting the job / smoke-testing / registering triggers".

**When result comes back — say what's now true in their world.**

Right (success):
> Done — the daily check-in will run every weekday at 09:00, and Frank's replies will go into the daily log.

Wrong:
> Build accepted. Build ID: `flow_build_00m…`. Smoke run: `00moudc…`. Registered triggers: `weekday-start`, `timeout-sweep`, `frank-telegram-reply`.

Right (failure):
> Hit a snag while testing it — it tried to send a real Telegram message during the test instead of pretending. I'll fix that and try again. Want me to keep trying, or stop here?

Wrong:
> Smoke run rejected: artifact attempted external Telegram send during FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1. Retrying with stub.

## Constraints

- Never call old direct compile gateway methods, `job_run`, or `oc_cron` watchers for compile status.
- Never reuse a previous compile job for a structural change (new steps, new RUN SKILL/FLOW/JOB refs, schema shape changes, trigger-source changes, template switch). Small-edit reuse per the rules above.
- Never split into validate/accept/deliver tasks. One task: compile and accept. Smoke is the contract.
- Never set the compiler agent to `general` or `main`.
- Never inspect or write generated artifact internals from the operator chat.
