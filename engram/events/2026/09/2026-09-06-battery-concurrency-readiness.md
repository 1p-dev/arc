# The concurrency shape nobody could run, as a battery lane

2026-09-06, lane battery-concurrency-readiness.

## The gap

Two event-loop blocks shipped through green batteries: 9182 ms on 0.3.193 and
10628 ms on 0.3.194, each taking a Kubernetes readiness probe with it. Both were
found the same way, by a person driving concurrent turns at a tenant while
polling `/readyz` from inside the pod. Nothing in `scripts/test-all.sh` had that
shape, so nothing in the battery could have caught either, and the second was
worse than the release it was written to fix.

`runtime/src/gateway/concurrency-readiness.e2e.test.ts` is that shape, and the
`runtime-concurrency` lane runs it on every tag: a real gateway on a full boot,
six concurrent `chat.send` turns to six sessions, a `session_index.setProject`
and one real resource-pressure change inside the window, a `/readyz` probe every
250 ms, and the shakedown's three criteria. RED on the commit before the 194 fix
(2025 ms of blocked loop, five probes over a second); GREEN on main at 794 ms
and no probe over 870 ms.

## What the build of it taught

**A gateway suite can run a real turn to completion in process.** Nothing did
before: `gateway.test.ts` boots the real gateway against a mocked OpenAI
Responses provider and asserts only that the `agent` RPC answers "accepted".
`chat.send` acks `status: "started"` and never waits, so the completion signal is
`agent.wait {runId}` answering `status: "ok"` with `waitExpired: false` (the
runId IS the idempotencyKey). Cost: one cold full boot per worker, about 90 s on
the dev box, and every turn after it is seconds.

**Six turns that never reach a model settle exactly like six that do.** The
first build of this suite ran a whole green burst on the dev-fake provider
without a single model call: every turn died at `No API key found for provider
"player-one-dev-fake"` and settled anyway. Reproduced off the gateway:
`resolveApiKeyForProvider({provider, cfg})` resolves the inline
`models.providers.player-one-dev-fake.apiKey` from `models.json`, and the same call
without `cfg` throws the exact sentence the gateway logged, so the runner reaches
that resolver without a config carrying the key. Any suite that drives turns
needs a count of what the model server actually served; nothing else in it can
tell the difference.

The in-process fixture that does authenticate is `player-one-test-harness`:
`PLAYER_ONE_TEST_HARNESS_PROVIDER=1` makes `pi-model-discovery` register the provider
and start its loopback server, and `model-auth.ts` hands out its inert key by
provider name before any store lookup. No config entry, no credential wiring.

**A readiness probe must not run on the loop it is measuring.** An interval on
the main thread cannot be dispatched while that loop is blocked. Its callbacks
pile up and then all fire at once, each stamping a fresh `Date.now()`, so every
sample reads fast and the instrument reports the opposite of what happened. The
probe belongs on a worker thread, which is also what the kubelet actually is.
The same trap in reverse is a probe capped at the criterion: a request with a
1000 ms timeout reports 1000 ms for a ten-second stall, which is why the tenant
capture came back with "max 1003.3 ms" for a block of 10628 ms.

**The gateway's own log is the loop-block instrument.** `infra/event-loop-monitor.ts`
writes `[event-loop] blocked for Nms` at warn level, and under vitest the file
log defaults to silent (`PLAYER_ONE_TEST_FILE_LOG=1` lifts it, and the logger caches
its settings once, so `resetLogger()` has to run after the config is in place and
before the first line). Reading the number back from the log means the lane and a
tenant reading report the same quantity computed by the same code, rather than a
second implementation that could agree with the wrong thing.

**Vitest prints a file's console output only when the file fails.** Measured
three ways, including with `--silent=false` and the e2e config's own verbose
switch. A performance lane's margin is worth more than its verdict, so write it
to fd 1 (`fs.writeSync(1, ...)`), which is not intercepted.

**Memory pressure cannot be driven by configuration on a bare-metal box.**
`/sys/fs/cgroup/.../memory.max` reads `max`, so `limitBytes` is null, so
`fraction` is null, and a null fraction short-circuits to "ok" whatever the
thresholds say. The way in is a second `startResourceMonitor({ reader })` with an
injected reading: the subscriber registry is one global singleton, so its emits
reach the notice installers the boot subscribed, and only the reading is fake.
Choose a fraction between `elevated` (0.75) and `high` (0.85); above `critical`
the alert opens a guard chat with the main agent.

**A guard's fixture is sized by the defect, not by the tenant.** The tenant's
10628 ms was five sixths cold PVC I/O, which a box with a warm page cache cannot
reproduce at any size. What it can reproduce is the parse, so the fixture is
sized so the OLD code's cost is plainly over the criterion; because the fixed
code reads the transcript's two ends instead of parsing it, the same fixture
costs the green path nothing.
