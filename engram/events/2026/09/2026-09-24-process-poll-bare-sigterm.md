> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A background command stopped by the memory guard reached process poll as a bare SIGTERM (#811)

2026-09-24, investigation lane sigterm for a80.

## Symptom

A helper of main on dev-host ran two Remotion test renders with `exec`, one yielded (`yieldMs: 10000, timeout: 400`) and one `background: true, timeout: 600`. Both died about 16 s in, during encoding. The helper is an orchestrated run, so it has no completion callback and polls with `process`. Both polls answered `Process exited with signal SIGTERM.` and nothing else; the second also returned `exitCode: 0` in `details`. The helper reported "a bare SIGTERM, cause unknown".

## Cause

The exec memory guard. Ruled out by evidence: exec timeouts (400 s and 600 s), a gateway restart (MainPID unchanged from 13:12:25Z, kills at 13:17:17Z and 13:17:59Z), the kernel OOM killer (no kernel log, cgroup `oom_kill 0`), a tool-call abort (a yielded exec ignores it), `process kill`, main's own commands and the disk safeguard (it would also have aborted the helper's run, which kept going). The same render had been stopped twice in the foreground by the guard with the proper message, at 1,735 and 1,867 MiB against 1,638 MiB.

Two facts explain the symptom:

1. `killProcessTree(pid, { graceMs: 0 })`, which the supervisor uses for every forced stop including the memory guard's "SIGKILL" request, sends SIGTERM to the group first and SIGKILL a tick later. The shell dies of the SIGTERM. So a runtime stop always reads as `signal SIGTERM`, whoever asked for it. The governance concept's "SIGKILL" wording describes the request, not the signal the command sees.
2. `runExecProcess` built the explanation in `buildExecExitOutcome` but gave it only to the foreground result and the interactive callback. `markExited` kept the code and signal, not the reason, so `process poll` (both its live and finished branches) could not say who stopped the run.

## Fix (branch `lane/exec-kill-reason`)

`markExited` takes an optional `exitFailure: { kind, reason }`; exec passes the bare reason (the new `explanation` field on a failed outcome, the reason without the command's output); `FinishedSession` keeps it; `process poll` appends it after the signal line and returns `failureKind`, `reason` and `exitSignal` in `details`. A killed run no longer reports `exitCode: 0`. Regression test: `runtime/src/agents/bash-tools.process.forced-exit.test.ts` runs `sleep 30` under the real supervisor with a 1 KiB limit and polls it live and after exit (Linux only).

## Forensics recipe

- Helper and main transcripts: `sessions.db`, `spawnedBy` = main's session key, then extract only `exec`/`process` tool calls and results with timestamps.
- Gateway restarts: `systemctl --user show openclaw-gateway -p ExecMainStartTimestamp -p MainPID`.
- OOM: `journalctl -k` for the window, and the service cgroup's `memory.events`.
- Memory trend: `<state>/resource-monitor/history.db`, table `resource_samples` (10 s, cgroup working set) and `resource_events`.
- The guard itself logs nothing, and the supervisor's `memory-limit` record is in memory only and not exposed after exit. Proof is by elimination until a log line exists (follow-up on #811).

## Follow-ups (same branch, same day)

- **Stop log line.** `process/supervisor/supervisor.ts` now writes one `process/supervisor` line per runtime stop: `stopped command: reason=<memory-limit|overall-timeout|no-output-timeout|disk-safeguard|manual-cancel> runId=... sessionId=... pid=... elapsed=...` plus `measured=<MiB> limit=<MiB>` (memory), `limit=<s>` (timeout) or `silent=<s> limit=<s>` (no output), and the command's first 60 characters with secret shapes masked over the whole text first. `warn`, except `manual-cancel` at `info`. Logged once per run, never for a command that exits by itself. Grep the journal for `stopped command:`.
- **Disk safeguard and cancel explanations.** `formatExecFailureReason` has `disk-safeguard` and `manual-cancel` kinds; they no longer fall through to "Command aborted by signal SIGTERM". The sentences live in `agents/bash-tools.exec-stop-reasons.ts` (no imports), which `agents/memory/turn-failures.ts` also reads, so both stay platform stops (no save-the-lesson banner) without a second copy.

## RSS sum versus PSS (measured, not changed)

The guard sums `VmRSS` over the tree, which counts Chrome's shared pages (libraries, shared memory) once per process. Measured locally with the same `chromium_headless_shell-1228` the helper used, a shell with headless Chromium beneath it drawing a 1080p canvas page, comparing the guard's sum with `Pss` from `/proc/<pid>/smaps_rollup`:

| Tabs | Processes | VmRSS sum (guard) | PSS sum | USS | RSS/PSS |
| --- | --- | --- | --- | --- | --- |
| 1 | 7 | 416 MiB | 188 MiB | 95 MiB | 2.21 |
| 2 (Remotion concurrency 2) | 8 | 578 MiB | 255 MiB | 120 MiB | 2.26 |
| 4 | 10 | 890 MiB | 380 MiB | 209 MiB | 2.34 |

PSS at 4 tabs splits into anon 156, file 105 and shmem 119 MiB. dev-host's own history agrees in shape: the gateway cgroup rose by roughly 700 MiB at its 10 s samples during renders the guard stopped at 1,735 and 1,867 MiB (the 10 s samples can miss a peak). Node and ffmpeg are mostly private memory, so a whole Remotion tree over-counts by less than Chrome alone. No data survives on dev-host from the stops themselves; no Chrome was running there to measure.

Proposal, awaiting a decision because it changes what the budget effectively allows: measure each process in the tree by `Pss` from `smaps_rollup` where the kernel provides it (4.14 and later), falling back to `VmRSS` per process when the file is unreadable, keeping fail-open. The budget numbers stay; a Chrome workload would get roughly twice the headroom it has now. Pinning test: `process/process-tree-memory.test.ts` with a fixture proc root where two children each have `VmRSS` 100 MiB and `Pss` 40 MiB (sum 80 MiB, not 200), plus one without `smaps_rollup` that falls back to its `VmRSS`. Measurement script: a ten-line walk of `/proc/*/status` for the tree plus `smaps_rollup` per member.

## Current retrieval

- an internal note
