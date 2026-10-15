import { describe, expect, it } from "vitest";
import { settleOffPathEntryWrites, trackOffPathEntryWrite } from "./off-path-entry-writes.js";

// A session-entry write started off the caller's path is owned: whoever removes
// the store it lands in can wait for it, including one started during the wait.

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function observe(settling: Promise<void>) {
  const seen = { settled: false };
  void settling.then(() => {
    seen.settled = true;
  });
  return seen;
}

/** A macrotask turn: every microtask a settled wait needs has run by then. */
function turn() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

// The registry is process-wide, so these cases resolve every write they start
// and assert only on writes of their own.
describe("off-path session-entry writes", () => {
  it("waits for every write in flight, and for one started while it waits", async () => {
    const first = deferred();
    const second = deferred();
    trackOffPathEntryWrite(first.promise);
    const seen = observe(settleOffPathEntryWrites());

    await turn();
    expect(seen.settled).toBe(false);
    trackOffPathEntryWrite(second.promise);
    first.resolve();
    await turn();
    expect(seen.settled).toBe(false);
    second.resolve();
    await turn();
    expect(seen.settled).toBe(true);
  });

  it("drops a failed write without failing the wait", async () => {
    const write = deferred();
    trackOffPathEntryWrite(write.promise);
    const settling = settleOffPathEntryWrites();
    write.reject(new Error("store unavailable"));
    await expect(settling).resolves.toBeUndefined();
    await expect(write.promise).rejects.toThrow("store unavailable");
  });
});
