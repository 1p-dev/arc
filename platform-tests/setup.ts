/**
 * Vitest setup, run in every test file's worker before the file itself:
 * loads .env.test for connection config, and takes the event loop through a
 * poll phase after every test.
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

const turn = () => new Promise<void>((done) => realSetImmediate(done));

// Take the event loop through a poll phase after every test, so the worker
// reads vitest's RPC replies between tests.
//
// The worker's calls to the main process (onTaskUpdate and the rest) each arm
// a 60 s timer when they are sent, and the reply only cancels it once the
// worker's event loop reads the IPC pipe, which it does in the poll phase. The
// runner moves from one test to the next through promises alone, so a file of
// synchronous tests (execFileSync, a synchronous fs walk) runs from its first
// test to its last without a poll phase. If that stretch passes 60 s, the next
// loop pass runs the expired timer before it polls, and the run fails with
// "[vitest-worker]: Timeout calling "onTaskUpdate"" although every test
// passed. That is what unit/ci-battery-workflow.test.ts did on the battery
// runners in October 2026, at 67-71 s against 34-37 s locally.
//
// Two turns, because one is not enough. A test that ends inside the poll phase
// (it last resumed from I/O or an RPC reply) has its setImmediate run in the
// check phase of the same loop pass, so the next test would start before the
// loop polls again. The second setImmediate is queued in a check phase, so it
// runs in the next pass, after that pass's poll phase.
//
// With this hook the longest stretch without a poll phase is one test and its
// hooks: its beforeEach and afterEach hooks and, where a describe block ends
// or starts, that block's afterAll or beforeAll. Each of those has its own
// 60 s timeout, so one that long on its own still fails visibly, but a test and
// its hooks that pass 60 s only together still trip the RPC timeout.
// That holds for tests that run one at a time; describe.concurrent is not
// covered. unit/vitest-event-loop-turns-between-tests.test.ts catches the
// likely regressions (no hook, a microtask hook, one turn, a fakeable
// setImmediate), though not every inadequate hook.
afterEach(async () => {
  await turn();
  await turn();
});
