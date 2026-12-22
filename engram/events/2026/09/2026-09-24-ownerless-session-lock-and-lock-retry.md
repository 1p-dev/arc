> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# An exit between creating a session lock and writing its owner lost the resumed turn (#816)

**Found by** the #813 live probe on dev-host, 2026-09-24, on build `bb1f1f934`. After a `systemctl --user restart` (15:07:11Z) the #813 fix worked: the stop notice landed under `…:gateway-interruption:…`, the marker survived, and boot logged `gateway restart recovery: found=1 queued=1`. The resumed turn then failed at 15:07:47Z with `session file locked (timeout 10000ms): unknown …/agents/agent-test-1/sessions/sessions.json.lock`, and consume-on-claim dropped it.

**Mechanism.** `acquireSessionWriteLock` (`runtime/src/agents/session-write-lock.ts`) creates the lock with `fs.open(lockPath, "wx")` and only then writes `{ pid, createdAt, starttime }`. The exiting gateway took the agent's session-store lock 170 ms after the drain ended the turn (15:07:26.850Z, a 0-byte file) and exited before the write. Process-exit cleanup (`releaseAllLocksSync`) only removed locks already in `HELD_LOCKS`, which a half-created lock is not. An ownerless lock went stale only by mtime after the caller's `staleMs`, which is 30 s for the session store (`runtime/src/config/sessions/store.ts`), while the store's acquire timeout is 10 s. Boot recovery starts the resumed turn about 11 s after the restart, inside that window.

**Fix (branch `lane/session-lock-ownerless`).**
- Half-created locks are tracked in a process-scoped `CREATING_LOCKS` map. Process-exit and signal cleanup remove them, and no waiter in the same process ever reclaims one.
- A waiter that watches the same lock file (same `dev:ino`) stay without an owner for `DEFAULT_OWNERLESS_STALE_MS` (5 s) takes it, after re-reading it once. It is the waiter's own observation, not the file's mtime, so a network volume with a skewed server clock cannot make a fresh file look old. Why 5 s: the gap is one `open(wx)` then one ~100-byte write with no fsync, well under a millisecond on a healthy disk. Thread-pool queueing, dirty-page throttling or a stalled network or overlay volume on a Kubernetes node can stretch it, but not realistically to seconds for a write that small. Event-loop stalls can, but they only delay the creating process, whose own locks are exempt. It must also sit well inside the store's 10 s acquire timeout, which a test pins. Locks with an owner keep the existing age rule.
- The lock timeout is a typed `SessionWriteLockTimeoutError`, and `isSessionWriteLockTimeoutError` also recognises the canonical message after a caller re-wraps it.
- The session-input service re-queues a consume-on-claim input once when its turn fails on a lock timeout (`requeueAfterLockTimeout`). It only gets there if the entry never reached the transcript, since a persisted turn is finished as processed first, so nothing of the turn ran. The copy carries the key suffix `:lock-retry` (`sessionInputLockRetryKey` in `session-input/types.ts`), is not claimable for 30 s (`LOCK_RETRY_DELAY_MS`, past the store's 30 s stale rule, so it gets through even if the ownerless watch never fires), and is never re-queued again. The store's `enqueue` gained an `availableAt` option for the delay. `registerGatewayRestartRecoveryRun` strips the suffix, so the copy keeps its restart chain and loop count.

**Tests (all failed first).** `session-write-lock.test.ts`: ownerless lock taken after the watch; never one this process is creating; half-created lock removed at exit; default below 10 s; timeout recognised when re-wrapped. `session-input/service.test.ts`: one delayed re-queue, never a second. `active-runs.test.ts`: the lock-retry copy keeps the recovery chain.

**Probe gotcha for the re-run.** The resumed turn's run id is the queue row's random `runDispatchId`, not `${runId}:gateway-restart:${instanceId}`. The #813 probe's harness check compared against the latter and has to look for any harness request after the restart instead.

## Current retrieval

- an internal note
- [session input delivery](../../../concepts/projects/session-input-delivery.md)
- an internal note
