# /health readiness read: a timer racing an async read loses to a stalled event loop

Date: 2026-09-13. Source: lane fix-231-gateway, 0.3.230 shakedown abnormality 1 (#716 follow-up).

## What was seen

On every tenant rolled to 0.3.230, 1.2 s after a cold boot logged `readiness marker written to /tmp/gateway-ready`, `/health` logged `readiness files rewritten from in-process state (/health found /tmp/gateway-ready.json unreadable while warm-up is ready in-process)`. The files were fine.

## Mechanism

`runtime/src/gateway/player-one-auth-http.ts` reads the readiness JSON with `await readFile` raced against a timer (`DEFAULT_PLAYER_ONE_AUTH_WARMUP_READ_TIMEOUT_MS`, 750 ms). A booting gateway stalls its event loop for seconds (the boot steps run synchronously; stalls under one second are not logged by the `[event-loop] blocked` detector). When the loop resumes, Node runs the timers phase before the poll phase delivers the completed read, so the race answers the timer's value even though the read finished. The self-heal treated that as an unreadable file and rewrote the pair.

General form: any `Promise.race([io, timer])` on a process that blocks its loop for longer than the timer answers "timed out" for I/O that completed. A timeout says nothing about the resource. Report it as its own outcome, never as the resource's state.

## Fix

- `readWarmupState` returns `{ state, timedOut }`; on a timeout with the process ready in memory, `/health` answers ready, settles, logs `read timed out after Nms ... readiness files left as written`, and does not rewrite.
- Both readiness files are written beside their path and renamed over it (`replaceFileAtomically` in `runtime/src/platform/gateway-warmup.ts`), JSON first then marker, so a reader never sees a truncated document.

Tests: `runtime/src/platform/gateway-warmup.readiness.test.ts` ("the readiness pair is replaced, never written in place"), `runtime/src/gateway/player-one-auth-http.test.ts` ("answers ready but leaves the files alone when the read merely timed out").
