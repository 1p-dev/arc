# A scheduled job acts as whoever created it

**Date:** 2026-11-13. Ruling (Arc, Frank): a scheduled job acts as whoever created it, outside only when its creator was outside or cannot be found; a job made in the dashboard's scheduler is the operator's. Lands in b92d30f205 (4.0.25, roll 40).

- Every cron payload kind carries `origin`: `agentTurn`, `sessionInput`, `systemEvent`. The isolated run passes `messageOrigin: hook ?? job.payload.origin ?? "cron"`, so `cron` now means "a scheduled job whose creator is unknown" (outside for pins and compaction, devices as before).
- Creation paths: the timer and cron tools stamp the setting run's origin; `cron.add` from a chat UI connection (`isChatUiClient`) stamps `operator`; any other connection may not state one; an update keeps it, a kind change included. The CLI (`1p cron add`) stamps none.
- `2026-11-13-message-origin-stamps` only read timers and main-session jobs, so dev-host's 12 `agentTurn` jobs were left and the marker said "adopted". `2026-11-13-scheduled-job-origins` reads every kind; a job with no session but `createdBy.provider === "webchat"` (made in the scheduler) is the operator's. A migration that misses a kind is marked anyway: count the kinds a store actually holds before trusting "nothing to convert".
- Roll 38's "a cron run can exec but its pin is refused": every isolated run then carried `cron`, whoever created the job, so the refusal came from the rule, not from that job's creator (its creator is its `sessionKey`/`createdBy` on dev-host, which I could not read).
- Not done: notices into a cron session itself still carry `cron` (`noticeOriginForSession`).
