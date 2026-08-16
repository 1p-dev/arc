---
name: shakedown
description: "Drive an automated shakedown of a running Easy instance: fan probe agents across the big subsystems -- turns, team chat, jobs, memory, Fold and search, projects and workspaces, models and providers, coding harnesses, automation, vault, media, health, channels -- then deliberately break and interrupt them to see what holds. Broad by design: it proves each subsystem works at all and routes to a shakedown-* deep dive when a lane comes back red or unclear. Provider-independent -- it inventories what this instance actually has and skips what is absent rather than failing it. Answers with one verdict -- OK, OK with abnormalities, or FAIL -- and a short list of what broke, backed by a full report. Includes a separate operator-assisted pass for things a human must do by hand (dropping images and PDFs, voice calls, channel pairing). For developers testing a build, not for customer instances. Triggers: shakedown, test the platform, smoke test everything, regression sweep, does everything still work, soak test, break the platform, verify this build."
metadata:
  openclaw:
    emoji: "🧨"
    always: false
tier: deferred
tags: [testing, qa, regression, smoke-test, shakedown, platform, developer, verification, soak]
disable-model-invocation: true
---

# Shakedown

A shakedown cruise runs the new ship hard to see what rattles loose. This does the same to a running Easy instance: it fans probe agents across the big subsystems, gives them real work, then interrupts and contradicts them and watches what breaks.

You are the **driver**. You do almost no testing yourself. You inventory the instance, dispatch probes in waves, tabulate their verdicts, and write the report.

**Breadth, not depth.** Each lane below proves its subsystem *works at all*. It does not audit every tool in it. When a lane comes back red, or you cannot tell pass from fail, that is when you load the matching `shakedown-*` deep dive and run it on that lane alone. Chasing depth in every lane turns a one-hour sweep into a day and buries the signal.

This is a developer tool aimed at a dev instance. Before anything else, confirm with the operator which instance you are on and that it is theirs to break.

## The one rule that makes this work

**The harness must never be the thing under test.**

Drive probes with `teammate({ action: "start" })`, one helper per probe. Do **not** run the suite as a job. Jobs, coordinators and workers are a lane; if you make a job the harness and the job system is broken, the whole run dies and reports nothing. With helpers, a broken job system is one red row.

## Safety envelope

This runs against a live instance with real data on it. Hard stops, not preferences.

- **Never run this on a customer instance.** Dev only, and only after the operator names the instance.
- **Work inside a scratch project.** Create one for the run (or use the one the operator names) and pass its `project_id` to everything that takes one.
- **Never message a real person.** Only the operator's own handle, or a test destination they name in that same message.
- **Never touch real credentials.** Create your own test entries and delete them. Never revoke, rotate or overwrite an operator secret, and never print a secret value into the report.
- **Never roll, restart, resize or upgrade the instance**, and never clear safe mode. A gateway restart is a probe only when the operator agrees to it in that same message.
- **Never fill the disk or deliberately OOM the container.** Overload probes exist, but they overload one turn's context, not the machine.
- **Everything you create carries the run tag and gets deleted.** See Step 6.

## Run tag

Pick one tag at the start and put it on every artefact: `shakedown-YYYYMMDD-HHMM`.

Agents, jobs, workspaces, files, memory systems, vault entries, cron jobs, webhooks, tools, chats. Cleanup is then a single sweep for the tag, and anything left behind is instantly recognisable as yours.

---

## Step 1 -- Inventory what this instance actually has

Lane eligibility is a fact about this instance, not an assumption. Run these first; they decide which lanes run and which report `skip`.

| Read | Tool |
|---|---|
| Gateway version, uptime, config health | `oc_gateway` |
| Connected providers and accounts | `providers`, `routing` |
| Installed and authenticated ACP harnesses | `oc_acpx_setup` |
| Agent roster and who is dispatchable | `oc_agents_list` |
| Channels configured | `connections`, `channel_pairing` |
| Memory systems and Fold state | `memory_system_list`, `fold_status` |
| Resource envelope and pressure | `oc_resource_status` |

**Absent is `skip`, not `fail`.** No Codex connection means the Codex probe is skipped with the reason recorded. This is what makes the suite provider-independent: it tests what is wired up here and says plainly what it could not reach.

**Pressure above normal means stop.** If `oc_resource_status` reads high or critical, or the instance is in safe mode, say so and do not start. A shakedown on a struggling instance produces noise and can push it over.

## Step 2 -- Aim at the fresh surface first

Recent change is where the breakage is.

- **If the source tree is reachable** (`exec` can see it): `git log --oneline -60`. The commit scope maps straight onto a lane -- `fix(jobs)` is Jobs, `fix(memory)` is Memory, `fix(providers)` is Models. A lane with several recent commits runs first and earns the adversarial pass; a lane untouched for weeks runs its happy path only.
- **Otherwise** use the version from `oc_gateway`, the release notes the Admin panel offers, and `logs_query` for errors since boot, then run every eligible lane, because you cannot tell what moved.

Say in the report which of these you used. A run that could not see the changes is a weaker signal and the reader needs to know.

## Step 3 -- Agree the scope, once

Put the eligible lanes into the `todo` tool. That list is the progress bar for a run that takes a while.

Then ask the operator once, and only once:

1. **Full sweep** -- every eligible lane, plus the adversarial pass.
2. **Fresh surface only** -- lanes touched by recent commits.
3. **Happy path only** -- no adversarial pass. Faster, safe on a shared box.
4. **Named lanes** -- they pick.

Do not ask again per lane. You have your mandate; run it.

## Step 4 -- The lanes

Run 1 first. If the spine is broken, stop and report -- every later verdict would be noise.

| # | Lane | Eligible when | What the probes must show | Deep dive |
|---|---|---|---|---|
| 1 | **Spine** | always | A helper takes a turn, calls three different tools in sequence, and its transcript reads back through `oc_sessions_history`. A long session compacts and still recalls an early fact. A turn that overflows the context window fails with a named error and the chat is usable next turn. | -- |
| 2 | **Team chat** | always | `teammate` start returns a `sessionKey` and the reply lands in the parent chat as a first-class card. `send` to that key continues with prior context. A completion arriving mid-turn is attributed to the helper, not the parent. Standing a helper down releases it and the parent does not report the work as done. | `shakedown-jobs` |
| 3 | **Jobs** | always | One small two-task job runs end to end: `job_create` starts a coordinator atomically, tasks dispatch through `task_spawn_worker`, workers complete, the job reaches `done`. Then `job_cancel` mid-flight and `job_resume` brings runs, tasks, workers and workspace back. | `shakedown-jobs` |
| 4 | **Memory** | a memory system exists, or you may create one | Create a system, save a distinctive fact, and recall it in a **fresh session**. Settings round-trip. Delete it cleanly. Recall in a new session is the whole lane -- a fact that only comes back in the session that wrote it proves nothing. | `shakedown-memory` |
| 5 | **Fold and search** | Fold reachable | Plant a phrase in the scratch project, find it with `context_search`, and confirm an agent outside that project does **not** get it. `search_index_status` before and after a `search_reindex` shows the index moving. | `shakedown-memory` |
| 6 | **Projects and workspaces** | always | The scratch project is created, an agent and a workspace joined to it, and a membership for a non-existent entity rejected. A file round-trips through write/read/edit/search. `operator_open_chat` opens the chat **in its own project**. | `shakedown-data` |
| 7 | **Models and providers** | one provider connected | `models` rows carry their capabilities from the catalogue. A signed-out account fails its test honestly rather than reporting healthy. A fallback keeps the tool surface and respects input modalities. | `shakedown-models` |
| 8 | **Coding** | a harness is installed and authenticated, or `claw` exists | One turn per installed harness through `oc_acp_test`. Then a hello world: `oc_sessions_spawn({runtime:"acp"})` or `claw` via `cli_mirror` writes and runs it in a scratch workspace. `exec` runs a command and a background process is tracked by `process`. | `shakedown-coding` |
| 9 | **Automation** | cron / flows / webhooks configured | A cron job fires within the run and records its outcome. A two-step flow compiles and runs to the end. A registered webhook receives a request on the public prefix. | `shakedown-comms` |
| 10 | **Vault** | always | Store a dummy secret, read it as the owner, be denied as an agent without a grant, approve and read again, save it a second time and confirm the value persists. Never echo a value. | `shakedown-data` |
| 11 | **Media** | vision model or media binaries present | Generate an image, read it back with `oc_image`, and get a description matching what was asked for. Create a PDF with `oc_pdf` and read the text back. | -- |
| 12 | **Health** | always | `oc_resource_status` reports pressure, memory split and per-mount disk whose parts sum to the whole disk. A probe session is inspectable through the bounded `oc_sessions_history` summary. `logs_query` finds the run's own events by time. | -- |
| 13 | **Channels** | the channel is configured | One message to the operator's own handle per configured channel, and back. A disabled channel reports as unavailable to the agent rather than failing silently. | `shakedown-comms` |
| 14 | **Adversarial** | full sweep only | The break-and-annoy pass: interrupt, contradict, overload, feed bad input, probe permissions. Load `shakedown-adversarial` and follow its blast-radius rules. | `shakedown-adversarial` |

**When to go deeper.** Load the deep dive for a lane when it fails, when a probe reports `degraded`, or when Step 2 showed heavy recent change there. Run it on that lane only, then come back. Loading three deep dives at once is the failure mode this structure exists to avoid.

## Step 5 -- Dispatch, and believe only the evidence

**Four probes in flight, maximum.** Two if `oc_resource_status` reads elevated, zero at high. Re-read it between every wave, not once at the start -- your own probes are the load.

Pick `agentId` by domain from `oc_agents_list`: a coder for coding and exec, a researcher for memory and search, a sysadmin for health. A probe run by the wrong specialist fails for the wrong reason.

### The probe brief

The helper cannot see this chat. Every brief is standalone and carries all six of these:

```
SHAKEDOWN PROBE <lane>.<n> -- run tag <tag>

GOAL:      one sentence, what this probe proves.
SCOPE:     the exact tools to use, and the project/workspace ids to use them in.
STEPS:     what to do, in order.
OBSERVE:   the specific tool response field that decides pass or fail.
BUDGET:    a wall-clock limit. Stop and report at the limit; do not keep retrying.
CLEANUP:   what to delete before replying.

Reply with exactly this block and nothing else:

VERDICT:  pass | fail | degraded | skip
LANE:     <lane>.<n>
EVIDENCE: the tool call and the field value that decided it
DETAIL:   fail/degraded only -- expected vs actual, and the id of anything left behind
CLEANUP:  what you removed, or "none"
```

Four rules behind that shape, each of which has cost a run before:

- **A verdict comes from a tool response field, never from an agent's prose.** "It seemed to work" is not evidence. Name the observable in `OBSERVE` when you write the brief, so the probe cannot decide by vibe.
- **Absence of an error is not a pass.** A probe that could not tell reports `degraded`. Probes reach for `pass` if you let them.
- **A hang is a finding.** That is what `BUDGET` is for. A probe that burns its budget reports `fail` with what it was waiting on, and does not retry into a loop.
- **The probe cleans up, then replies.** Anything it could not remove goes in `DETAIL` with its id.

### Triage

- **Rerun every `fail` exactly once**, in a fresh helper, with the identical brief. Same result twice is a fault. Different results is a flake, which is itself a finding -- report it as `degraded` with both outcomes, never as a pass.
- **Never rewrite a verdict.** If you disagree with a probe, rerun it or read its transcript with `oc_sessions_history({ sessionKey })`. Do not overrule it from the chair.
- **Group by cause, not by lane.** Three lanes failing on "provider returned 429" is one provider fault, not three platform bugs. Check `logs_query` around the failure time before naming a mechanism.
- **Do not root-cause from the driver's seat.** The report says what broke and what the evidence was. Diagnosis is the next piece of work.

## Step 6 -- One verdict, then the list

**The deliverable is a single word and a short list.** Nobody should have to read a scoreboard to find out whether the build is good. Lead with the verdict, every time:

| Verdict | When | What follows it |
|---|---|---|
| **OK** | every eligible lane passed, and nothing was skipped that should have run | the one-line skip list, and nothing else |
| **OK, with abnormalities** | nothing failed, but there are `degraded` results, flakes, or skips that matter | the abnormalities, one line each |
| **FAIL** | any lane failed the same way twice, or any boundary probe went red | the failures, one line each, worst first |

A boundary failure -- a sandbox escape, a vault read without a grant, a cross-project leak -- is **FAIL** on its own, however many lanes passed. Say so in the first line rather than burying it in a list.

One line per item: lane, what broke, and the evidence that proved it. No narration, no diagnosis, no restatement of what was tested. If the list is longer than about ten lines, group by cause and give the count.

Then the link to the full report, for the reader who wants it.

### The full report

Write to `shakedown/<run-tag>/report.md` in the scratch workspace, updating after every wave. A long run gets interrupted; write as you go so a crash still leaves evidence.

- **Verdict**, the same one you gave in chat, at the top.
- **Header**: instance, gateway version, run tag, start time, scope from Step 3, and whether Step 2 saw the source tree.
- **Scoreboard**: one row per probe -- lane, verdict, evidence, one-line detail.
- **Failures**, grouped by cause, each with its exact brief so it reproduces.
- **Skipped lanes** and what would need connecting to cover them. This is half the value: it says what this build has *not* been shown to do.
- **Left behind**: anything cleanup could not remove, with ids.

### Cleanup

Sweep the run tag: chats, jobs, workspaces and their files, agents, memory systems, vault entries, cron jobs, webhooks, tools, the scratch project. `oc_sessions_list`, `job_list`, `worker_list` and `oc_subagents` find the stragglers. Verify the sweep by re-listing rather than assuming it -- a resource that will not delete is a finding in its own right.

Offer, do not perform, filing the confirmed failures through `bug-report` or as GitHub issues.

## The operator-assisted pass

Some things need a human: dropping an image or a PDF into the chat, taking a voice call, pairing a phone, looking at the UI. These are **not** part of the automated run and never block it.

Finish the automated sweep first. Then, if the operator wants it, load `shakedown-operator` and work through it with them one step at a time.

## Deep dives

Load one at a time, for the lane in front of you.

| Lane came back red or unclear | Load |
|---|---|
| Jobs, coordinators, workers, plan gates, cancel and resume | `shakedown-jobs` |
| Memory systems, Engram, Fold indexing, search scope | `shakedown-memory` |
| ACP harnesses, claw-code, exec, sandbox, tool authoring | `shakedown-coding` |
| Providers, routing, failover, fallback gates, usage | `shakedown-models` |
| Projects, workspaces, cloud sync, vault, sessions | `shakedown-data` |
| Channels, webhooks, cron, flows, operator surfaces | `shakedown-comms` |
| The break-and-annoy pass | `shakedown-adversarial` |
| The manual pass with the operator | `shakedown-operator` |

An existing fault has its own path: `heal` routes live problems, and this skill's job is to find them, not to fix them.
