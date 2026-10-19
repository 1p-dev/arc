/**
 * The event loop turns after every test (platform-tests/setup.ts).
 *
 * vitest's worker-to-main RPC calls time out 60 s after they are sent unless
 * the worker's event loop reads the reply first, and the runner moves between
 * tests through promises alone. A file of synchronous tests therefore ran as
 * one stretch with no loop turn, and on the battery runners
 * unit/ci-battery-workflow.test.ts took 67-71 s, so slice 1/4 of tests-unit
 * failed with "[vitest-worker]: Timeout calling "onTaskUpdate"" while every
 * test passed. The setup hook bounds that stretch to one test.
 *
 * Each pair below queues a macrotask in one test without yielding and expects
 * it to have run when the next test starts. That only holds if the loop turned
 * in between.
 */
import { afterAll, describe, expect, it, vi } from "vitest";

// Taken when the file loads, before the second pair installs fake timers.
const { setImmediate: realSetImmediate } = globalThis;

describe("the event loop turns between one test and the next", () => {
  let turned = false;

  it("queues a macrotask and returns without yielding", () => {
    realSetImmediate(() => {
      turned = true;
    });
    expect(turned).toBe(false);
  });

  it("finds that macrotask already run when it starts", () => {
    expect(turned).toBe(true);
  });
});

// The setup hook must use a timer that vi.useFakeTimers() cannot replace. A
// faked setImmediate never fires, so a hook built on it would hang every test
// in a file that leaves fake timers installed until its 60 s hookTimeout.
describe("the turn still happens while a test has left fake timers installed", () => {
  let turned = false;

  // afterAll, not afterEach: the timers must still be fake when the setup
  // file's afterEach runs after each test here.
  afterAll(() => {
    vi.useRealTimers();
  });

  it("installs fake timers, queues a real macrotask and leaves both", () => {
    vi.useFakeTimers();
    realSetImmediate(() => {
      turned = true;
    });
    expect(turned).toBe(false);
  });

  it("finds that macrotask already run when it starts", () => {
    expect(vi.isFakeTimers()).toBe(true);
    expect(turned).toBe(true);
  });
});
