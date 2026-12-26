---
name: active-runs
description: "How the runtime tracks in-flight agent runs and detects restarts that interrupted one, and how to inspect that state with the oc_active_runs tool. Load when a chat looks hung mid-response, a run seems to have vanished without an answer, the operator sees a 'runtime restarted' notice in their chat, or you need to confirm whether a restart abandoned a run."
color: amber
emoji: "🫀"
vibe: A run that dies with the process leaves a fingerprint. Read the fingerprint instead of guessing.
metadata:
  player-one:
    emoji: "🫀"
    always: false
tier: deferred
tags: [heal, runs, gateway-restart, diagnosis, sessions, knowledge]
disable-model-invocation: true
---

# Active runs — in-flight run tracking and restart detection

## What's available

- **The in-flight set.** The runtime records every chat run it starts in a small file, `$PLAYER_ONE_STATE_DIR/active-runs.json`, and removes it when the run ends (success, error, or abort). A chat turn that a stop cut short keeps its entry, so the next runtime can resume it. Each entry: `sessionKey`, `runId`, `startedAt`, and the `instanceId` of the runtime process that started it. Each runtime start, an in-process restart included, gets a fresh `instanceId`.
- **`oc_active_runs`** (toolset `sessions`) — read-only view of that set.
  Optional `sessionKey` param to filter to one conversation. Returns the entries
  with `ageMs` plus `distinctInstances`.
- **The Active agents page.** `/manage/active-agents/by-project` is the operator's
  current-process view of genuinely live, stoppable conversations. It groups
  them by project, links to each chat, and has a **Stop agent** control that
  preserves the conversation and partial reply.
- **Stop, then resume.** A deploy or a pod roll stops the runtime (SIGTERM), and a restart (SIGUSR1) restarts it. Either way the runtime waits for turns in flight (15 s for a stop, 90 s for a restart), ends the rest, and writes a `gateway-restart` notice into each cut-short chat, marked as a stop or a restart (the operator sees it in-line). The chat's entry stays in the set, stamped with when it was cut short.
- **The boot scan.** When a runtime starts, it reads the set for entries from an older `instanceId`, and for each such chat it queues one automatic continuation: a second `gateway-restart` notice that starts a turn to finish the interrupted work. So a stop notice followed by a restart notice means the runtime came back and the turn is being resumed. A turn cut short more than 24 hours before the boot is not resumed: its notice says so, and the next message continues the chat. After three consecutive restarts in one recovery chain the continuation tells the agent to stop, and after four the runtime starts no turn; the next message continues the chat.
- **The lazy fallback.** If the boot scan could not hand an entry over, the session's next run writes the notice and clears the entry instead.

## A reply that stops moving

- **A silent model stream ends on its own.** A provider stream that has started and then sends nothing for five minutes is ended, and the turn moves to the next fallback model, as a first-content stall does. The log line is `provider mid-stream stall`.
- **The stuck notice.** When a running turn makes no progress at all for five minutes (no model output, no tool starting or finishing; `diagnostics.stuckSessionWarnMs` sets it), its chat shows "This reply looks stuck" with a pointer to Stop, the log gets a `stuck session:` warning, and a `chat.reply.stuck` event is kept in the events store, which survives a restart. The notice goes the moment the turn moves again or ends (`chat.reply.stuck.cleared`). It never stops the turn: only Stop does. A turn that has not made its first request yet reads "This reply looks stuck: it hasn't started yet." there, with no pointer to Stop. A notice that stays up with no fallback after it usually means a tool that never returned.

## How to read the output

- `distinctInstances > 1` — the runtime restarted while runs were in flight. The boot scan normally resumes older-instance entries and removes them, so one that remains is a continuation the boot could not hand over; its notice surfaces when its session is next used.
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

Plain language: "the system restarted while it was writing that reply; your message history is intact and it picked the work up again when it came back." If no restart notice followed the stop notice, it has not come back yet, or could not resume: "just ask again." Never narrate instanceIds, JSON files, or run plumbing.
