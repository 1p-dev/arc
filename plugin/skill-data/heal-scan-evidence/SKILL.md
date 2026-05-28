---
name: heal-scan-evidence
description: "Evidence-gathering reference for an in-container heal/debug agent. Inventories the debug surfaces available without source-code access: process logs (gateway, fold, sidecar), built-in debug tools (debug_session_*, debug_job_trace, logs_query, debug.eventloop, debug.profile.*), on-disk state (JSONL transcripts, sessions.json, auth-profiles.json, workspaces, openclaw.json), SQLite indexes (orchestration.db), and localhost HTTP endpoints (sidecar /health, fold admin). Read this when the operator reports something broken and you need to know WHERE to look. Read-only — names sources, does not mutate."
color: slate
emoji: "🔎"
vibe: You're inside the container. No source code, plenty of state. Know which surface answers which question before you start grepping.
metadata:
  openclaw:
    emoji: "🔎"
    always: false
tier: core
tags: [heal, diagnostic, logs, evidence, debug, surfaces, scanner]
disable-model-invocation: true
---

# Where to look when something is broken

You're an agent running inside the gateway container. You do not have the source code, but you have the running process, its logs, its on-disk state, its SQLite indexes, and a set of debug RPCs/tools registered by the plugin. This skill names those surfaces so you can pick the right one before you start digging.

**Always read-only.** No mutation, no restarts, no config edits. Mutation lives in the heal-* recovery skills.

## What you have access to

| Path | What's there |
| --- | --- |
| `$OPENCLAW_STATE_DIR` | Agent state: sessions, transcripts, sessions.json, auth-profiles, workspaces |
| `$HOME/.openclaw` | OpenClaw home: jobs DB, plugin state, skill-data snapshots, `cron/jobs.json`, `cron/runs/<jobId>.jsonl` |
| Workspace dirs under `$HOME/.openclaw/workspaces/` | Per-workspace files, attachments, `.prompt-capture.json` |
| `localhost:18789` (gateway) | The gateway WS endpoint (your own process) |
| `localhost:3030` (fold) | Fold admin API (when fold is co-deployed) |
| `localhost:8080` (sidecar) | Sidecar `/health`, `/api/auth/*` |
| Plugin tools registered in your agent | `debug_session_list`, `debug_session_read`, `debug_job_trace`, `logs_query` |

What you do NOT have: the running source, the Helm chart, the deploy manifest, anything outside the container.

## The five evidence groups

### 1 — Process logs

Where the gateway, fold, and sidecar write their own running commentary. Best for: timeline questions ("what happened at HH:MM"), repeated error patterns, blocked-event-loop detection.

**Plugin log query (preferred — structured, fielded):**

```
logs_query(job: "<jobId>", since: "1h")
logs_query(component: "orch", evt: "stale-active-run", since: "1d")
logs_query(component: "orch", level: "warn", since: "6h")
```

`logs_query` carries tagged fields (`component`, `evt`, `job`, `run`, `task`, `session`). Bare-metal hosts only — containerised deploys log to stdout and `logs_query` has no source.

**Raw process logs (when `logs_query` is not available):**

The exact command depends on how this instance is deployed — find the gateway/fold/sidecar process logs through whatever mechanism the runtime exposes (journald unit, docker stdout, k8s container, log file under `/var/log`). What to grep for:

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

**Gateway debug RPCs (callable via the WS RPC client or from a paired device):**

```
debug.eventloop                       -- { lagMs, respondMs, uptime, memoryMB }
session_index.usage(windowHours: 5)   -- aggregated session token usage
debug.profile.start / debug.profile.stop
```

`debug.eventloop` is instant and never blocks — first thing to call when "everything feels slow". `debug.profile.start` → trigger slow op → `debug.profile.stop` writes a `.cpuprofile` to `/tmp` you can copy out and open in Chrome DevTools.

### 3 — On-disk state files

Source of truth for content (transcripts, config, auth, snapshots). Use when an index claims one thing but the user reports another — disk wins.

**Session transcripts:**

```
$OPENCLAW_STATE_DIR/agents/<agentId>/sessions/<sessionId>.jsonl
                                              <sessionId>.jsonl.reset.<ISO>     -- archived after /reset
                                              <sessionId>.jsonl.deleted.<ts>   -- archived after delete
```

JSONL: first line is the `type: "session"` header (with `id` and `createdAt`), the rest is event-by-event. To probe size and head: `wc -l <file>` then read the header line. Match a header `createdAt` against `session_index.createdAt` to identify which archive belongs to which sessionKey after a reset.

**The file-based session index:**

```
$OPENCLAW_STATE_DIR/agents/<agentId>/sessions/sessions.json
```

JSON object keyed by sessionKey, holds `sessionId`, `sessionFile`, `updatedAt`, `skillsSnapshot`, telemetry. The gateway resolves sessionKey → JSONL through this. **`skillsSnapshot` here is the cause of stale skill lists after a deploy** — see OPERATIONS.md.

**Auth profiles:**

```
$OPENCLAW_STATE_DIR/agents/<agentId>/agent/auth-profiles.json
```

OAuth tokens (Anthropic, Google, etc), client IDs, expiry timestamps. Stale `expires` or missing `refresh` is the typical "agent silently can't reach LLM" cause. In Docker deploys two tree copies are symlinked to one canonical file — if you see divergent copies, the unification at startup was bypassed.

**Runtime config:**

```
$HOME/.openclaw/openclaw.json
```

Channels, providers, schedules, plugin entries. Invalid keys here are the #1 cause of "gateway listener dead, sidecar /health still green" after a SIGUSR1 reload. Check the gateway logs for the rejected key.

**Workspace files (per-workspace evidence):**

```
$HOME/.openclaw/workspaces/<workspace>/
  ├── attachments/                    -- uploads; large size here can block session-spawn
  ├── .prompt-capture.json            -- the last prompt sent to the LLM (only after a message)
  └── <files the agent has been given>
```

`du -sh attachments` and a `find -size +20M` give you the "is this workspace blocking the event loop during session list/spawn?" answer. `.prompt-capture.json` is how you confirm what the LLM actually saw on the last turn (system prompt + tool definitions, after the plugin's hooks ran).

### 4 — SQLite databases

Structured indexes. Read with `sqlite3` — never mutate from here.

**Plugin orchestration DB:**

```
$HOME/.openclaw/jobs/orchestration.db
```

Tables to know:

- `session_index` — sessionKey → sessionId, title, messageCount, createdAt, updatedAt, deletedAt. Cross-check against `sessions.json` — disagreement on `sessionId` = chat-history fault (see `heal-chat-history`).
- `jobs`, `runs`, `tasks`, `activities` — what `debug_job_trace` reads. Useful directly for "show me every task claimed by worker X" / "list active jobs by status".

Common quick checks:

```
sqlite3 -header "$HOME/.openclaw/jobs/orchestration.db" \
  "SELECT sessionKey, sessionId, messageCount, datetime(updatedAt) updated, deletedAt
   FROM session_index WHERE sessionKey LIKE '%<fragment>%';"

sqlite3 -header "$HOME/.openclaw/jobs/orchestration.db" \
  "SELECT id, status, datetime(createdAt) created FROM jobs ORDER BY createdAt DESC LIMIT 20;"
```

**Search indexer DB** (if deployed): application-specific path — typically `<search-indexer-data-dir>/search-indexer.db`. Rebuilt from scratch on `rm` + container restart, so corruption here is recoverable.

### 5 — Localhost HTTP endpoints

Co-deployed sidecars exposed only inside the container. Useful when a subsystem's own admin API is the fastest answer.

**Sidecar (ASP.NET, port 8080):**

```
curl -s http://localhost:8080/health        -- pod-level readiness signal
```

`/health` returning 200 while the gateway listener is dead on 18789 is the "kubelet won't restart, every UI call returns 502" trap.

**Fold admin API (port 3030):**

```
curl -s -H "Authorization: Bearer $ADMIN_API_KEY" \
  http://localhost:3030/providers/embedding   -- empty array = fold paused
curl -s -H "Authorization: Bearer $ADMIN_API_KEY" \
  http://localhost:3030/health
```

`providers/embedding` returning `[]` together with `providers_unavailable` in the fold log = pattern "fold paused, needs an embedding provider configured". Recovery is fold-side, not gateway-side.

**Gateway (port 18789):**

The WS endpoint — call it via a WS RPC client (e.g. `ws-rpc.cjs`) to reach the `debug.*` RPCs above. CLI-token auth gets `operator.read`; write-scope RPCs need a paired Ed25519 device identity. See OPERATIONS.md for that path.

## Scheduled jobs (cron)

Scheduled tasks ("crons") have their own state tree separate from regular sessions and add two questions to the usual triage: did the schedule fire? and once it fired, did it run as the right agent with the skills/tools it needed? The config / authoring rules live in the **`cron-scheduling`** skill — load that one for delivery modes, session targets, payload shapes, validation rules. This section is the read-only debug surface only.

**Schedule store — `~/.openclaw/cron/jobs.json`:**

The canonical list of scheduled jobs. Each entry carries the `jobId`, `name`, `schedule` (`at` / `every` / `cron` + tz), `agentId` (which agent the job is bound to — may be absent, in which case the gateway falls back to the default agent), `sessionTarget` (`main` / `isolated` / `current` / `session:<custom>`), `payload` (`systemEvent` for main, `agentTurn` for isolated/custom), `delivery` (`announce` / `webhook` / `none`), and `enabled`. Edit only with the gateway stopped — the gateway loads it into memory and writes it back on changes.

**Per-job run log — `~/.openclaw/cron/runs/<jobId>.jsonl`:**

Append-only JSONL of completed runs. Each line has `ts`, `runAtMs`, `durationMs`, `status` (`ok` / `error` / `skipped`), `summary`, `error`, `deliveryStatus`, `deliveryError`, **`sessionId`**, **`sessionKey`**, telemetry (`tokens`, `model`, `provider`), and `nextRunAtMs`. Capped at ~2 MB / 2000 lines by default (pruned in place). The `sessionId` + `sessionKey` fields are the bridge into groups 3 + 4: they tell you exactly which transcript the cron run wrote, and you can read it with `debug_session_read(sessionKey: "...")` or by following the JSONL on disk.

**The session the cron actually runs in:**

- `sessionTarget: "isolated"` — sessionKey is `cron:<jobId>`, resolved via the regular agent-store session-key logic. Each run starts a **fresh sessionId** (no conversation carry-over), so the JSONL is short and self-contained.
- `sessionTarget: "session:<custom-id>"` — persistent named session. Subsequent runs reuse the sessionId until session reset policy kicks in (`session.ts` evaluates freshness on each run).
- `sessionTarget: "main"` — the cron only enqueues a system event; the actual run is the next heartbeat in the main session. The main session's JSONL holds the work, not a separate cron one.
- `sessionTarget: "current"` — resolved to `session:<sessionKey>` at job-creation time (the chat where the cron was created). Treat as a named session afterwards.

Once you have the sessionKey from the run log, the rest of the inspection is the standard session-debug path (groups 2 + 3 + 4).

**Did the schedule actually fire? — cron service logs (group 1):**

Look in the gateway logs for entries tagged `cron:` (or `[cron]`). The service emits at arm time ("scheduled", with next fire), at fire time, and on completion. Absence of fire-time entries near the expected timestamp means the schedule itself did not arm — typical causes are a parse error in the cron expression (`openclaw doctor --fix` will surface this) or `enabled: false` on the job. The schedule's `staggerMs` (up to 5 min for top-of-hour patterns) shifts fires deterministically — don't conclude the timer is broken until you've accounted for that.

**Did the right agent run with the right skills/tools?**

This is the critical "passthrough vs full agent" question. Two things to check, both already in surfaces you have:

1. **Which agent was the cron bound to?** `jobs.json[<jobId>].agentId` — and cross-check it against `openclaw.json` (`agents.<id>` block) to confirm the agent exists with the configuration you expect. A missing `agentId` falls back to the default agent, which is often *not* what the user wanted. A typo'd `agentId` also falls back silently.
2. **Did the run skip the workspace bootstrap?** `jobs.json[<jobId>].payload.lightContext` — when `true`, the cron runs in a **lightweight mode that does not inject the workspace bootstrap files** (AGENTS.md, SOUL.md, etc.). The agent still loads its configured skills + tools from `openclaw.json`, but the project-specific bootstrap context is gone. Symptom: cron behaves like a generic agent that doesn't know what project it's in. If `lightContext` is unset or `false`, full bootstrap is injected.

To confirm what the LLM actually saw on a given cron run:

- Find the run in `runs/<jobId>.jsonl` → grab the `sessionKey`.
- The workspace dir for that session contains a `.prompt-capture.json` written after the run — that's the **literal system prompt + tool definitions** the LLM received. If skills are missing from the prompt or the tool list is shorter than expected, the agent config or the `lightContext` flag is the cause.
- `sessions.json[<sessionKey>].skillsSnapshot` holds the cached skill list for the agent in that session — useful for confirming which skills the runtime believes apply to this agent. A stale snapshot after a skill deploy is the usual "my new skill isn't being loaded" cause (see OPERATIONS.md "stale skill snapshots").

**Triggering a cron manually (to test it end-to-end):**

A scheduled task can be fired on demand — useful for confirming "does it actually work?" without waiting for the next scheduled fire. Available surfaces:

- **Gateway RPC: `cron.run`** — params `{ jobId, mode: "force" | "due" }`. `force` runs the job *now* even if disabled or not due (default). `due` only runs if the scheduler considers it currently due. Result includes a runId you can match against the next entry in `runs/<jobId>.jsonl`. Write-scope — needs a paired Ed25519 device identity (e.g. via `openclaw-test`), not the bare shared-token RPC client.
- **Agent `cron` tool** — if the agent's tool policy includes the cron tool (see `cron-scheduling`), it can call `cron.run` directly via tool-use. This is the path for an in-tenant agent that wants to self-test a schedule.
- **CLI: `openclaw cron run <jobId>`** — equivalent to `cron.run` with `mode: "force"`. Available if the `openclaw` binary is on PATH inside the container.

Related RPCs you'll usually want around a manual trigger:

- `cron.list` — list jobs with their jobIds (filter by enabled/disabled, search by name). Read-scope.
- `cron.status` — scheduler-level status. Read-scope.
- `cron.runs` — page through the run log. Either `{ jobId, limit, status }` for one job or `{ scope: "all", limit }` across every job. Read-scope. This is the easiest way to confirm "did my forced run land, and what did it do?" without parsing the JSONL by hand.

The manual run goes through the same code path as a scheduled fire — it writes to the same `runs/<jobId>.jsonl`, opens the same `sessionTarget` session, applies the same `lightContext` setting. So once the manual run has a row in the run log, every surface in this skill applies to it identically.

**Config knobs worth knowing about during debug:**

- `cron.store` — overrides the `~/.openclaw/cron/jobs.json` path. If `jobs.json` is empty where you expect crons, check `openclaw.json` for an override.
- `cron.runLog.maxBytes` / `cron.runLog.keepLines` — controls run-log retention. If the runs JSONL is unexpectedly short, history was pruned, not lost to a fault.
- `cron.sessionRetention` — how long completed cron sessions stick around before the session reaper clears them. A "missing" cron session JSONL may have been reaped.

## Picking the right surface for the symptom

A rough router — pick the smallest surface that can answer the question, then expand if it doesn't.

| Symptom | Start with |
| --- | --- |
| "Chat URL loads to empty / spinner" | sessions.json + session_index (group 3 + 4) — see `heal-chat-history` |
| "History gone after a reset" | session_index `createdAt`, JSONL `.reset.<ts>` archives (group 3 + 4) |
| "Messages appear then vanish on refresh" | sessions.json `sessionFile` vs `<sessionId>.jsonl` agreement (group 3). Recovery uses `sessions.repoint` + `sessions.reload` RPCs — no gateway restart needed. See `heal-chat-history`. |
| "Gateway alive, every request 502 / WS 1006" | Process logs for invalid-config / draining / OOM (group 1); sidecar /health vs gateway 18789 (group 5) |
| "Everything is slow / no responses" | `debug.eventloop` first (group 2), then `[event-loop] blocked` lines (group 1), then `debug.profile.*` (group 2) |
| "Token spend looks wrong" | `debug_job_trace` and `debug_session_read(tokenAnalysis: true)` (group 2); `.prompt-capture.json` for the literal prompt (group 3) |
| "Agent silently not answering / no LLM reply" | `auth-profiles.json` expiry (group 3); provider-key env vars; `usage` log lines (group 1) |
| "Fold not indexing" | fold log + `/providers/embedding` (group 1 + 5) |
| "Session spawn fails 1006 but other RPCs work" | workspace attachments size (group 3); event-loop blockage during the spawn (group 1 + 2) |
| "Skill list is stale after a deploy" | `sessions.json.skillsSnapshot` (group 3); see OPERATIONS.md "stale skill snapshots" |
| "Scheduled task didn't fire" | `jobs.json` (enabled? next fire? stagger?) + cron service log lines (group 1). Cross-check `openclaw doctor --fix` parse output if the cron expression is suspect. |
| "Scheduled task fired but ran wrong / no answer / wrong tools" | `runs/<jobId>.jsonl` for `sessionKey` and `status` / `error`; then `debug_session_read(sessionKey: ...)` for the actual transcript and `.prompt-capture.json` for the literal prompt + tool list. See `cron-scheduling`. |
| "Scheduled task ran as a 'limited' / generic agent" | `jobs.json[<jobId>].agentId` (correct? exists in `openclaw.json`?) and `payload.lightContext` (true skips workspace bootstrap). |
| "Scheduled task delivered nothing / wrong channel" | `runs/<jobId>.jsonl` `deliveryStatus` + `deliveryError`; `jobs.json[<jobId>].delivery`. Multi-channel gateways require an explicit `delivery.channel`. See `cron-scheduling`. |

If the symptom doesn't match anything here, look at logs (group 1) for the last 5 minutes and the running process state (group 5 sidecar /health, group 2 `debug.eventloop`) before guessing.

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
