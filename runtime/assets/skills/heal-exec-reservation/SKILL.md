---
name: heal-exec-reservation
description: "Restore exec admission when protected exec-memory reservations remain after a command was cancelled, killed or removed. Diagnose reservation pressure, identify the exact owned exec session, terminate its complete process tree through the process tool, and verify that accounting settles without killing unrelated work. Tools: oc_resource_status, process. Triggers: exec reservation, exec admission blocked, protected reservation, command will not die, process kill did not release memory, stale exec, termination requested forever."
tags: [heal, exec, resources, processes, recovery, reservations]
tier: deferred
metadata:
  openclaw:
    emoji: "🧹"
---

# Heal Exec Reservation

Restore exec capacity without discarding useful work or editing memory accounting by hand.

## What is available

- Every non-sandboxed agent can load this skill and use its recovery tools. Sandboxed agents deliberately cannot inspect or control host processes.
- `oc_resource_status` reports actual memory pressure and protected exec reservations. Use `refresh: true` so stale ownership is reconciled before acting.
- Reservation data is a current snapshot. A later zero means earlier contention has cleared; normal exec waits briefly for reservation-only contention before returning a refusal.
- `process` lists the background exec sessions owned by this chat. Its list also recovers active supervisor-managed commands whose friendly session handle was lost.
- `process kill` terminates the complete managed process tree and succeeds only after the supervisor confirms exit.
- `process remove` also deletes the session record, but only after termination is confirmed. Prefer `kill` when the record is still useful for diagnosis.
- A refreshed status with zero reservations is real memory pressure, not reservation cleanup. Preserve running work and load `resource-guard`: its `gatewayMemory.diagnosis` says whether the pressure is even reducible, and when Easy's own process holds the memory, killing exec sessions costs work and frees nothing. If one genuinely small status or read-only shell command is still needed, call `exec` with `memoryClass: "lightweight"`; Easy hard-caps its complete process tree at 128 MiB while keeping the platform reserve unchanged.

## Recovery flow

1. Call `oc_resource_status` with `refresh: true`. Separate real memory pressure from admission blocked mainly by protected exec reservations.
   If reservations are already zero, stop this recovery flow and load `resource-guard` instead of killing work to manufacture exec headroom.
2. Call `process` with `action: "list"`. Match the reservation to an exact session by ownership, command and start time. Age alone does not make a command stale.
3. Preserve legitimate work. If a command is still useful, inspect it with `process log` or `process poll`; do not start another exec merely to check it.
4. For an abandoned or explicitly unwanted command, call `process kill` with that one session ID. Use `process remove` only when its record should also disappear.
5. Call `oc_resource_status` again with `refresh: true`. Recovery is complete only when the reservation count or reserved bytes fall, or exec admission is restored.

## Safety boundary

Never kill an unrelated process to compensate for reservation pressure. Never use a blanket process-name kill, raw `kill`, or manual accounting release when an owned `process` session exists.

If termination is not confirmed, the reservation remains but the session handle is preserved for another attempt. Report the session ID and the failed confirmation. If a reservation survives refresh and has no matching process row in this chat, stop and report an ownership invariant failure; another chat or the platform operator must resolve it.
