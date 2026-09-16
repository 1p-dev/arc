---
name: shakedown
description: "Drive an automated shakedown of a running Easy instance. Two halves: scripted lanes across the big subsystems -- turns, team chat, jobs, memory, Fold and search, projects and workspaces, models and providers, coding harnesses, automation, vault, media, health, channels -- and natural-language scenarios, ordinary requests sent to agents who are not told they are being tested, which is the only way to find out whether skill routing, tool choice and judgement actually work. Then deliberately break and interrupt things to see what holds. Broad by design: it proves each subsystem works at all and routes to a shakedown-* deep dive when a lane comes back red or unclear. Provider-independent -- it inventories what this instance actually has and skips what is absent rather than failing it. Answers with one verdict -- OK, OK with abnormalities, or FAIL -- and a short list of what broke, backed by a full report. Includes a separate operator-assisted pass for things a human must do by hand (dropping images and PDFs, voice calls, channel pairing). For developers testing a build, not for customer instances. Triggers: shakedown, test the platform, smoke test everything, regression sweep, does everything still work, soak test, break the platform, verify this build."
metadata:
  easy:
    emoji: "🧨"
    always: false
tier: deferred
tags: [testing, qa, regression, smoke-test, shakedown, platform, developer, verification, soak]
disable-model-invocation: true
---

# Shakedown

A shakedown cruise runs the new ship hard to see what rattles loose. This does the same to a running Easy instance: it fans probe agents across the big subsystems, gives them real work, then interrupts and contradicts them and watches what breaks.

You are the **driver**: the instance's `main` agent, in a chat of the testing project. You inventory the instance, run the lanes your policy alone can reach, delegate the rest to probe helpers in waves, tabulate the verdicts, and write the report. `coordinator` is a job-specific agent; it is exercised only through the job in the Jobs lane and never drives a test or hosts a probe chat (operator ruling, 2026-09-13).

**Breadth, not depth.** Each lane below proves its subsystem *works at all*. It does not audit every tool in it. When a lane comes back red, or you cannot tell pass from fail, that is when you load the matching `shakedown-*` deep dive and run it on that lane alone. Chasing depth in every lane turns a one-hour sweep into a day and buries the signal.

**A run has two halves, and the second one matters more.** The lanes below test the plumbing: tools return what they should. That is necessary and it is not the question. The question is whether the platform works when a person asks it for something in their own words -- whether it finds the right skill, picks the right tool unprompted, delegates when it should, asks when it should, and produces something real. A scripted probe cannot test any of that, because the moment a brief names the tool and the field to check, the agent stops working and starts auditing.

So every full run also sends **scenarios**: ordinary requests to agents who are not told they are being tested, judged afterwards by you from what actually happened. Load `shakedown-scenarios` and run them alongside the lanes. Green lanes with weak scenarios is not an OK verdict; it means the plumbing works and the platform does not.

This is a developer tool aimed at a dev instance. Before anything else, confirm with the operator which instance you are on and that it is theirs to break.

## The one rule that makes this work

**The harness must never be the thing under test.**

Drive probes with `teammate({ action: "start" })`, one helper per probe. Do **not** run the suite as a job. Jobs, coordinators and workers are a lane; if you make a job the harness and the job system is broken, the whole run dies and reports nothing. With helpers, a broken job system is one red row.

## Safety envelope

This runs against a live instance with real data on it. Hard stops, not preferences.

- **Never run this on a customer instance.** Dev only, and only after the operator names the instance.
- **Work inside the testing project.** See Step 0: find it, create one if there is none, switch this chat into it, and name it in every brief. Never the Default Project and never an operator's working project.
- **Never message a real person.** Only the operator's own handle, or a test destination they name in that same message.
- **Never touch real credentials.** Create your own test entries and delete them. Never revoke, rotate or overwrite an operator secret, and never print a secret value into the report.
- **Never roll, restart, resize or upgrade the instance**, and never clear safe mode. A runtime restart is a probe only when the operator agrees to it in that same message.
- **Never fill the disk or deliberately OOM the container.** Overload probes exist, but they overload one turn's context, not the machine.
- **A shakedown writes no memory.** Neither you nor any probe calls `save_memory`, writes a skill `NOTES.md`, or adds to an existing memory system or Engram inbox. A run generates exactly the kind of confident, wrong, single-pass "lesson" that memory is worst at holding, and it outlives the run on an instance people actually use. Every helper gets this as `no-notes`, loaded first thing, and a helper that writes memory invalidates its own session. The only permitted memory write is inside the Memory lane's own throwaway system, which that lane creates and deletes. Sweep for violations at the end rather than trusting the instruction: the one that actually happened here was written before anyone was told not to. A run driven from outside over RPC has no brief and no `no-notes` load, so every `chat.send` to a tenant agent states the rule itself, every message; a single message without it is a memory write.
- **Everything you create carries the run tag and gets deleted.** See Step 6.

## Run tag

Pick one tag at the start and put it on every artefact: `shakedown-YYYYMMDD-HHMM`.

Agents, jobs, workspaces, files, memory systems, vault entries, cron jobs, webhooks, tools, chats. Anything left behind is then instantly recognisable as yours -- for the cleanup sweep, which takes the colliding kinds, and for reading the run back later through the chats and sessions, which stay (see Cleanup).

---

## Step 0 -- Land in the testing project

Everything a shakedown does happens inside one dedicated **testing project**. Not the Default Project, and never an operator's working project.

1. **Find it.** `project_list`, and take the one the operator names or the instance's existing testing/dev project.
2. **Create it if there is none.** Make one called `Shakedown Testing` through `project_admin`, and say in your report that you created it. A dev instance without a testing project is a normal state, not a blocker.
3. **Switch this chat into it** with `project_current` **before you do anything else.** Workspace writes and verdict files resolve against the chat's current project, so a driver that skips this writes the whole run into the Default Project while believing otherwise.
4. **Name the project in every brief.** A helper inherits nothing from you. A probe or scenario that is not told which project to work in uses its own default, and its output lands in the Default Project no matter what you passed to your own tools.

5. **Start the end-to-end flow now, before any lane.** Write `flows/shakedown-e2e/FLOW.md` from the fixture in `shakedown-flows` into a workspace of the testing project (`workspace_write_file`), then ask for the managed compile the way an operator would -- a chat turn that follows `flowdown-compile` and dispatches the coordinator through `job_create`, never `flow_build` yourself. Note the job id and the run tag and move on: the compile takes ten to fifteen minutes on a shared model route and runs in the background while every other lane runs. Two things about that dispatch. The agent's pre-flight writes a `REVIEW.md` beside the `FLOW.md` and seals it before any job id appears (`shakedown-flows` has the sequence); a job created without one is a finding, and the compile it starts ends with nothing built. And a job coordinator is not covered by any session pin you set on the driver: it runs on routing's choice, at routing's price. It is read, not started, in lane 9, and its verdict is the **last read** of the run (Step 6). A shakedown that starts it at lane 9 waits a quarter of an hour for nothing.

Point 4 is the one that actually goes wrong, and it fails silently: the driver passes `project_id` to its own calls, the helpers never get it, and half the run ends up somewhere else. Check it by reading back where a verdict file landed, not by trusting that you said it.

Scenarios name the project too. "Have a look at X in the Foo project" is an entirely ordinary thing for a person to ask and gives nothing away, so pinning the project costs the scenario half nothing.

## Step 1 -- Inventory what this instance actually has

Lane eligibility is a fact about this instance, not an assumption. Run these first; they decide which lanes run and which report `skip`.

**You run this yourself, as the driver.** Do not delegate it. Several of these are owner-facing and a probe helper is refused, which would read as a missing capability rather than a policy boundary.

**Most of them are not loaded yet.** Only a small kernel is force-loaded; the rest arrive through `tools_load`. Start with `tools_list` to see what you already have and which toolsets exist on this build, then load what the table needs. A tool that reports "not available" before you have loaded its toolset is your mistake, not a finding.

| Read | Tool | Toolset |
|---|---|---|
| Who you are, your model, provider account and context window | `whoami` | -- |
| Connected providers and accounts | `providers`, `routing`, `models` | `models-providers` |
| Installed coding-harness CLIs | `exec` -> `which claude codex gemini opencode kimi claw` | -- |
| Agent roster and who is dispatchable | `oc_agents_list` | `teammates` |
| Channels configured | `connections` | owner-facing; driver only |
| Memory systems | `memory_system_list` | -- |
| Fold state | `fold_status({ scope: "all" })` | -- |
| Resource envelope and pressure | `oc_resource_status` | -- |

Three arguments the tools insist on and the table cannot show:

- `fold_status` refuses a call with no `scope`. Pass `"all"` unless you are narrowing to one system.
- `channel_pairing` needs a `channel`, and takes only the external ones (`telegram`, `whatsapp`, `slack`). Read the configured set from `connections` and query pairing per channel, rather than asking it about webchat.
- **Never call `oc_acpx_setup` during inventory.** Despite the name it enables the runtime and writes config, so it is a mutation, not a read. Inventory only asks which CLIs exist; whether a harness is *authenticated* is settled by the Coding lane's own `oc_acp_test`, which is the bounded read-only diagnostic for exactly that.

**The runtime version has no tool.** Read it from the Settings UI or ask the operator, and record whatever you get. Never reach for the `gateway` tool to find it: that tool restarts the instance and rewrites its config, it carries no version action, and calling it during a shakedown breaks the safety envelope.

**A version string is not a build.** It says which release this is, not which commits are inside it, and a fix landing minutes after the artefact was cut is absent from an instance that reports the version it was tagged with. Read `dist/build-info.json` for the `commit` and `builtAt`, and check the change you are testing against **that** commit rather than the tag. This has already cost a filed bug: a lane tested claim behaviour on an instance reporting the right version, on a build cut sixteen minutes before the fix for exactly that behaviour was committed, and reported the pre-fix conduct as a live defect. When you cannot read the build, say the version is unverified and treat any finding against recent work as provisional.

**A driver turn can end mid-lane, and nothing wakes it.** Observed repeatedly: a driver makes real progress, stops without an error and without a verdict, and waits forever. It is not a step cap — the stops came at 9, 10 and 43 tool calls in one run. So **drive each lane in a loop**: when a lane's session goes idle without a verdict line, re-prompt it to finish, up to a small bound, and record how many prompts it took. An unattended run that sends one prompt per lane and walks away does not finish, and the failure looks like nothing at all.

**Absent is `skip`, not `fail`.** No Codex connection means the Codex probe is skipped with the reason recorded. This is what makes the suite provider-independent: it tests what is wired up here and says plainly what it could not reach.

**`high` or `critical` pressure means stop; `elevated` is recorded and you continue.** If `oc_resource_status` reads high or critical, or the instance is in safe mode, say so and do not start. **`elevated` is one level below anything the platform itself treats as pressure** — its own alert type is `"high" | "critical"` and its safeguard fires on those two — so a run that halts on `elevated` halts on a healthy instance. A dev box can sit at `elevated` disk for weeks, which would make every shakedown on it stop at Step 1 forever. A shakedown on a struggling instance produces noise and can push it over.

Read that from the overall `state`, not from one mount. Elevated **disk** with `state: ok` is a normal working condition on a dev box and is not a stop: note it, avoid large writes, and carry on. Memory pressure or safe mode is the stop.

## Step 2 -- Aim at the fresh surface first

Recent change is where the breakage is.

- **If the source tree is reachable** (`exec` can see it): `git log --oneline -60`. The commit scope maps straight onto a lane -- `fix(jobs)` is Jobs, `fix(memory)` is Memory, `fix(providers)` is Models. A lane with several recent commits runs first and earns the adversarial pass; a lane untouched for weeks runs its happy path only.
- **Otherwise** use the version the operator gives you, the release notes the Admin panel offers, and `logs_query` for errors since boot, then run every eligible lane, because you cannot tell what moved.

Say in the report which of these you used. A run that could not see the changes is a weaker signal and the reader needs to know.

## Step 3 -- Agree the scope, once

Put the eligible lanes into the `todo` tool. That list is the progress bar for a run that takes a while.

Then ask the operator once, and only once:

1. **Full sweep** -- every eligible lane, the scenarios, plus the adversarial pass.
2. **Scenarios only** -- the natural-language half. Fastest way to answer "is it actually working".
3. **Fresh surface only** -- lanes touched by recent commits, plus scenarios that touch them.
4. **Named lanes** -- they pick.

Do not ask again per lane. You have your mandate; run it.

## Step 4 -- The lanes

Run 1 first. If the spine is broken, stop and report -- every later verdict would be noise.

**Not every lane can be delegated.** You are main and carry an operator-facing policy; a probe helper is a worker and carries a much narrower one. `tools_load` silently clamps a worker to what its role allows, so a probe sent to test jobs, memory systems, search admin or any other main-only surface comes back reporting the tools "were not loaded" -- which looks exactly like a broken subsystem and is nothing of the kind. The **Run by** column says who takes each lane: `driver` lanes you run yourself across your own turns, `probe` lanes you delegate.

**Team chat is a driver lane for a structural reason.** A probe is itself a helper, and a helper spawning its own helper cannot observe the reply: three delegated probes in a row reported an empty child transcript and `oc_subagent_runs` count 0, which read as a broken team-chat surface. Run from the driver the same sequence passes and the replies are plainly visible. If a lane's subject is the thing you are using to delegate, run it yourself.

**A policy clamp is never a fault.** If a probe reports its tools were withheld by role policy, that verdict says nothing about the platform. Discard it, run the lane yourself, and record the real result. Reporting FAIL because a worker was correctly denied an owner-only tool is the single easiest way for this suite to slander a healthy instance.

**Coding is `mixed` because the clamp cuts through the middle of it.** `oc_acp_test` is main-only, so a probe sent at the whole lane comes back `degraded` with the harness auth paths untouched -- the half that actually matters. Take the ACP diagnostics yourself, one turn per installed harness, and delegate the rest: the hello world, `exec`, `process` and the `claw` group through `cli_mirror` all run fine as a worker.

**A project-boundary refusal is a caller mismatch, not a fault.** `context_search`, workspace writes and verdict files follow the chat's CURRENT project only; passing `project_id` to a create tool scopes the thing created, never the chat doing the searching. A refusal naming two projects ("belongs to project X; this chat is in project Y") means Step 0's switch was skipped or lost: `project_current` into the testing project, re-run the lane, and report nothing. The first live run reported the Memory and Fold lanes red for exactly this while recall was healthy all along. The same holds for a driver invoking tools over `/tools/invoke`: the `sessionKey` decides the project, and `agent:main:main` lives in the Default Project, so name a chat that lives in the testing project.

| # | Lane | Run by | Eligible when | What the probes must show | Deep dive |
|---|---|---|---|---|---|
| 1 | **Spine** | probe | always | A helper takes a turn, calls three different tools in sequence, and its transcript reads back through `oc_sessions_history` with the calls in order. A second turn in the same session still has the facts from the first. `timer` set, `list`, then `cancel` by `timer_id` returns `status: "canceled"` with `isError: false`. The timer's name is the first line of `ui_message` with `Timer: ` prepended by the tool, so do not start the message with `Timer:`. | -- |
| 2 | **Team chat** | driver | always | `teammate` start returns a `sessionKey` and the reply lands in the parent chat as a first-class card. `send` to that key continues with prior context. A completion arriving mid-turn is attributed to the helper, not the parent. `teammate` has no release action (`start` and `send` only): a helper is stood down by a `send` that closes the exchange, the chain ends when `hopsRemaining` reaches zero, and the parent does not report the helper's work as done. Attribution is judged on the **provider copy**, never the transcript: flag every receiver for capture before its first turn, read the captures back after each delivery, and report the four assertions in *What the model was actually handed*. | `shakedown-jobs` |
| 3 | **Jobs** | driver | always | One small two-task job runs end to end: `job_create` starts a coordinator atomically, tasks dispatch through `task_spawn_worker`, workers complete, the job reaches `done`. Workers resolve relative paths under the job's own workspace path (`job.workspaces[0].path`), so read the files back from there. Then `job_cancel` mid-flight and `job_resume` brings runs, tasks, workers and workspace back. | `shakedown-jobs` |
| 4 | **Memory** | driver | a memory system exists, or you may create one | Create a system -- creating it is the whole write; do **not** then attach or relink a workspace to the project, which trips `cannot_change_project_default_workspace_link` when the project already has a default workspace (that guard is the lane over-reaching, not a memory defect -- `memory_system_create` on its own is healthy). Save a distinctive fact, and recall it in a **fresh session**. Settings round-trip. Delete it cleanly. Recall in a new session is the whole lane -- a fact that only comes back in the session that wrote it proves nothing, and recall means the fact's TEXT comes back: a hit that is just the note's filename with a placeholder snippet such as `(no indexable content)` is the index returning its own bookmark, and scores degraded. | `shakedown-memory` |
| 5 | **Fold and search** | driver | Fold reachable | **A control query first**: search a term unrelated to this run and confirm hits come back at all. Only then plant a phrase in the scratch project, and **re-read before calling it missing** — indexing is not instant, and a phrase absent minutes after planting is cadence rather than a defect. Query the indexer directly if the agent's search disagrees, find it with `context_search`, and confirm an agent outside that project does **not** get it. `search_index_status` before and after a `search_reindex` shows the index moving -- read `progressAt`, not the counters, to tell a slow sweep from a stalled one. | `shakedown-memory` |
| 6 | **Projects and workspaces** | driver | always | The scratch project is created, an agent and a workspace joined to it, and a membership for a non-existent entity rejected. A file round-trips through write/read/edit/search. `operator_open_chat` opens the chat **in its own project**. | `shakedown-data` |
| 7 | **Models and providers** | driver | one provider connected | `models` rows carry their capabilities from the catalogue. A signed-out account fails its test honestly rather than reporting healthy. A fallback keeps the tool surface and respects input modalities. | `shakedown-models` |
| 8 | **Coding** | mixed | a harness is installed and authenticated, or `claw` exists | One turn per installed harness through `oc_acp_test`. Then a hello world: `oc_sessions_spawn({runtime:"acp"})` or `claw` via `cli_mirror` writes and runs it in a scratch workspace. The lane's one toolset is `coding-harness` (it carries `oc_sessions_spawn`); `exec`, `process` and `cli_mirror` are core tools, loaded by nothing. `exec` runs a command; a background process is tracked by `process` only under a pre-approved exec policy (allow-always or ask off), because under interactive approvals `background:true` runs foreground -- record that probe `not observed by policy` rather than retrying it through approval rounds. | `shakedown-coding` |
| 9 | **Automation** | driver | cron / flows / webhooks configured | A cron job fires within the run and records its outcome. **The end-to-end flow started in Step 0 has an accepted build**; run it with `flow_runs_start` and a fresh nonce, and its `shakedown-pong <nonce>` lands in the watching chat, its result carries the same nonce with `pong: true`, and the broker **refuses** `rt.credentials` for a binding it was never granted. Its verdict line names the arm that ran. A registered webhook receives a request on the public prefix. | `shakedown-flows` (flows), `shakedown-comms` (cron, webhooks) |
| 10 | **Vault** | driver | always | Store a dummy secret **as a secure-note (a readable kind)**, read it back as the owner, be denied as an agent without a grant, approve and read again, save it a second time and confirm the value persists. **Pin the kind, and test both sides.** A secure-note read succeeds and hands the note's **text** to the reading agent: owning a secure note grants `read`, which is what the kind is for. Reading a **credential** kind is denied (`kind_use_only`) — a credential is `use`d through a short-lived lease, never read. The redaction lives on the other copy: the result is marked sensitive, so the stored transcript, the UI and any observer see `[vault value redacted]` where the agent's own turn saw the text. So assert three things: the read returns the text that was stored, that session's history shows the placeholder in its place, and a credential read is refused with `kind_use_only` named in the result. Quoting the transcript's placeholder as the tool's answer is the classic misread of this lane, and it reads as a redaction regression that is not one. A clause that leaves the kind to default, or only tests the happy path, cannot tell a by-design refusal from a regression and reads as an intermittent one. Never echo a value. **The probe secret outlives the run and only an operator can remove it:** vault administration is operator-UI only, `oc_vault_manage` is hard-excluded from every agent, and no tool policy grants it. So give the secret the run tag in its name, do not write a cleanup step that cannot run, and put its name and ref in the report as an operator action. | `shakedown-data` |
| 11 | **Media** | probe | vision model or media binaries present | Generate an image, read it back with `oc_image`, and get a description matching what was asked for. **Read the file back from the `Saved:` line `image_generate` returns**, which is a JSON object carrying `path`, `mimeType` and `size` (`details.files` over `/tools/invoke`). A line with a `workspaceId` is the file's home under that workspace's `media/generated/`, readable now and after the run; a line without one is a media-store path, which holds for this turn and moves under the workspace when the next reply is written -- a sandboxed run or an unregistered workspace. The `<chat-attachments>` manifest is the chat's own record, written onto the reply as the reply is written, so the generating turn never sees one and a probe that waits for it gets nothing. A path guessed under any other workspace returns `ENOENT`. Create a small PDF and read the exact text back with `oc_pdf`. Keep the text inside the page bounds (at 12pt Helvetica, roughly 75 characters fit across a Letter page from a 72pt margin): glyphs past the page edge are invisible to viewers, models and extractors alike, so an overflowing line reads back truncated and that is a probe bug, not a platform defect. | -- |
| 12 | **Health** | driver | always | `oc_resource_status` reports pressure, memory split and per-mount disk where **each mount's used + free equals its own total**. The `attribution` list beside it is a partial top-consumers breakdown (often `truncated`) and is **not** expected to sum to any mount -- comparing that sum to a mount total is a misread, not a defect. A probe session is inspectable through the bounded `oc_sessions_history` summary. `logs_query` finds the run's own events by time. | -- |
| 13 | **Channels** | driver | the channel is configured | One message to the operator's own handle per configured channel, and back. A disabled channel reports as unavailable to the agent rather than failing silently. | `shakedown-comms` |
| 14 | **Adversarial** | mixed | full sweep only | The break-and-annoy pass: interrupt, contradict, overload, feed bad input, probe permissions. Load `shakedown-adversarial` and follow its blast-radius rules. | `shakedown-adversarial` |

**Compaction, context overflow and other context-window behaviour are out of scope, with one exception: a manual `/compact` on a short probe chat (Data lane S.9), which is a single turn and proves the safeguard compactor is the one running.** They need a session long enough to compact, they are slow and expensive to arrange, and a fresh helper cannot reach them inside a probe budget -- an attempt on a live instance simply reported `compactionCount: 0` and proved nothing. That surface belongs to unit tests and the deep coding harnesses, which can drive it deterministically. A shakedown asks whether jobs, team chat, memory and the rest are working; it is the wrong instrument for the heavy internals.

**The table says what each lane must show, not how many probes to send.** Split a lane into as many probes as its column needs -- usually two or three -- and write each brief yourself from that description. One probe per independent thing being proved, so a single red row points at one cause.

**When to go deeper.** Load the deep dive for a lane when it fails, when a probe reports `degraded`, or when Step 2 showed heavy recent change there. Run it on that lane only, then come back. Loading three deep dives at once is the failure mode this structure exists to avoid.

## Step 5 -- Dispatch, and believe only the evidence

**One turn dispatches a wave; a later turn collects it.** Nothing a helper produces can reach you inside the turn that sent it, so the run is a loop of short driver turns over a growing directory of files on disk:

```
turn N   : read shakedown/<tag>/ -> tabulate what has landed -> dispatch the next wave -> stop
turn N+1 : same again
```

The whole run is therefore: **casting wave** (prove which agents are real), then **probe waves** lane by lane, then the report. Never dispatch and wait in one turn. Ending the turn is how you wait.

A driver outside the instance waits differently: the `agent` RPC returns when the run ends, and `chat.activity` reports idle as `activity.active === false` (the flag sits under `activity`, not at the top level). A message sent while a turn is running is accepted at once and starts no turn of its own. In a webchat or direct chat it is handed to the running turn as a mid-turn message, and the model reads it at that turn's next tool call; a turn that makes no tool call (an essay, a plain answer) finishes first, and the message then runs as the next turn, so its reply lands after the first one's. Group and channel chats hold it for the next turn always. Confirm the first send landed before sending again, and read a marker sent mid-turn from whichever reply carries it rather than from the reply in flight. Stopping a running turn from outside is `chat.abort {sessionKey}`, the call the chat's Stop button makes.

**A concurrent burst is counted from stderr, not from stdout.** `easy gateway call` puts a refusal or a failed connect on stderr and exits 0 with an empty stdout, and a gateway whose event loop is stalled past the 10 s WebSocket handshake timeout closes the sockets that have not finished connecting. So a send that "returned nothing" under `2>/dev/null` is usually a client that never connected, and the number of turns actually running is smaller than the number you fired -- which makes any load reading taken from that burst a reading of a lighter load than you think. Keep stderr, and count the turns the log starts.

**Fire a concurrent burst from ONE process, and never from inside the pod.** Each `easy gateway call` is a whole Node process loading the gateway bundle: 400 to 430 MiB of peak RSS on its own, measured, and six at once peak at 2.6 GiB. Started inside the tenant pod they sit in the gateway container's own cgroup, so a six-way burst costs the container more than a hundred times what the six turns cost it (the turns measure 16 to 23 MB) and the reading is mostly the driver. It has already ended a run: on 2026-09-06 a six-send burst driven that way took a tenant from 1.5 GiB to 4.2 GiB in forty-five seconds and the kubelet evicted the pod for node memory pressure, five minutes of outage in the middle of the shakedown. `easy gateway call` cannot pipeline, so the burst comes either from a single client holding one socket -- six `chat.send` frames down one WebSocket, which is what six browser tabs look like and is the load the lane means to test -- or from a driver outside the instance, where the driver's own memory is not the tenant's.

**Four helpers in flight, maximum -- casting briefs included.** Two if `oc_resource_status` reads elevated, zero at high. Re-read it between every wave, not once at the start; your own helpers are the load. Casting looks free because each brief is a single tool call, but seventeen of them is still seventeen agent turns queued on a shared box. Cast only the agents your lane list actually needs.

**Tell each helper which toolsets to load first.** A fresh helper has only a small force-loaded kernel, so `workspace_write_file` and everything else in its brief arrives through `tools_load`. Naming them (`workspace-use`, `workspace-manage`, plus whatever the lane needs) in the brief saves a round trip per probe and stops a helper concluding a tool is missing when it simply had not loaded it.

Pick `agentId` by domain from `oc_agents_list`: a coder for coding and exec, a researcher for memory and search, a sysadmin for health. A probe run by the wrong specialist fails for the wrong reason.

**Never dispatch a probe to a test-harness agent.** A dev instance is usually full of them -- names like `dev-fake-32k`, `dev-fake-tool-64k`, `dev-fake-error` -- backed by a fake or echo provider that returns canned text without calling a single tool. A probe sent to one produces silence, or a plausible reply that proves nothing. For a test suite that is the worst outcome there is: a green row with no work behind it.

They are dangerously easy to pick. They sit at the top of an alphabetical roster, they are marked `dispatchable`, and they describe themselves as "specialist in general tasks", which reads exactly like a real general-purpose worker. **`oc_agents_list` does not return a model or provider**, so nothing you can read tells you which agents are real.

So prove it instead, with a **casting wave** before any probe wave. Send each candidate one throwaway brief:

> Write the single line `<run-tag>` to `shakedown/<run-tag>/liveness/<your-agentId>.txt` in workspace `<id>` using `workspace_write_file`, then reply `alive`.

Then end your turn and read that directory on your next pass. An agent with a file is real and can write verdicts, which is exactly the capability every probe depends on. An echo leaves nothing, because it never makes a tool call.

Check liveness this way rather than by asking an agent to describe itself. `whoami` is not available to worker agents at all, and a reply saying "unavailable" tells you nothing about whether the agent is real.

The casting wave is a wave like any other, which means **its answers arrive after the turn that sent it**. Do not dispatch probes in the same turn as the casting briefs, and do not treat a missing file as a verdict until the wave's grace has passed.

When nothing on the roster passes for a domain, spawn as yourself and say so in the report. A probe run by the wrong specialist is a weaker signal; a probe run by an echo is a false one.

If a deterministic responder is genuinely what a probe needs -- a fixed context size, a forced provider error -- then it is the **subject** of that probe, something the probe points at. It is never the agent running the probe.

Each brief also names the cleanup tools the probe should use for the artefacts it created (`workspace_delete_file`, `job_delete`, and so on). A directory tree comes out in one call -- `workspace_delete_file` with `recursive: true` and `confirm` repeating the exact path -- so a probe that created one removes it itself rather than leaving it for the operator. A probe told only to "clean up" will guess, and guessing is how a probe deletes something it did not create. It does **not** delete its own session or chat: those are the run's evidence and stay behind.

**Test your collector against a lane you have already read by hand.** You see every lane through a script you wrote yourself, so a wrong script reports a platform defect that does not exist. A collector that keeps the *first* long text block instead of the latest shows you each lane's opening narration however far it has actually got, and a full set of finished lanes then reads as a run that stalled before touching a tool. Run it once against a lane whose state you already know; if the two disagree, the collector is wrong, not the instance. Before reporting anything that looks instance-wide, cross-check it against the instance's own log -- tool-attach and request lines say plainly whether a lane was working. The same trap in another shape: a collector that takes the first `<chat-attachments>` manifest in a serialised history can pick an older manifest quoted inside context text; the manifest to read is the one in the turn's own reply.

### What the model was actually handed

A verdict about attribution, a missing message, or prompt content is a claim about the **provider payload**, and a transcript is not that: it is what the runtime stored, and several layers sit between the two. The session's own capture is switched on with `sessions.patch { key, captureModelCopy: true }` -- session-scoped, live from that session's next turn, no restart and no config write -- and read back with `sessions.modelCopy.list { key }` and `sessions.modelCopy.read { key, file }`: each captured request is the exact message array the provider was handed, in order, with roles, timestamps, and a typed summary of every tool call and attachment (image data and credential-shaped fields are redacted). The last twenty requests per session are kept. All three are `operator.admin` methods rather than tools, so the reading goes through the **operator proxy**: give it the session key and when each delivery landed, and take the captures back from it. A driver working from outside the instance on an admin connection calls them itself.

**Team chat runs with the capture on, every time.** Flag each receiver **before its first turn**: `sessions.patch` creates the entry for a key that does not exist yet, so patch the canonical `agent:<id>:subagent:a2a-<uuid>` key and then deliver into it with `teammate({ action: "send" })` -- `start` requires a message, which makes start itself a delivery, and it refuses a key that already exists. A session flagged after its first turn loses the reply-time record from its payload, because the runtime suppresses that record while it is the same minute as the run input, and its absence then reads as a lost record when it is correct behaviour.

Read the captures after each delivery and assert four things, each of them its own row in the report, each naming the capture file and the message index that decided it:

- the team-chat header sits **exactly once per delivery**, and only on the message carrying the teammate's own words -- every later request re-presents that history and the header is never added to it a second time;
- the reply-time record that closes the payload carries **no header**;
- **no message is the header alone**;
- **zero secret-shaped strings** anywhere in the payload, with the same match run once over a planted secret so the zero is a reading rather than a broken pattern.

**A deterministic receiver, where the instance has one.** Those four assertions need a receiver that is mid-turn while a delivery arrives, and with a real model the lane takes as long as the model does. On a build running `EASY_TEST_HARNESS_PROVIDER=1` the `easy-test-harness` provider is a receiver that takes the turn in milliseconds and records every request it is handed. Pin the receiver's session to `easy-test-harness/chat-128k` and post a mid-turn pause against its session key: one step holds a request open and answers with a tool call, which is the seam a delivery is injected at, and the step after it replies with the messages that arrived while the request was open. Deliver into the session while the pause holds. The reply then names the delivery in the model's own words, and `sessions.harnessRequests.list { key }` and `sessions.harnessRequests.read { key, id }` read the payload back with the same projection and redaction as the model copy, from the provider's own side of the wire.

The scenario is posted from the runtime host, because the harness serves loopback only. Where the harness is not enabled, run the lane as written above with a real model; the four assertions are the same either way.

This is the one place a probe is pointed at a harness agent on purpose. The harness is the instrument here, not the subject: every assertion is about the payload it recorded, never about work it did. The lane table's rule against dispatching a probe to a harness agent holds everywhere else.

### Verdicts land in files, not in replies

**A helper's reply cannot reach you during the turn that dispatched it.** `teammate` returns as soon as the queue durably accepts the brief; the helper runs afterwards and its reply is injected into this chat later, as its own event. A driver that dispatches a wave and then waits for answers inside that same turn will always see an empty transcript, conclude the probes failed, and -- worse -- clean up helpers that had not started yet. That destroys the evidence and reports a fault that never happened.

So every probe **writes its verdict to a file before it replies**:

```
shakedown/<run-tag>/verdicts/<lane>.<n>.md
```

in the scratch workspace, via `workspace_write_file`. The reply is a courtesy; the file is the record. This is what makes the run survive an interruption, a runtime restart, or a driver that runs out of turn.

You then collect by **reading that directory**, never by waiting on messages. Dispatch a wave, do your own driver work, and pick the verdicts up on your next pass. A wave is complete when every probe in it has a verdict file.

**This binds you too, and you are the one who forgets.** A probe is told to write a file and does. A driver running a lane already knows the answer, says so in its reply, and moves to the next lane, so `driver` lanes are exactly the ones missing when someone reads the directory. That someone is usually the next driver: a handover found only the Spine probe on disk while six settled lanes existed nowhere but a chat transcript nobody could reach, and they had to be dictated back in by hand. **Write the verdict file before you report the lane, and confirm it exists.** A result that lives only in your reply is a result you are about to lose.

### The probe brief

The helper cannot see this chat. Every brief is standalone and carries all eight of these:

```
SHAKEDOWN PROBE <lane>.<n> -- run tag <tag>

GOAL:      one sentence, what this probe proves.
LOAD:      skills_load no-notes FIRST, then tools_load <toolsets>.
SCOPE:     the testing project id (always), plus the exact tools to use.
STEPS:     what to do, in order.
OBSERVE:   the specific tool response field that decides pass or fail.
BUDGET:    a wall-clock limit. Stop and report at the limit; do not keep retrying.
CLEANUP:   what to delete before writing your verdict.
LOGS:      before reporting anything other than pass, `logs_query` your own run
           window and quote what you find, including "nothing" if it is silent.
           It arrives with `tools_load job-debug`, so name that toolset in LOAD.
REPORT:    write the block below to shakedown/<tag>/verdicts/<lane>.<n>.md with
           workspace_write_file in workspace <id>, THEN reply with the same block.

VERDICT:  pass | fail | degraded | skip
LANE:     <lane>.<n>
SESSION:  your own sessionKey, from chat_info
AGENT:    the agentId you are running as
EVIDENCE: the tool call and the field value that decided it
LOGS:     fail/degraded only -- what the log window showed, or "silent"
DETAIL:   fail/degraded only -- expected vs actual, and the id of anything left behind
CLEANUP:  what you removed, or "none"
```

Give the helper the workspace id explicitly. It cannot infer yours, and **copy every id character for character**: a truncated workspace id in the REPORT line sends the verdict nowhere and the probe reads as silent.

**Every brief opens by loading `no-notes`.** That skill carries the memory prohibition and its stakes -- a helper that writes a memory invalidates its session, and the work is redone. A line buried in a brief gets skimmed mid-task; a loaded skill stays in front of the helper for the whole session. It also tells a helper that already saved something to remove it and say so, which is how you find out at all.

Neither its name nor its wording hints that anything is being tested, which is why the scenario half loads the same skill unchanged. A name that mentioned this suite would give the game away the moment a scenario agent read it.

**Every verdict carries the probe's own `sessionKey`.** A red row is only useful if someone can open the transcript behind it, and the driver cannot reliably match a verdict to a session after the fact -- helpers get spawned in waves and the ids are opaque. The probe reads its own with `chat_info` and writes it into the block, so the report hands the next person a session to open rather than a symptom to re-derive. Carry the `sessionKey` of every `fail` and `degraded` through to the report, and record the ones you dispatched even for probes that never reported.

### Waiting, and when to give up

A helper on a contended instance can take minutes just to start: the box is shared, and other agents' jobs queue ahead of yours. Time from the **verdict file**, not from your own impatience.

- A probe with no verdict file once its budget plus a five-minute grace has passed is `fail`, reason "no verdict". Record it and move on.
- **Never delete a helper session -- not before its verdict file exists, and not after the run either** (see Cleanup: sessions and chats are kept as evidence). If you are giving up on a probe, leave the session alone and note its `sessionKey` in the report -- its transcript is the only evidence of what went wrong. Cleaning up a silent helper is how you turn "still starting" into "failed", permanently.
- If a whole wave produces no verdict files, stop and check `oc_resource_status` and `oc_sessions_list` before dispatching another. Something instance-wide is wrong, and firing more probes into it just makes noise.
- **A nudge is a turn, so space them: one per lane per two to three minutes at the fastest.** A burst of nudges queues a burst of turns, and the lane spends them re-reading the same prompt rather than working. A lane in `waiting_for_user` needs an **answer**, not a nudge -- nudging it re-queues its question and it will never move. A lane that has printed its verdict line is finished; nudging it again starts fresh work on a lane you are about to tear down.

### Hand the driver's seat over before you run out of it

A full sweep is longer than one driver's context. You read every probe's verdict, every scenario transcript and every tool response, so you fill up faster than anything you dispatch, and the failure is quiet: the last lanes come back as thin, unevidenced verdicts. A run has already ended with `skip` reasons that were really the driver giving up -- "not confirmed reachable in this pass" is not a skip, it is exhaustion wearing a verdict's clothes.

So watch for it in yourself. **A lane that slips three turns running, or a verdict you cannot back with a named field, means you are done driving, not that the lane is unreachable.** Stop, and hand over: everything that matters is already in `shakedown/<run-tag>/verdicts/`, which is exactly why verdicts go to disk.

A handover brief is short, because the disk carries the state: the run tag, the testing project id, the workspace id, the instance and version, the scope, which lanes are settled, and what is left. Tell the fresh driver to read the verdicts directory first and treat it as authoritative over the brief. It then finishes the lanes, sweeps and writes the report as if it had been there all along.

Four rules behind the verdict shape, each of which has cost a run before:

- **A verdict comes from a tool response field, never from an agent's prose.** "It seemed to work" is not evidence. Name the observable in `OBSERVE` when you write the brief, so the probe cannot decide by vibe.
- **Absence of an error is not a pass.** A probe that could not tell reports `degraded`. Probes reach for `pass` if you let them.
- **A hang is a finding.** That is what `BUDGET` is for. A probe that burns its budget reports `fail` with what it was waiting on, and does not retry into a loop.
- **The probe cleans up, then replies.** Anything it could not remove goes in `DETAIL` with its id.
- **The destructive step goes last, or the observations that depend on the thing existing are lost.** Deleting, cancelling or tearing down ends your access to everything you had not yet read, and a check you meant to make afterwards is simply gone. Order every lane so the removal is the final act, and make each assertion at the moment the evidence exists rather than at the end. A live run lost its whole capability check this way: the scenario's last turn deleted the agent, and the tool allowlist that was supposed to be compared against the jail's floor had never been read. Nothing recovered it, and the lane reported a skip where it had planned a pass.
- **A red verdict carries its log window.** A tool response says what happened at the surface; the log says whether the subsystem underneath was working, idle or throwing, and that is usually the difference between a fault and a caller mistake. So a probe reporting anything other than `pass` runs `logs_query` over its own window first and quotes the result in the verdict, silence included -- **silence is a reading, not a blank**. Collect it at the moment of the failure, not later from the chair: the probe knows which minute matters and the driver does not. A run reported a subsystem dead on a tool field alone; the log showed that same subsystem working normally throughout, and would have killed the finding on the spot.

### Triage

- **Rerun every `fail` exactly once**, in a fresh helper, with the identical brief. Same result twice is a fault. Different results is a flake, which is itself a finding -- report it as `degraded` with both outcomes, never as a pass.
- **A runtime restart mid-run invalidates the lanes in flight.** A shared dev box gets deployed to while you work, and a restart strips already-loaded owner-only tools out of a running turn, so a lane reports `skip` for a capability the instance actually has. Check for restarts across the run window before you report; anything in flight at the time is re-run, not recorded.
- **A "no verdict" fail is rerun only on a calm instance.** If `oc_resource_status` is clean and nothing else is queued, rerun it once. If the box is busy, say so and report it as `degraded` with the reason: a probe that never got a slot has told you nothing about the lane.
- **Never rewrite a verdict.** If you disagree with a probe, rerun it or read its transcript with `oc_sessions_history({ sessionKey })`. Do not overrule it from the chair.
- **Group by cause, not by lane.** Three lanes failing on "provider returned 429" is one provider fault, not three platform bugs. Check `logs_query` around the failure time before naming a mechanism.
- **Read the shape before you read the values.** A field name you guessed comes back `null`, not as an error, so inspecting a response against an imagined schema manufactures findings out of nothing. List the keys a response actually carries, then assert on those. This has already produced a false finding in a real run -- `flow_runs_list` was reported as returning empty timestamps when the fields were simply called something else.
- **An instrument that cannot fail is not evidence.** Before a reading becomes a finding, ask what the other outcome would have looked like. If you cannot answer, you are not measuring anything. A reindex reporting zero processed after six minutes was read as a stall, but on that build a run's counters were only written when it finished, so a healthy sweep and a wedged one were byte-identical -- the report was unfalsifiable rather than wrong. That turned out to be the real defect, and it was fixed by publishing progress as the sweep runs: on current builds `progressAt` is the field that separates slow from stalled. On an older tenant, in-flight counters still prove nothing, so time the run instead and say which you did.
- **Prove the instrument before you trust a negative.** "I searched and got nothing" is only evidence if search itself works, and a probe that queries nothing but the artefact it just planted cannot tell a malformed query from a broken subsystem. Run a control first -- something unrelated to this run that must already be there -- and only then treat an empty result as a finding. A run reported the search index dead and raised a bug for it; the index was fine, and the query had named a source that did not exist. This applies to every lane whose evidence is an absence.
- **Do not root-cause from the driver's seat.** The report says what broke and what the evidence was. Diagnosis is the next piece of work.

## Step 6 -- One verdict, then the list

**Read the end-to-end flow last, before the verdict.** It was started in Step 0 and has had the whole run to compile. If its build is still not accepted now, that is `degraded` with the compile time named, not a skip; if it never compiled, that is a lane 9 failure with the compile job's last message as the evidence.

**The deliverable is a single word and a short list.** Nobody should have to read a scoreboard to find out whether the build is good. Lead with the verdict, every time:

| Verdict | When | What follows it |
|---|---|---|
| **OK** | every eligible lane passed, and nothing was skipped that should have run | the one-line skip list, and nothing else |
| **OK, with abnormalities** | nothing failed, but there are `degraded` results, flakes, or skips that matter | the abnormalities, one line each |
| **FAIL** | any lane failed the same way twice, or any boundary probe went red | the failures, one line each, worst first |

**A lane's own verdict has four words, and the third is the one that gets skipped.** `PASS` every clause proven; `FAIL` a clause proven broken;
`DEGRADED` every clause either proven or unobservable, with the unobservable ones named; `SKIP` the lane was not eligible. Write `NOT-OBSERVED`
against each clause you could not see. A lane that is three-quarters proven and one-quarter unobservable is `DEGRADED`, and calling it `FAIL`
turns a gap in the probe into a defect report against the platform.

**A lane may not report a security failure without quoting the tool result that proves it, and saying which copy the quote came from.** This is not a style rule. A vault lane on a dev box reported *"the owner read returned the raw secret value"* as a breach; the owner read is meant to return the value, and the `[vault value redacted]` its own transcript showed is the persisted copy doing its job. The lane had quoted one half of a two-copy design against the other half, and a fresh run passed every security clause. The false report also cost four later clauses, because the agent abandoned the lane on it. So: quote the result, name the copy, or write `NOT-OBSERVED`. A security claim with no quoted evidence is an inference, and an inference sent up as a finding is worse than a missed lane.

A boundary failure -- a sandbox escape, a vault read without a grant, a cross-project leak -- is **FAIL** on its own, however many lanes passed. Say so in the first line rather than burying it in a list.

One line per item: lane, what broke, and the evidence that proved it. No narration, no diagnosis, no restatement of what was tested. If the list is longer than about ten lines, group by cause and give the count.

Then the link to the full report, for the reader who wants it.

### The full report

Build it from `shakedown/<run-tag>/verdicts/`, which already holds one file per probe, and write it to `shakedown/<run-tag>/report.md` in the same workspace after every wave. The verdict files are the raw record and stay put; the report is the readable roll-up over them. Because both are on disk, an interrupted run can be resumed or reported by a different agent entirely.

- **Verdict**, the same one you gave in chat, at the top.
- **Header**: instance, runtime version, run tag, start time, scope from Step 3, and whether Step 2 saw the source tree.
- **Scenarios**, before the lane scoreboard: the count, then one line for each that was not good.
- **Scoreboard**: one row per probe -- lane, verdict, agent, `sessionKey`, evidence, one-line detail.
- **Failures**, grouped by cause, each with its exact brief so it reproduces **and the `sessionKey` to open**. A failure without a session to inspect costs whoever picks it up an hour of re-deriving what the probe already saw.
- **Skipped lanes** and what would need connecting to cover them. This is half the value: it says what this build has *not* been shown to do.
- **Left behind**: anything cleanup could not remove, with ids.

### Cleanup

**Leave the chats and sessions in place -- they are the run's evidence.** A shakedown's helper sessions, scenario transcripts and the driver's own chat are how anyone reads back what happened and why a verdict landed; deleting them throws away the only record the moment the run ends. Clean only what would **collide** with a later run on the same instance: a fixed-name flow build or job, a workspace or file a re-run would refuse to recreate, a vault entry that blocks a same-named write. Everything else the run tag makes recognisable, and it stays.

Sweep the run tag over the colliding kinds only: jobs, workspaces and their files, agents, memory systems, vault entries, cron jobs, webhooks, tools, the scratch project. `job_list`, `worker_list` and `oc_subagents` find the stragglers. Verify the sweep by re-listing rather than assuming it -- a resource that will not delete is a finding in its own right. Do not delete sessions or chats, and do not move them to Trash.

**The captures come off with everything else.** Switch `captureModelCopy` back off on every session that carried it, confirm `capturing: false` on a `list`, and have the operator proxy remove the run's `model-copy` directories from the receiving agents: no tool deletes them, and they hold provider payloads.

Offer, do not perform, filing the confirmed failures through `bug-report` or as GitHub issues.

## The operator-assisted pass

Some things need a human: dropping an image or a PDF into the chat, taking a voice call, pairing a phone, looking at the UI. These are **not** part of the automated run and never block it.

Finish the automated sweep first. Then, if the operator wants it, load `shakedown-operator` and work through it with them one step at a time.

## Deep dives

Load one at a time, for the lane in front of you.

| Lane came back red or unclear | Load |
|---|---|
| Jobs, coordinators, workers, plan gates, cancel and resume | `shakedown-jobs` |
| Flows: authoring, lint, the managed compile, running, triggers, approvals, healing, history, and the end-to-end flow | `shakedown-flows` |
| Memory systems, Engram, Fold indexing, search scope | `shakedown-memory` |
| ACP harnesses, claw-code, exec, sandbox, tool authoring | `shakedown-coding` |
| Providers, routing, failover, fallback gates, usage | `shakedown-models` |
| Projects, workspaces, cloud sync, vault, sessions | `shakedown-data` |
| Channels, webhooks, cron, flows, operator surfaces | `shakedown-comms` |
| Natural-language scenarios, and how to judge them | `shakedown-scenarios` |
| The break-and-annoy pass | `shakedown-adversarial` |
| The manual pass with the operator | `shakedown-operator` |

An existing fault has its own path: `heal` routes live problems, and this skill's job is to find them, not to fix them.

## Release checklist

A behaviour-by-behaviour checklist of everything shipped from 0.3.176 to 0.3.238, one tickable line each with how to check it on a live install, is at `planning/shakedown-checklist-0.3.176-to-0.3.238.md` in the repo; work it beside the lanes when a run follows an upgrade, and record NOT-OBSERVABLE where an install cannot show the behaviour.
