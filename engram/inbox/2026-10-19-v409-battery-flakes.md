# Three v4.0.9 battery flakes: a straggling boot writer, a one-second wait and a per-line scan (2026-10-19)

Lane `lane/battery-flakes`. Battery run 39223343472 at 8f9092a460 failed three tests whose code had not changed. Each was a test fault, reproduced locally, and fixed in the test: 14e64bdcde, d26e56a5bc, 813973fb52.

## Gateway suites: the first boot's config writers outlive the test that started them

`runtime/src/gateway/server.reload.test.ts` > "routes a direct Slack config write through secret activation and channel restart" failed with `ConfigWriteConflictError: Config write candidate has no source baseline`.

The first gateway boot in a vitest process runs config writers it never waits for: `tools-denied` (`bootTime(...).catch(() => {})` in the plugin registration), `core-agents-provision` and `plugin-data-migration`. Later boots in the same process run only `dev-fake-provider-reconcile`. `server.close()` does not wait for them, so under load one finishes after its test has ended and writes into the NEXT test's config root, which `installGatewayTestHooks` has just wiped: the path is the same for every test, and the writer resolves it when it runs. In the gateway harness the boot read is mocked (`readGatewayBootConfigSnapshot` returns plain objects), so the active secrets snapshot's `sourceConfig` carries no write baseline, and a `writeConfigFile` candidate built from it only succeeds as a first create (#450). Once a straggler had created the file, the write was refused, correctly.

Reproduction: hold `ensureToolsDenied` until a global flag the test sets, then wait for the config file to exist before the test's write. The old test fails with the CI error every time. A timing-only repro, a 650 ms sleep before `ensureToolsDenied`'s `mutateConfigFile`, hit it once in three delays.

Fix: write through `mutateConfigFile` (a fresh read under the lock), and count the reloader routing that brings this write's Slack block in (previous source without it, new source with it), exactly once, because a straggler's own refresh also reaches the reloader. It still fails with the routing skipped, the routing doubled, or the hot reload not restarting the channel.

Any gateway test that writes config, or counts config refreshes, in the second or a later test of a file can meet the same straggler. It cannot be waited for from the next test: the writer may not have entered the config lock queue yet.

## sessions_send loopback: dispatch after acceptance against vi.waitFor's one second

`runtime/src/gateway/server.sessions-send.test.ts` > "returns after acceptance while the target turn is still running" failed with "expected 0 to be greater than 0". After acceptance the session-input queue stores the send, claims it and hands it to the agent handler, which saves the session entry before it dispatches (SQLite writes on each step). Measured locally: 82 to 92 ms from acceptance to the agent command. The wait was `vi.waitFor`'s default 1000 ms; passing battery runs show the whole test at 0.7 to 2.4 s. A 1.5 s delay in the queue's drain reproduces the CI message with the old wait. The wait now has the file's 10 s `SESSION_SEND_E2E_TIMEOUT_MS`, and fails at 10 s when the queue never drains.

## UI: the lazyWithRetry scan was its own slow path

`ui/src/test/lazy-with-retry.test.ts` > "all load through lazyWithRetry, never plain React.lazy" timed out at 18.2 s (5 s budget). It is synchronous: it split all of `ui/src` (1,112 files, about 271,000 lines, 11 MB) and built an object plus a `path.relative` call per line, 743 ms locally under vitest. Earlier ui lanes logged it at 0.5 to 3 s. It now prefilters each file's text with `/lazy\s*\(/` and splits only the matching files (one today): 46 ms locally. A planted `lazy(` and `React.lazy(` still fail it; a comment mentioning `lazy(` does not.

## How often

Lane logs stream into the job output only from about 2026-10-15T20:00Z, so earlier runs cannot be checked. Since then, across the battery runs whose lanes ran these files (about 15 distinct executions of each gateway test, 6 of the ui lane), each test failed once, all three in run 39223343472.

## Tooling notes

- Gateway suites set the logger silent, and `console.log` from a test did not reach the vitest output here; trace with `process.getBuiltinModule("node:fs").appendFileSync(<file>, ...)` instead.
- The pre-commit secret scan checks added lines only: a pre-existing `appToken: "test-app-token"` passes until the line is touched, and then needs `// secret-scan-ok: synthetic test value`.
- Type-aware oxlint on a `ui/` file: the ui package has no `oxlint-tsgolint`. From `ui/`, `OXLINT_TSGOLINT_PATH=<repo>/runtime/node_modules/.bin/tsgolint ../runtime/node_modules/.bin/oxlint --type-aware --type-check <file>` works and reports a planted TS2322. From `runtime/`, a `../ui/...` path is refused ("PATH must not contain '..'").
