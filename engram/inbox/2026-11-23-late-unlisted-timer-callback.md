# A fired timer callback stays listed, and says when it is late (T-aadc9215833d, 23 Nov 2026)

**What happened:** on 20 Nov 2026 a one-shot timer due at 11:18 was missing from `timer list` at 11:30 and reached its chat at 11:36:11. The gateway was up throughout. The gateway logs for that day are gone.

**Cause, from the code, not the logs:** the scheduler fires a `sessionInput` timer by queueing its callback for the chat (`gateway/server-cron.ts`, `deliverSessionInput`). A queued receipt counts as `ok`, so a one-shot's job is deleted at once (`cron/service/timer.ts`, `applyJobResult`). A chat in a turn takes a queued system input only when that turn ends, unless a steer gets into the run at that instant (a run in a tool call declines it). The chat was in a turn at 11:30 (it called `timer list`), so the likely story is: fired on time at 11:18, job deleted, callback waited in `session_input_queue` until the turn ended at about 11:36. The load governor (#138) cannot explain the empty list: a deferred job keeps its row, and `listPage` filters nothing. It also only acts on memory pressure, not disk IO.

**What would confirm it:** the cron run log for job `867bd982-d18d-47c8-846a-3f648f3f17bf` (a `finished` entry with `runAtMs` near 11:18 says the scheduler was on time); the worker chat's transcript (one turn spanning 11:18 to 11:36, and the callback entry's `data.firedAtMs`).

**Fix (`arc/T-aadc9215833d-late-unlisted-timer`):** `cron.callbacks` reads a chat's queued timer callbacks (`agents/session-input/queued-timer-callbacks.ts`); the timer tool lists them as `waiting-for-chat` and shows governor deferrals. A callback a minute or more late opens with a line saying when it was due and where the time went, and logs `evt=timer_callback_late` (`agents/session-input/timer-callback-lateness.ts`). `data.scheduledAtMs` is now a one-shot's own `at`, since a deferral or retry moves `nextRunAtMs`.

**Not done:** a fired callback still cannot be cancelled once queued; the cancel says so. The callback still waits for the chat's turn: delivering it into the running turn is a steering change with wider reach.
