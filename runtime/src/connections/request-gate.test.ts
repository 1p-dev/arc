import { describe, expect, it } from "vitest";
import { createConnectionRequestGate } from "./request-gate.js";

/** A call that stays open until the test lets it go, and records when it ran. */
function heldCalls() {
  const running: string[] = [];
  const finished: string[] = [];
  const releases = new Map<string, () => void>();
  const call = (name: string) => async () => {
    running.push(name);
    await new Promise<void>((resolve) => releases.set(name, resolve));
    finished.push(name);
    return name;
  };
  const release = async (name: string) => {
    releases.get(name)?.();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { running, finished, call, release };
}

const dropbox = (maxConcurrent = 1) => ({ connectionId: "item-1", adapter: "dropbox", maxConcurrent });

describe("the gate on connections request", () => {
  it("lets one call at a time reach a connection whose limit is one, the rest in the order they came", async () => {
    const gate = createConnectionRequestGate();
    const { running, call, release } = heldCalls();
    const all = Promise.all([gate(dropbox(), call("a")), gate(dropbox(), call("b")), gate(dropbox(), call("c"))]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(running).toEqual(["a"]);

    await release("a");
    expect(running).toEqual(["a", "b"]);
    await release("b");
    expect(running).toEqual(["a", "b", "c"]);
    await release("c");
    await expect(all).resolves.toEqual(["a", "b", "c"]);
  });

  it("holds each connection to its own limit, and one connection never waits on another", async () => {
    const gate = createConnectionRequestGate();
    const { running, call, release } = heldCalls();
    const two = dropbox(2);
    const other = { connectionId: "item-2", adapter: "box", maxConcurrent: 1 };
    const all = Promise.all([gate(two, call("a")), gate(two, call("b")), gate(two, call("c")), gate(other, call("x"))]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(running.toSorted()).toEqual(["a", "b", "x"]);

    for (const name of ["a", "b", "x", "c"]) {
      await release(name);
    }
    await all;
  });

  it("gives the place on when a call fails", async () => {
    const gate = createConnectionRequestGate();
    const failing = gate(dropbox(), async () => {
      throw new Error("provider said no");
    });
    const after = gate(dropbox(), async () => "next");
    await expect(failing).rejects.toThrow("provider said no");
    await expect(after).resolves.toBe("next");
  });

  it("refuses a caller that fans out past what can wait, as the caller's to fix", async () => {
    const gate = createConnectionRequestGate();
    const { call, release } = heldCalls();
    const first = gate(dropbox(), call("first"));
    const waiting = Array.from({ length: 32 }, (_, index) => gate(dropbox(), async () => index));
    await expect(gate(dropbox(), async () => "one too many")).rejects.toMatchObject({
      name: "ConnectionFailure",
      code: "invalid_request",
    });
    await release("first");
    await first;
    await Promise.all(waiting);
  });
});
