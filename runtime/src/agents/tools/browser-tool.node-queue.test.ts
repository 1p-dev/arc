/**
 * The queue in front of a person's own browser: one call at a time per node, a clear refusal rather than a
 * hang when the wait is too long, and one failed call never blocks the next.
 */
import { describe, expect, it } from "vitest";
import { runOnBrowserNode } from "./browser-tool.node-queue.js";

const later = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

describe("calls to one browser node", () => {
  it("run one after another, in the order they came", async () => {
    const order: string[] = [];
    const call = (name: string, ms: number) =>
      runOnBrowserNode("brave", async () => {
        order.push(`${name} start`);
        await later(ms);
        order.push(`${name} end`);
        return name;
      });
    const answers = await Promise.all([call("a", 15), call("b", 1), call("c", 1)]);
    expect(answers).toEqual(["a", "b", "c"]);
    expect(order).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"]);
  });

  it("do not wait for calls to another node", async () => {
    let inFlight = 0;
    let most = 0;
    const call = (node: string) =>
      runOnBrowserNode(node, async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await later(10);
        inFlight -= 1;
      });
    await Promise.all([call("brave-1"), call("brave-2")]);
    expect(most).toBe(2);
  });

  it("go on after a call that failed, and hand its own error to its own caller", async () => {
    const failing = runOnBrowserNode("brave", async () => {
      throw new Error("node invoke timed out");
    });
    const next = runOnBrowserNode("brave", async () => "fine");
    await expect(failing).rejects.toThrow("node invoke timed out");
    await expect(next).resolves.toBe("fine");
  });

  it("are not sent once they have waited past the limit, and say so", async () => {
    let now = 0;
    const clock = { now: () => now, maxWaitMs: 30_000 };
    let release = (): void => {};
    const head = runOnBrowserNode(
      "brave",
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
      clock,
    );
    // The head is running before the clock moves, which is what makes it the one the others wait behind.
    await later(1);
    let sent = false;
    const waiting = runOnBrowserNode(
      "brave",
      async () => {
        sent = true;
      },
      clock,
    );
    const refused = expect(waiting).rejects.toThrow(
      /busy with another chat's calls for 31 seconds, so this call was not sent/,
    );
    now = 31_000;
    release();
    await head;
    await refused;
    expect(sent).toBe(false);
  });

  it("rejects a waiting caller promptly at maxWaitMs even while the head call is still running, and skips its task", async () => {
    let releaseHead = (): void => {};
    let headDone = false;
    const head = runOnBrowserNode(
      "brave-bounded",
      () =>
        new Promise<string>((done) => {
          releaseHead = () => {
            headDone = true;
            done("head-ok");
          };
        }),
      { now: Date.now, maxWaitMs: 5_000 },
    );
    await later(1);

    let expiredRan = false;
    const waiting = runOnBrowserNode(
      "brave-bounded",
      async () => {
        expiredRan = true;
        return "should-never-run";
      },
      { now: Date.now, maxWaitMs: 25 },
    );

    // Waiting caller fails at ~25 ms while the head is still stuck in flight.
    await expect(waiting).rejects.toThrow(/so this call was not sent/);
    expect(headDone).toBe(false);

    // Once the head finally finishes, the expired task is skipped and a later call runs normally.
    const next = runOnBrowserNode("brave-bounded", async () => "third-ok", { now: Date.now, maxWaitMs: 5_000 });
    releaseHead();
    await expect(head).resolves.toBe("head-ok");
    await expect(next).resolves.toBe("third-ok");
    expect(expiredRan).toBe(false);
  });
});
