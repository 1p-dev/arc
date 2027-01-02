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
      /busy with earlier calls for 31 seconds, so this call was not sent/,
    );
    now = 31_000;
    release();
    await head;
    await refused;
    expect(sent).toBe(false);
  });

  it("says another chat's calls only when a different chat is holding the browser", async () => {
    let now = 0;
    const clock = { now: () => now, maxWaitMs: 30_000 };
    let release = (): void => {};
    const head = runOnBrowserNode(
      "brave-other-chat",
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
      clock,
      { sessionKey: "agent:main:aa:chat-1" },
    );
    await later(1);
    const waiting = runOnBrowserNode("brave-other-chat", async () => "never", clock, {
      sessionKey: "agent:main:aa:chat-2",
    });
    const refused = expect(waiting).rejects.toThrow(
      /busy with another chat's calls for 31 seconds, so this call was not sent/,
    );
    now = 31_000;
    release();
    await head;
    await refused;
  });

  it("does not blame another chat when earlier calls from the same chat hold the browser", async () => {
    let now = 0;
    const clock = { now: () => now, maxWaitMs: 30_000 };
    let release = (): void => {};
    const head = runOnBrowserNode(
      "brave-same-chat",
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
      clock,
      { sessionKey: "agent:main:aa:chat-1" },
    );
    await later(1);
    const waiting = runOnBrowserNode("brave-same-chat", async () => "never", clock, {
      sessionKey: "agent:main:aa:chat-1",
    });
    const refused = waiting.catch((err: unknown) => err);
    now = 31_000;
    release();
    await head;
    const error = await refused;
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toMatch(/busy with earlier calls from this chat for 31 seconds, so this call was not sent/);
    expect(message).not.toMatch(/another chat/i);
  });

  it("says waiting for access when earlier calls in the same turn failed on SIDEKICK_TAKEOVER_REQUIRED", async () => {
    let now = 0;
    const clock = { now: () => now, maxWaitMs: 60_000 };
    const takeoverError = () =>
      new Error(
        "SIDEKICK_TAKEOVER_REQUIRED: Arc asked to use the page in front of you and nobody answered. Ask them to allow it in the prompt, then try again.",
      );
    let rejectFirst = (): void => {};
    let rejectSecond = (): void => {};
    let firstStarted = (): void => {};
    let secondStarted = (): void => {};
    const onFirstStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const onSecondStart = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const chat = { sessionKey: "agent:main:aa:chat-1", clearsFailure: true };

    // Five parallel snapshots in one turn while the permission prompt sits unanswered:
    // the first two wait 30s each and fail with SIDEKICK_TAKEOVER_REQUIRED; the rest hit 60s.
    const first = runOnBrowserNode(
      "brave-prompt",
      () => {
        firstStarted();
        return new Promise<never>((_resolve, reject) => {
          rejectFirst = () => reject(takeoverError());
        });
      },
      clock,
      chat,
    );
    const second = runOnBrowserNode(
      "brave-prompt",
      () => {
        secondStarted();
        return new Promise<never>((_resolve, reject) => {
          rejectSecond = () => reject(takeoverError());
        });
      },
      clock,
      chat,
    );
    const rest = [3, 4, 5].map(() => runOnBrowserNode("brave-prompt", async () => "not-sent", clock, chat));

    const firstCatch = first.catch((err: unknown) => err);
    const secondCatch = second.catch((err: unknown) => err);
    const restCatches = rest.map((call) => call.catch((err: unknown) => err));

    await onFirstStart;
    now = 30_000;
    rejectFirst();
    await onSecondStart;
    now = 60_001;
    rejectSecond();

    const firstErr = await firstCatch;
    const secondErr = await secondCatch;
    expect(firstErr instanceof Error ? firstErr.message : "").toContain("SIDEKICK_TAKEOVER_REQUIRED");
    expect(secondErr instanceof Error ? secondErr.message : "").toContain("SIDEKICK_TAKEOVER_REQUIRED");
    for (const settled of restCatches) {
      const error = await settled;
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : "";
      expect(message).toMatch(
        /waited 60 seconds while an earlier call was still waiting for the person to allow access/,
      );
      expect(message).toContain("so this call was not sent");
      expect(message).not.toMatch(/another chat/i);
    }
  });

  it("keeps the access-wait reason across a non-attaching call and clears it once a page call succeeds", async () => {
    const structuredTakeover = Object.assign(new Error("nobody answered"), {
      details: { nodeError: { code: "SIDEKICK_TAKEOVER_REQUIRED" } },
    });
    let releasePrompted = (): void => {};
    let promptedStarted = (): void => {};
    const onPromptedStart = new Promise<void>((resolve) => {
      promptedStarted = resolve;
    });
    const chatPage = { sessionKey: "agent:main:aa:chat-1", clearsFailure: true };
    const chatTabs = { sessionKey: "agent:main:aa:chat-1", clearsFailure: false };

    const first = runOnBrowserNode(
      "brave-prompt-clear",
      async () => {
        throw structuredTakeover;
      },
      { now: Date.now, maxWaitMs: 5_000 },
      chatPage,
    );
    // A non-attaching call (such as GET /tabs) does not prove access was allowed.
    const tabs = runOnBrowserNode(
      "brave-prompt-clear",
      async () => "tabs-ok",
      { now: Date.now, maxWaitMs: 5_000 },
      chatTabs,
    );
    const prompted = runOnBrowserNode(
      "brave-prompt-clear",
      () => {
        promptedStarted();
        return new Promise<string>((resolve) => {
          releasePrompted = () => resolve("allowed-now");
        });
      },
      { now: Date.now, maxWaitMs: 5_000 },
      chatPage,
    );

    const firstCatch = first.catch((err: unknown) => err);
    await onPromptedStart;
    await firstCatch;
    await expect(tabs).resolves.toBe("tabs-ok");

    // Enqueued while `prompted` is still in flight; expires promptly at 25 ms with the access-wait message.
    const timedOut = runOnBrowserNode(
      "brave-prompt-clear",
      async () => "not-sent",
      { now: Date.now, maxWaitMs: 25 },
      chatPage,
    );
    const timedOutErr = await timedOut.catch((err: unknown) => err);
    expect(timedOutErr instanceof Error ? timedOutErr.message : "").toMatch(
      /while an earlier call was still waiting for the person to allow access/i,
    );

    // Queue a slow call BEFORE releasing `prompted`, so `prompted` succeeding clears lastFailure mid-queue.
    let releaseSlow = (): void => {};
    let slowStarted = (): void => {};
    const onSlowStart = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const slow = runOnBrowserNode(
      "brave-prompt-clear",
      () => {
        slowStarted();
        return new Promise<string>((resolve) => {
          releaseSlow = () => resolve("slow-ok");
        });
      },
      { now: Date.now, maxWaitMs: 5_000 },
      chatPage,
    );
    releasePrompted();
    await expect(prompted).resolves.toBe("allowed-now");
    await onSlowStart;

    const laterWait = runOnBrowserNode(
      "brave-prompt-clear",
      async () => "not-sent",
      { now: Date.now, maxWaitMs: 25 },
      chatPage,
    );
    const laterErr = await laterWait.catch((err: unknown) => err);
    releaseSlow();
    await expect(slow).resolves.toBe("slow-ok");
    const laterMessage = laterErr instanceof Error ? laterErr.message : "";
    expect(laterMessage).toMatch(/busy with earlier calls from this chat/i);
    expect(laterMessage).not.toMatch(/allow access|another chat/i);
  });

  it("does not leak the earlier chat or prompt details when another chat waits behind SIDEKICK_TAKEOVER_REQUIRED", async () => {
    let now = 0;
    const clock = { now: () => now, maxWaitMs: 30_000 };
    let rejectFirst = (): void => {};
    let firstStarted = (): void => {};
    const onFirstStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const first = runOnBrowserNode(
      "brave-prompt-privacy",
      () => {
        firstStarted();
        return new Promise<never>((_resolve, reject) => {
          rejectFirst = () => reject(new Error('SIDEKICK_TAKEOVER_REQUIRED: denied on "Private Payroll Tab"'));
        });
      },
      clock,
      { sessionKey: "agent:main:aa:secret-chat-id", clearsFailure: true },
    );
    const other = runOnBrowserNode("brave-prompt-privacy", async () => "not-sent", clock, {
      sessionKey: "agent:main:aa:other-chat",
      clearsFailure: true,
    });
    const firstCatch = first.catch((err: unknown) => err);
    const otherCatch = other.catch((err: unknown) => err);
    await onFirstStart;
    now = 31_000;
    rejectFirst();
    await firstCatch;
    const error = await otherCatch;
    const message = error instanceof Error ? error.message : "";
    expect(message).toMatch(/waited 31 seconds while an earlier call was still waiting for the person to allow access/);
    expect(message).not.toContain("Private Payroll Tab");
    expect(message).not.toContain("secret-chat-id");
    expect(message).not.toMatch(/another chat/i);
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
