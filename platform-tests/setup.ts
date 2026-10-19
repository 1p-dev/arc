/**
 * Vitest setup, run in every test file's worker before the file itself:
 * loads .env.test for connection config, and turns the event loop once after
 * every test.
 */
import { resolve } from "node:path";
import { config } from "dotenv";
import { afterEach } from "vitest";

config({ path: resolve(import.meta.dirname, ".env.test") });

// Captured before any test can fake or stub it. vi.useFakeTimers() replaces
// setImmediate on globalThis and in node:timers by default, and a file that
// leaves fake timers installed would otherwise hang this hook until its
// timeout.
const { setImmediate: realSetImmediate } = globalThis;

// Give the event loop one real turn after every test, so the worker reads
// vitest's RPC replies between tests.
//
// The worker's calls to the main process (onTaskUpdate and the rest) each arm
// a 60 s timer when they are sent, and the reply only cancels it once the
// worker's event loop reads the IPC pipe. The runner moves from one test to
// the next through promises alone, so a file of synchronous tests (execFileSync,
// a synchronous fs walk) runs from its first test to its last without a single
// loop turn. If that stretch passes 60 s, the next turn runs the expired timer
// before it reads the reply, and the run fails with "[vitest-worker]: Timeout
// calling "onTaskUpdate"" although every test passed. That is what
// unit/ci-battery-workflow.test.ts did on the battery runners in October 2026,
// at 67-71 s against 37 s locally.
//
// With this hook the longest stretch is one test and its hooks. A single test
// that long already fails its own 60 s testTimeout, so a real hang stays
// visible. unit/vitest-event-loop-turns-between-tests.test.ts pins both
// properties.
afterEach(() => new Promise<void>((done) => realSetImmediate(done)));
