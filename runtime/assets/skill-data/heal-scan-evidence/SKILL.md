---
name: heal-scan-evidence
description: "Evidence-gathering reference for an in-container heal/debug agent. Inventories the debug surfaces available without source access: runtime and Fold logs, built-in debug tools, on-disk state, SQLite indexes, and localhost health endpoints. Read this when the operator reports something broken and you need to know where to look. Read-only."
color: slate
emoji: "🔎"
vibe: You're inside the container. No source code, plenty of state. Know which surface answers which question before you start grepping.
metadata:
  player-one:
    emoji: "🔎"
    always: false
tier: core
tags: [heal, diagnostic, logs, evidence, debug, surfaces, scanner]
disable-model-invocation: true
---

# Where to look when something is broken

You're an agent running inside the runtime container. You do not have the source code, but you have the running process, its logs, its on-disk state, its SQLite indexes, and a set of debug RPCs/tools registered by the plugin. This skill names those surfaces so you can pick the right one before you start digging.

**Always read-only.** No mutation, no restarts, no config edits. Mutation lives in the heal-* recovery skills.

## What you have access to

| Path | What's there |
| --- | --- |
| The State directory in your system prompt (`$PLAYER_ONE_STATE_DIR` when set) | Runtime state: config, sessions, transcripts, jobs DB, plugin state and cron state. On k8s this is commonly a different mount from `$HOME/.1p`; treat it as authoritative. |
| `$HOME/.1p` | Intentional home-managed data such as workspaces, installed skills and the canonical auth store, plus legacy copies awaiting checked recovery. Never keep using a legacy copy after recovering a missing file into its resolved location. |
| Workspace dirs under `$HOME/.1p/workspaces/` | Per-workspace files, attachments, `.prompt-capture.json` |
| `localhost:18789` (runtime) | The runtime WS endpoint (your own process) |
| `localhost:3030` (fold) | Fold admin API (when fold is co-deployed) |
| `localhost:8080` (runtime compatibility listener) | Runtime warm-up `/health` and Arc `/api/auth/*` |
| Plugin tools registered in your agent | `debug_session_list`, `debug_session_read`, `debug_job_trace`, `logs_query` |

What you do NOT have: the running source, the Helm chart, the deploy manifest, anything outside the container.

## The five evidence groups

### 1 — Process logs

Where the runtime and Fold write their running commentary. Best for: timeline questions ("what happened at HH:MM"), repeated error patterns and blocked-event-loop detection.

**Plugin log query (preferred — structured, fielded):**

```
logs_query(job: "<jobId>", since: "1h")
logs_query(component: "orch", evt: "stale-active-run", since: "1d")
logs_query(component: "orch", level: "warn", since: "6h")
logs_query(level: "warn", since: "1d", until: "12h")
```

`logs_query` reads the same rolling Arc JSONL log as `/admin/logs` on every deployment type. Time and level queries include ordinary runtime records; plugin records also carry tagged fields (`component`, `evt`, `job`, `run`, `task`, `session`) for precise filtering.

**Raw process logs (for unstructured or companion-service output):**

The exact command depends on how this instance is deployed. Find the runtime and Fold process logs through the runtime's journald unit, container stdout or log files under `/var/log`. Look for:

- `[event-loop] blocked for Nms` — event loop stalls. No `[event-loop]` lines at all = fully blocked.
- `[ws]` / `closed before connect` — WebSocket failures, 1006 closures.
- `Invalid option` / `Unrecognized key` / `Gateway is draining` — config-reload or graceful-shutdown traps that keep the process alive but useless.
- `FATAL ERROR: ... JavaScript heap out of memory` / `Mark-Compact` — V8 GC pressure / OOM.
- `providers_unavailable` / `PAUSED` (fold container) — fold has paused indexing.
- `usage` — per-call token accounting.

### 2 — Built-in debug RPCs and tools

The plugin registers inspection RPCs you can call directly. These are the cheapest evidence — they read what's already in memory or in the index.

**Session and job inspection (tools on your agent):**

```
debug_session_list(agentId: "...", hoursAgo: 2)            -- find sessions
debug_session_read(sessionKey: "...", fullSystemPrompt: true)
debug_session_read(sessionKey: "...", tokenAnalysis: true)
debug_job_trace(jobId: "...", includeTokenAnalysis: true)
```

Use these when the question is about a specific session or job: what did it actually see, what did it cost, where did it spawn from. See the `job-debugger` skill for workflows.

**Runtime debug RPCs (callable via the WS RPC client or from a paired device):**

```
debug.eventloop                       -- { lagMs, respondMs, uptime, memoryMB }
session_index.usage(windowHours: 5)   -- aggregated session token usage
debug.profile.start / debug.profile.stop
```

`debug.eventloop` is instant and never blocks — first thing to call when "everything feels slow". `debug.profile.start` (optional `maxDurationMs`, at most 120 s) returns a `captureId` → trigger slow op → `debug.profile.stop { captureId }` writes a `.cpuprofile`, readable by the operator only, under `<stateDir>/diagnostics/cpu-profiles/`, to open in Chrome DevTools. The server ends a capture nobody stops at its time limit. After a long block the gateway also profiles itself once an hour and writes a `steady-blocks-*.txt` report there; the `[event-loop] blocked` line points to it.

### 3 — On-disk state files

Source of truth for content (transcripts, config, auth, snapshots). Use when an index claims one thing but the user reports another — disk wins.

**Session transcripts:**

```
$PLAYER_ONE_STATE_DIR/agents/<agentId>/sessions/<sessionId>.jsonl
                                              <sessionId>.jsonl.reset.<ISO>     -- archived after a reset
                                              <sessionId>.jsonl.deleted.<ts>   -- archived after delete
```

JSONL: first line is the `type: "session"` header (with `id` and `createdAt`), the rest is event-by-event. To probe size and head: `wc -l <file>` then read the header line. Match a header `createdAt` against `session_index.createdAt` to identify which archive belongs to which sessionKey after a reset.

**The runtime session store:**

```
$PLAYER_ONE_STATE_DIR/sessions.db
```

Table `sessions` is keyed by `agent_id` plus `session_key`. Its `data_json` object holds `sessionId`, `sessionFile`, `updatedAt`, `skillsSnapshot`, `systemPromptReport` and telemetry. The runtime resolves sessionKey to JSONL through this shared database. `skillsSnapshot` here is the cause of stale skill catalogues after a deploy. See dev-skills/operations/SKILL.md.

**State-dir sanity check:**

If a scan says many sessions point at missing JSONLs, first confirm it opened the live `$PLAYER_ONE_STATE_DIR/sessions.db` and transcript root. On k8s, `$HOME/.1p` can be a different tree from `$PLAYER_ONE_STATE_DIR`; an empty or newly-created database under the wrong root produces false ‘missing JSONL’ evidence. Verify the file exists before opening it and use read-only mode for diagnostics so SQLite cannot create a zero-byte database at a guessed path.

**Auth profiles:**

```
$PLAYER_ONE_STATE_DIR/agents/<agentId>/agent/auth-profiles.json
```

Auth profiles hold account metadata, expiry and native vault references. Legacy profiles may still contain plaintext while compatibility consumers remain; that is expected and must be labelled, not scrubbed during diagnosis. A stale `expires`, missing reference or locked vault can explain a silent provider failure. In Docker deploys two tree copies are symlinked to one canonical file; divergent copies mean startup unification was bypassed.

**Runtime config:**

```
<stateDir>/1p.json
```

The actual path is in the "System paths" block of your prompt. On k8s tenants the state dir is `PLAYER_ONE_STATE_DIR=/data/state`; on bare metal it is `~/.1p`. Channels, providers, schedules and plugin entries live here. Invalid keys can leave warm-up `/health` failing after a SIGUSR1 reload. Check the runtime logs for the rejected key.

**Never print `1p.json`, `auth-profiles.json` or vault files. Use structural checks and the redacted vault/provider tools. A legacy copy may still contain credentials.**

**Workspace files (per-workspace evidence):**

```
$HOME/.1p/workspaces/<workspace>/
  ├── attachments/                    -- uploads; large size here can block session-spawn
  ├── .prompt-capture.json            -- the last prompt sent to the LLM (only after a message)
  └── <files the agent has been given>
```

`du -sh attachments` and a `find -size +20M` give you the "is this workspace blocking the event loop during session list/spawn?" answer. `.prompt-capture.json` is how you confirm what the LLM actually saw on the last turn (system prompt + tool definitions, after the plugin's hooks ran).

### 4 — SQLite databases

Structured indexes. Read with `sqlite3` — never mutate from here.

**Plugin orchestration DB:**

```
<state-dir>/jobs/orchestration.db
```

Tables to know:

- `session_index` — sessionKey → sessionId, title, messageCount, createdAt, updatedAt, deletedAt. Cross-check against `$PLAYER_ONE_STATE_DIR/sessions.db`; disagreement on `sessionId` is a chat-history fault (see `heal-chat-history`).
- Sidebar recents are served from `session_index.list`. Search results are served from the search-indexer DB. If Search finds a chat that the sidebar omits, first open it and check whether **Unhide** shows that it was intentionally hidden. If the sidebar still shows only a few unexplained chats, inspect the `session_index.list` window before assuming transcripts are missing; hidden system sessions can consume the limited first page.
- `jobs`, `runs`, `tasks`, `activities` — what `debug_job_trace` reads. Useful directly for "show me every task claimed by worker X" / "list active jobs by status".

Common quick checks:

```
sqlite3 -header "${PLAYER_ONE_STATE_DIR:-$HOME/.1p}/jobs/orchestration.db" \
  "SELECT sessionKey, sessionId, messageCount, datetime(updatedAt) updated, deletedAt
   FROM session_index WHERE sessionKey LIKE '%<fragment>%';"

sqlite3 -header "${PLAYER_ONE_STATE_DIR:-$HOME/.1p}/jobs/orchestration.db" \
  "SELECT id, status, datetime(createdAt) created FROM jobs ORDER BY createdAt DESC LIMIT 20;"
```

**Search Indexer DB** (if deployed): application-specific path — typically `<search-indexer-data-dir>/search-indexer.db`. Rebuilt from scratch on `rm` + container restart, so corruption here is recoverable.

### 5 — Localhost HTTP endpoints

Co-deployed HTTP surfaces exposed only inside the container. Use them when a subsystem's own health API is the fastest answer.

**Runtime warm-up compatibility listener (port 8080):**

```
curl -s http://localhost:8080/health        -- pod-level readiness signal
```

`/health` and the primary runtime listener now run in the same Node process. Compare it with `http://localhost:18789/healthz` to distinguish warm-up readiness from shallow liveness.

**Fold admin API (port 3030):**

Do not inspect an admin key or call this API directly from an agent process. Use the Fold tools routed by `fold-api` and the Fold service log. A `providers_unavailable` log entry with no configured embedding provider means Fold is paused; recovery is Fold-side, not runtime-side. If the trusted tools cannot expose the required health detail, hand the check to `main` or the operator.

**Runtime (port 18789):**

The WS endpoint — call it via a WS RPC client (e.g. `ws-rpc.cjs`) to reach the `debug.*` RPCs above. CLI-token auth gets `operator.read`; write-scope RPCs need a paired Ed25519 device identity. See dev-skills/operations/SKILL.md for that path.

## Scheduled jobs (cron)

Scheduled tasks ("crons") have their own state tree separate from regular sessions and add two questions to the usual triage: did the schedule fire? and once it fired, did it run as the right agent with the skills/tools it needed? The config / authoring rules live in the **`cron-scheduling`** skill — load that one for delivery modes, session targets, payload shapes, validation rules. This section is the read-only debug surface only.

**The jobs — `oc_cron(action: "list", includeDisabled: true)`:**

The canonical list of scheduled jobs, as the scheduler holds it. The store behind it (`<State dir>/cron/jobs.json`, with its run logs beside it) is the gateway's: your file tools cannot read or change anything in that folder, so read jobs and runs through `oc_cron`. Each job carries its `id`, `name`, `schedule` (`at` / `every` / `cron` + tz / `times` + rules of days and times + tz), `agentId` (which agent the job is bound to — may be absent, in which case the runtime falls back to the default agent), `sessionTarget` (`main` / `isolated` / `current` / `session:<custom>`), `payload` (`systemEvent` for main, `agentTurn` for isolated/custom), `delivery` (`announce` / `webhook` / `none`), `enabled`, and `state` (next and last run). `query` narrows the list.

**Run history — `oc_cron(action: "runs", jobId: "...", limit: 10)`:**

The job's completed runs (omit `jobId` for every job). Each run has `ts`, `runAtMs`, `durationMs`, `status` (`ok` / `error` / `skipped`), `summary`, `error`, `deliveryStatus`, `deliveryError`, **`sessionId`**, **`sessionKey`**, telemetry (`tokens`, `model`, `provider`), and `nextRunAtMs`. Capped at ~2 MB / 2000 lines by default (pruned in place). The `sessionId` + `sessionKey` fields are the bridge into groups 3 + 4: they tell you exactly which transcript the cron run wrote, and you can read it with `debug_session_read(sessionKey: "...")` or by following the JSONL on disk.

**The session the cron actually runs in:**

- `sessionTarget: "isolated"` — sessionKey is `cron:<jobId>`, resolved via the regular agent-store session-key logic. Each run starts a **fresh sessionId** (no conversation carry-over), so the JSONL is short and self-contained.
- `sessionTarget: "session:<custom-id>"` — persistent named session. Subsequent runs reuse the sessionId until session reset policy kicks in (`session.ts` evaluates freshness on each run).
- `sessionTarget: "main"` — the cron only enqueues a system event; the actual run is the next heartbeat in the main session. The main session's JSONL holds the work, not a separate cron one.
- `sessionTarget: "current"` — resolved to `session:<sessionKey>` at job-creation time (the chat where the cron was created). Treat as a named session afterwards.

Once you have the sessionKey from the run log, the rest of the inspection is the standard session-debug path (groups 2 + 3 + 4).

**Did the schedule actually fire? — cron service logs (group 1):**

Look in the runtime logs for entries tagged `cron:` (or `[cron]`). The service emits at arm time ("scheduled", with next fire), at fire time, and on completion. Absence of fire-time entries near the expected timestamp means the schedule itself did not arm — typical causes are a parse error in the cron expression or `enabled: false` on the job. The schedule's `staggerMs` (up to 5 min for top-of-hour patterns) shifts fires deterministically — don't conclude the timer is broken until you've accounted for that.

**Did the right agent run with the right skills/tools?**

This is the critical "passthrough vs full agent" question. Three things to check, all in surfaces you already have:

1. **Which agent was the cron bound to?** The job's `agentId` in the `oc_cron` list — and cross-check it against `1p.json` (`agents.<id>` block) to confirm the agent exists with the configuration you expect. A missing `agentId` falls back to the default agent, which is often *not* what the user wanted. A typo'd `agentId` also falls back silently.
2. **Did the run skip the workspace bootstrap?** The job's `payload.lightContext` — when `true`, the cron runs in a **lightweight mode that does not inject the workspace bootstrap files** (AGENTS.md, ROLE.md, SOUL.md, etc.). Symptom: cron behaves like a generic agent that doesn't know what project it's in. If `lightContext` is unset or `false`, full bootstrap is injected.
3. **Were any skills actually loaded?** This is the trap. **Isolated cron sessions start with an EMPTY skill list** (`systemPromptReport.skills.entries: []`, `promptChars: 0`) even when the workspace bootstrap is fully injected. Project skills only appear in the prompt if the cron's `payload.message` explicitly calls `skills_load` (e.g. "MANDATORY FIRST STEP: skills_load([\"email-triage\", \"gws-gmail\"])"). A cron whose payload says "do X" without naming skills will execute X with only the workspace bootstrap as context — no domain skills, no project-specific behaviour rules. This is the most common shape of the user's "agent ran as a limited / passthrough agent" complaint.

To confirm what the LLM actually saw on a given cron run:

- Find the run in `oc_cron(action: "runs", jobId: "...")` → grab the `sessionKey` and `sessionId`. The sessionKey is canonical (`cron:<jobId>` for isolated, the named form for custom, the main key for `main`).
- The matching `sessions.data_json.systemPromptReport` in `$PLAYER_ONE_STATE_DIR/sessions.db` is the highest-signal persisted surface:
  - `systemPromptReport.skills.entries` — the actual skills the runtime loaded into this session's prompt. **An empty array is the smoking gun** for "the cron ran without skills".
  - `systemPromptReport.injectedWorkspaceFiles` — confirms whether `lightContext` was on (empty list) or off (AGENTS.md, ROLE.md, etc.).
  - `systemPromptReport.tools.entries` — the tools advertised by prompt construction. Compare it with the runner's live visibility log before concluding that the provider received callable schemas.
- The workspace dir for that session also contains a `.prompt-capture.json` written after the run — the literal system prompt + tool definitions the LLM received. Use this when `systemPromptReport` isn't enough and you want the verbatim prompt text.
- The same row's `data_json.skillsSnapshot` holds the cached skill *catalogue* (which skills exist for this agent), not which ones were loaded into the prompt. A stale snapshot here is the ‘my new skill isn't being picked up’ cause (dev-skills/operations/SKILL.md ‘stale skill snapshots’), separate from the ‘cron didn't bother to load any skill’ case above.

For an internal continuation, the runner log is the dispatch authority. `tiered-tools-visibility: tools 0 -> 0` means an earlier runtime policy disabled tools before the visibility hook ran. A following ‘requested but NOT dispatchable this run’ warning means the prompt allowlist named tools that had no live schema. In that case, inspect the typed system-entry tool policy; neither `tools_load` nor stronger prompt wording can make an absent schema callable.

**Triggering a cron manually (to test it end-to-end):**

A scheduled task can be fired on demand — the cleanest way to confirm "does this actually work?" without waiting for the next scheduled fire. Available surfaces, easiest first:

- **Agent tool `oc_cron`** — the in-tenant agent tool that wraps the cron RPCs. Actions: `status`, `list`, `add`, `update`, `remove`, `run`, `wake`, `runs`. To fire a job: `oc_cron(action: "run", jobId: "...", runMode: "force")`. `runMode: "force"` runs even if disabled or not due (the default); `runMode: "due"` only fires if the scheduler considers it due now.
- **Runtime RPC `cron.run`** — the underlying RPC. Params `{ jobId, mode: "force" | "due" }`. Write-scope — a bare shared-token `ws-rpc.cjs` client gets `operator.read` only and will be rejected; needs a paired Ed25519 device identity (e.g. via `player-one-test`).
- **CLI `1p cron run <jobId>`** — equivalent to `mode: "force"`. Available if the `1p` binary is on PATH inside the container.

Companion reads (read-scope, all available via `oc_cron` actions or the matching RPCs):

- `oc_cron(action: "list", includeDisabled: true)` — every job with its jobId, schedule, enabled flag, nextRunAtMs. Use this to find the jobId in the first place.
- `oc_cron(action: "status")` — scheduler-level health.
- `oc_cron(action: "runs", jobId: "...", limit: 10)` — page the run log for one job (or omit `jobId` for "across all jobs"). This is the easiest confirmation that "my forced run landed" and what its sessionKey was — read the top entry after the manual fire.

The manual run goes through the same code path as a scheduled fire — same run-log entry, same `sessionTarget` resolution, same `lightContext` and skill-loading behaviour. So once the manual run has a row in the run log, **every surface in this skill applies to it identically**. The recommended end-to-end test flow:

1. `oc_cron(action: "list", includeDisabled: true)` — find the jobId.
2. `oc_cron(action: "run", jobId: "...", runMode: "force")` — fire it.
3. `oc_cron(action: "runs", jobId: "...", limit: 1)` — get the new run row, including its `sessionKey`.
4. `debug_session_read(sessionKey: "<from step 3>", fullSystemPrompt: true)` — read what the LLM actually saw and did, plus the literal prompt.
5. If the run looks ‘empty-headed’ (no skill knowledge, generic-agent behaviour), cross-check the session row's `data_json.systemPromptReport.skills.entries`. An empty array means the cron payload never called `skills_load`; the fix is in `payload.message`, not the runtime.

**Cron times out every fire but the agent finishes fast (stale-descendant wedge):**

A distinctive failure: a job whose run log shows `status: error` / `error: "...timed out"` on **every** fire, each `durationMs` pinned at almost exactly `timeoutSeconds * 1000`, `deliveryStatus: unknown`, and nothing delivered — yet the cron's own session transcript shows the agent produced a complete reply in a few seconds. The agent is fine; the cron *finaliser* is stuck. It waits for any subagent descendants the run spawned before delivering, and a **stale descendant record left by an earlier run** (one that never recorded completion, e.g. a coordinator orphaned by a restart) counts as "still active" forever. The wait blocks until the job timeout, which aborts the run and discards the real reply.

Confirm it with **`oc_subagent_runs`** (read-only): `oc_subagent_runs(requesterSessionKey: "agent:<agentId>:cron:<jobId>")` lists the job's descendant records. A record with `ended: false` and an `ageMs` far larger than a normal run (flagged `likelyStuck`) is the culprit. The runtime scopes each run's descendant wait to descendants started *during that run* and runs a sweeper that reaps never-ended orphans past a max-run-lifetime cap, so a healthy registry trends to empty here; a persistent `likelyStuck` entry on an up-to-date runtime is worth reporting.

**Config knobs worth knowing about during debug:**

- `cron.store` — overrides the `<State dir>/cron/jobs.json` path. It is protected like the default, so it changes nothing about how you read jobs.
- `cron.runLog.maxBytes` / `cron.runLog.keepLines` — controls run-log retention. If the runs JSONL is unexpectedly short, history was pruned, not lost to a fault.
- `cron.sessionRetention` — how long completed cron sessions stick around before the session reaper clears them. A "missing" cron session JSONL may have been reaped.

## Picking the right surface for the symptom

A rough router — pick the smallest surface that can answer the question, then expand if it doesn't.

| Symptom | Start with |
| --- | --- |
| "Chat URL loads to empty / spinner" | `$PLAYER_ONE_STATE_DIR/sessions.db` + `session_index` (group 3 + 4). See `heal-chat-history`. |
| "History gone after a reset" | session_index `createdAt`, JSONL `.reset.<ts>` archives (group 3 + 4) |
| "Messages appear then vanish on refresh" | `sessions.data_json.sessionFile` vs `<sessionId>.jsonl` agreement (group 3). Recovery uses `oc_sessions_repoint` + `oc_sessions_reload` tools (toolset `temp-session-recovery-74`), with no runtime restart. See `heal-chat-history`. |
| "Gateway alive, every request 502 / WS 1006" | Process logs for invalid config, draining or OOM (group 1); compare `/health` warm-up with `/healthz` liveness (group 5) |
| "Everything is slow / no responses" | `debug.eventloop` first (group 2), then `[event-loop] blocked` lines (group 1), then `debug.profile.*` (group 2) |
| "Token spend looks wrong" | `debug_job_trace` and `debug_session_read(tokenAnalysis: true)` (group 2); `.prompt-capture.json` for the literal prompt (group 3) |
| "Agent silently not answering / no LLM reply" | Provider account expiry/reference, vault status and `usage` log lines. Check `migration_status` for legacy-exposed ENV/plaintext or an incomplete consumer conversion. If stored state is valid but calls still 401, the runtime auth snapshot may be stale: flush, do not restart. See `heal-models-providers`. |
| "Unknown model: `<provider>/<id>`" / retired model still in picker / refreshed token not taking effect / catalogue edit not showing | `1p.json` `models.providers` + `agents.defaults.model` (group 3) for stale rows/pins; the in-memory + `player-one-models` disk caches for staleness. Flush is the non-destructive fix; remove stale config rows first if the truth itself is wrong. See `heal-models-providers`. |
| "Fold not indexing" | fold log + `/providers/embedding` (group 1 + 5) |
| "Session spawn fails 1006 but other RPCs work" | workspace attachments size (group 3); event-loop blockage during the spawn (group 1 + 2) |
| "Skill list is stale after a deploy" | `sessions.data_json.skillsSnapshot` in `$PLAYER_ONE_STATE_DIR/sessions.db` (group 3). See dev-skills/operations/SKILL.md ‘stale skill snapshots’. |
| "Scheduled task didn't fire" | The `oc_cron` list (enabled? next fire? stagger?) + cron service log lines (group 1). Re-read the cron expression directly if it is suspect. |
| "Scheduled task fired but ran wrong / no answer / wrong tools" | `oc_cron` runs for `sessionKey` and `status` / `error`; then `debug_session_read(sessionKey: ...)` for the actual transcript and `.prompt-capture.json` for the literal prompt + tool list. See `cron-scheduling`. |
| "Scheduled task ran as a 'limited' / generic agent" | The job's `agentId` in the `oc_cron` list (correct? exists in `1p.json`?) and `payload.lightContext` (true skips workspace bootstrap). |
| "Scheduled task delivered nothing / wrong channel" | `oc_cron` runs `deliveryStatus` + `deliveryError`; the job's `delivery` in the list. Multi-channel runtimes require an explicit `delivery.channel`. See `cron-scheduling`. |

If the symptom doesn't match anything here, look at logs (group 1) for the last 5 minutes and the running process state (group 5 `/health` and `/healthz`, group 2 `debug.eventloop`) before guessing.

## Output

When you hand off to a recovery skill or to the operator, summarise:

- **Surface(s) checked** and what they showed (one line each).
- **IDs / paths** the next step will touch — sessionKey, sessionId, archive filename, workspace path.
- **Hypothesis** in one sentence (which surface is wrong, or which subsystem is degraded).
- **Next step** — the heal-* skill to load, or the specific operator question to ask if no pattern fits.
- **Risk** of the proposed next step (low/medium/high; reversible or not).

Keep it under a screen — the operator wants to know what to do, not read your investigation diary.

## What this skill is NOT

- It is not a fault catalogue. The known fault patterns live in the heal-* recovery skills; this one inventories the surfaces those skills read from.
- It does not mutate anything. The moment a fix involves writing, renaming, restarting, or POSTing — that's a recovery skill, not this one.
- It does not invent new fault categories. If the evidence doesn't add up, say so to the operator. Don't paper over an unknown symptom with the wrong heal-* skill.
