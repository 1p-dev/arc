# Lock grant wakes: interrupt steering and pre-delivery staleness drop (T-1210, 2026-12-11)

## Root cause

Two lock-wait incidents shared one two-part defect in `locks` + `session-input`:

1. `locks/validate.ts` defaults `wakeMode` (`on_expire`) to `"wake"`, and `locks/notice.ts` previously omitted `steerMode` unless `row.wakeMode === "interrupt"`. In `agents/session-input/service.ts`, only `steerMode: "interrupt"` calls `kickInterrupt`; FIFO-only rows wait for `drainNow`, which excludes sessions currently in `inFlightSessions`. Any waiter that stayed in a running FIFO turn doing prep work while queued never received its `granted` notice until that turn finished (10 and 25 minutes late in the two observed cases), even while `teammate_send` (`steerMode: "interrupt"`) steered into the same running turns.
2. Once `locks/sweeper.ts` handed `lock:<claimId>:granted` to `session_input_queue` and cleared `locks.notice`, ending the claim (`releaseLock`, `breakLock`, `endSessionClaims`, `sweepDueLocks`) never cancelled that queued notice, and `session-input` had no pre-delivery check verifying the claim was still held. When the long turn finally ended, `worker=fifo` dispatched a fresh turn telling the worker it held a lock it had already released while another session held it.

## Invariants established

- `locks/notice.ts`: `granted` notices always carry `steerMode: "interrupt"` regardless of `on_expire` (active turns receive the grant at the next tool-call seam; idle sessions fall through to FIFO immediately). `on_expire` still governs timeout and break notices.
- `locks/store.ts`: `isLockClaimHeld(id, now)` checks `state = 'held' AND expires_at > now` by primary key.
- `locks/sweeper.ts` + `locks/service.ts`: `deliverOne` drops an owed `granted` notice before enqueueing if `!isLockClaimHeld(row.id, now)`, and ending a held claim (release, break, or expiry) best-effort cancels `lock:<claimId>:granted` via `cancelSystemSessionInput` (`agents/session-input/system-delivery.ts`).
- `agents/session-input/service.ts` + `gateway.ts`: narrow `shouldDropBeforeDelivery` hook wired only for `lockGrantClaimId(item.payload.input)` (`kind: "system", type: "lock", data.event: "granted"`). Checked right before `trySteer` (on both FIFO and interrupt paths) and again right before `runTurn` (catching claims that end while an armed steer waits). Stale grants are settled with a `dropped` receipt (`evt=session-input-dropped-before-delivery reason=stale-lock-grant`); non-grant lock notices and all other deliveries are untouched.
