/**
 * The event loop reaches a poll phase between one test and the next
 * (platform-tests/setup.ts).
 *
 * vitest's worker-to-main RPC calls time out 60 s after they are sent unless
 * the worker's event loop reads the reply first, which it does in the poll
 * phase, and the runner moves between tests through promises alone. A file of
 * synchronous tests therefore ran as one stretch with no poll phase, and on the
 * battery runners unit/ci-battery-workflow.test.ts took 67-71 s, so slice 1/4
 * of tests-unit failed with "[vitest-worker]: Timeout calling "onTaskUpdate""
 * while every test passed. The setup hook bounds that stretch to one test and
 * its hooks.
 *
 * Each pair below leaves work for the event loop at the end of one test,
 * without yielding, and expects it done when the next test starts. The first
 * leaves a macrotask, which any loop turn runs. The second ends inside the
 * poll phase with an I/O completion waiting, which only a later poll phase
 * handles: a hook with a single setImmediate fails it, because that
 * setImmediate runs in the same loop pass. The third leaves a macrotask with
 * fake timers installed, which fails if the hook uses a setImmediate that
 * vi.useFakeTimers() can replace.
 */
import { closeSync, openSync, read, stat } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

// Taken when the file loads, before the last pair installs fake timers.
const { setImmediate: realSetImmediate } = globalThis;

const sleepSync = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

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

// The worker reads an RPC reply only in a poll phase, and a test that resumed
// from I/O ends inside one. A threadpool completion stands in for the reply:
// libuv takes the completions that are ready when it starts handling them, so
// one that lands during the test waits for the next poll phase, as a reply
// that arrives on the IPC pipe during the test does.
describe("a poll phase comes between a test that ends inside one and the next test", () => {
  let handled = false;
  let fd: number | undefined;

  afterAll(() => {
    if (fd !== undefined) {
      closeSync(fd);
    }
  });

  it("ends inside the poll phase with an I/O completion waiting", async () => {
    // Resume from a threadpool completion, so the rest of this test runs
    // inside the poll phase that delivered it.
    await new Promise((done) => stat(import.meta.filename, done));
    fd = openSync(import.meta.filename, "r");
    const buffer = Buffer.alloc(1);
    read(fd, buffer, 0, 1, 0, () => {
      handled = true;
    });
    // Wait without yielding until the threadpool has read this file's first
    // byte ("/") into the buffer, and a little longer for it to signal the
    // loop, so the completion is waiting when the test ends. Waiting for the
    // read rather than for a fixed time makes a slow runner much less likely to
    // fail this; a threadpool thread paused for over 20 ms still could.
    const deadline = Date.now() + 10_000;
    while (buffer[0] === 0 && Date.now() < deadline) {
      sleepSync(1);
    }
    sleepSync(20);
    expect(buffer.toString()).toBe("/");
    expect(handled).toBe(false);
  });

  it("finds that completion already handled when it starts", () => {
    expect(handled).toBe(true);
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
