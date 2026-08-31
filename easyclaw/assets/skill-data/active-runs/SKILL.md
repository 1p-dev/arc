---
name: active-runs
description: "How the gateway tracks in-flight agent runs and detects restarts that interrupted one, and how to inspect that state with the oc_active_runs tool. Load when a chat looks hung mid-response, a run seems to have vanished without an answer, the operator sees a 'gateway restarted' notice in their chat, or you need to confirm whether a restart abandoned a run."
color: amber
emoji: "🫀"
vibe: A run that dies with the process leaves a fingerprint. Read the fingerprint instead of guessing.
metadata:
  openclaw:
    emoji: "🫀"
    always: false
tier: deferred
tags: [heal, runs, gateway-restart, diagnosis, sessions, knowledge]
disable-model-invocation: true
---

# Active runs — in-flight run tracking and restart detection

## What's available

- **The in-flight set.** The gateway records every chat run it starts in a small
  file, `$OPENCLAW_STATE_DIR/active-runs.json`, and removes it when the run ends
  (success, error, or abort). Each entry: `sessionKey`, `runId`, `startedAt`, and
  the `instanceId` of the gateway process that started it. Each gateway process
  gets a fresh `instanceId` at boot.
- **`oc_active_runs`** (toolset `sessions`) — read-only view of that set.
  Optional `sessionKey` param to filter to one conversation. Returns the entries
  with `ageMs` plus `distinctInstances`.
- **The Active agents page.** `/manage/active-agents/by-project` is the operator's
  current-process view of genuinely live, stoppable conversations. It groups
  them by project, links to each chat, and has a **Stop agent** control that
  preserves the conversation and partial reply.
- **The lazy restart notice.** When a session gets its next run, the gateway
  checks the set for a leftover entry on that session from an older `instanceId`.
  That can only mean the previous run died with its process — a restart
  interrupted it mid-response. The gateway then writes a `gateway-restart`
  system entry into the transcript (the operator sees it as an in-line notice)
  and clears the stale entry. There is no boot-time scan; detection happens on
  the session's next turn.

## How to read the output

- `distinctInstances > 1` — the gateway restarted while runs were in flight.
  Entries with the older instanceId are abandoned; each will surface its
  restart notice when its session is next used.
- An entry whose `ageMs` is far beyond a normal turn (minutes for a chat that
  answers in seconds) — the run is stuck or its end event was lost. Cross-check
  with `oc_sessions_history` on that sessionKey before concluding.
- Empty set — nothing in flight; a "hung" chat is then a UI/connection symptom,
  not a run symptom (back to the troubleshooting checklist).

## What this is not

- Not a kill switch. The tool only reads. The operator can stop a live run
  from its chat or the Active agents page; there is no general assistant tool
  for stopping an arbitrary operator conversation.
- Not the job/worker ledger — task workers are `worker_list` / `worker_status`.
- The set is best-effort bookkeeping for diagnosis; the transcript remains the
  source of truth for what the user actually saw.

## Talking to the operator

Plain language: "the system restarted while it was writing that reply — the
answer was lost, but your message history is intact; just ask again." Never
narrate instanceIds, JSON files, or run plumbing.
