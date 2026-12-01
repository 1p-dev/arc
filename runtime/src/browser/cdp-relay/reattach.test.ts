/**
 * When a relay that ended is worth attaching again, and the loop that does it. The only relays worth it are
 * the ones whose tab the extension took back; every other end is somebody's decision or a browser that went.
 */
import { describe, expect, it, vi } from "vitest";
import { RELAY_REATTACH_DELAYS_MS, relayWasTakenBack, runWithReattach } from "./reattach.js";

const ended = (reason: string | null, targetId = "TAB-1") => ({
  closed: reason !== null,
  closedReason: reason,
  targetId,
  repliesDelivered: 0,
});

const taken = "SIDEKICK_TARGET_NOT_FOUND: Player One is not attached to a tab.";

describe("which ended relays are attached again", () => {
  it.each([
    ["SIDEKICK_TARGET_NOT_FOUND: Player One is not attached to a tab. Attach first.", true],
    // Easy Rider refusal codes are no longer accepted.
    ["RIDER_TARGET_NOT_FOUND: Easy Rider is not attached to a tab", false],
    // The person's own Cancel on the banner, a closed tab or DevTools looks the same: not ours to undo.
    ["the browser detached the tab", false],
    ["SIDEKICK_TARGET_NOT_FOUND: tab 12 is closed", false],
    ["SIDEKICK_PAUSED_BY_USER: the person took control", false],
    ["SIDEKICK_SITE_NEVER_CAPTURED: this site is never captured", false],
    ["SIDEKICK_CONSENT_DENIED: the person said no", false],
    ["the browser disconnected", false],
    ["another chat began working in this browser", false],
    ["this chat named another of the person's tabs", false],
    ["the chat finished with this browser", false],
  ])("%s -> %s", (reason, expected) => {
    expect(relayWasTakenBack(ended(reason))).toBe(expected);
  });

  it("is never true of a relay that is still up", () => {
    expect(relayWasTakenBack({ closed: false, closedReason: null })).toBe(false);
    expect(relayWasTakenBack({ closed: false, closedReason: taken })).toBe(false);
  });
});

describe("running a call again over a fresh relay", () => {
  function harness(runs: Array<"ok" | "taken" | "other">, attachedTargets: string[] = []) {
    const sleeps: number[] = [];
    const sessions: Array<{ id: number; endpoint: ReturnType<typeof ended> }> = [{ id: 0, endpoint: ended(null) }];
    const ran: number[] = [];
    let n = 0;
    return {
      sleeps,
      ran,
      sessions,
      go: () =>
        runWithReattach({
          session: sessions[0],
          run: async (session) => {
            ran.push(session.id);
            const outcome = runs[ran.length - 1] ?? "ok";
            if (outcome === "taken") {
              // The relay ends under the call, as the extension taking the tab looks.
              session.endpoint = ended(taken);
              throw new Error("closed");
            }
            if (outcome === "other") {
              throw new Error("a route failure that is not the relay's");
            }
            return `answer ${session.id}`;
          },
          attach: async () => {
            n += 1;
            const next = { id: n, endpoint: ended(null, attachedTargets[n - 1] ?? "TAB-1") };
            sessions.push(next);
            return next;
          },
          discard: async () => {},
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
    };
  }

  it("is 100, 250 and 500 ms, three tries", () => {
    expect(RELAY_REATTACH_DELAYS_MS).toEqual([100, 250, 500]);
  });

  it("runs once when nothing went wrong", async () => {
    const h = harness(["ok"]);
    await expect(h.go()).resolves.toBe("answer 0");
    expect(h.sleeps).toEqual([]);
  });

  it("drops once: waits 100 ms and answers from the second relay", async () => {
    const h = harness(["taken", "ok"]);
    await expect(h.go()).resolves.toBe("answer 1");
    expect(h.sleeps).toEqual([100]);
    expect(h.ran).toEqual([0, 1]);
  });

  it("drops twice: waits 100 and 250 ms and answers from the third", async () => {
    const h = harness(["taken", "taken", "ok"]);
    await expect(h.go()).resolves.toBe("answer 2");
    expect(h.sleeps).toEqual([100, 250]);
  });

  it("drops every time: three tries, then the last error", async () => {
    const h = harness(["taken", "taken", "taken", "taken"]);
    await expect(h.go()).rejects.toThrow("closed");
    expect(h.sleeps).toEqual([100, 250, 500]);
    expect(h.ran).toEqual([0, 1, 2, 3]);
  });

  it("does not attach again for a failure that is not the relay's", async () => {
    const h = harness(["other"]);
    await expect(h.go()).rejects.toThrow("not the relay's");
    expect(h.sleeps).toEqual([]);
  });

  it("does not run a call again when the browser had answered a command of it before the relay went", async () => {
    // It may have clicked or typed: a second time is not the same call.
    const session = { endpoint: ended(null) };
    const run = vi.fn(async () => {
      session.endpoint = { ...ended(taken), repliesDelivered: 1 };
      throw new Error("closed after a click");
    });
    const attach = vi.fn(async () => session);
    await expect(
      runWithReattach({ session, run, attach, discard: async () => {}, sleep: async () => {} }),
    ).rejects.toThrow("closed after a click");
    expect(run).toHaveBeenCalledTimes(1);
    expect(attach).not.toHaveBeenCalled();
  });

  it("does not use a relay that landed on another tab, and lets it go", async () => {
    const discard = vi.fn(async () => {});
    const session = { endpoint: ended(taken) };
    const run = vi.fn(async () => {
      throw new Error("closed");
    });
    await expect(
      runWithReattach({
        session,
        run,
        attach: async () => ({ endpoint: ended(null, "OTHER-TAB") }),
        discard,
        sleep: async () => {},
      }),
    ).rejects.toThrow("closed");
    expect(discard).toHaveBeenCalledTimes(1);
    expect(run, "the call was not sent to the other tab").toHaveBeenCalledTimes(1);
  });

  it("lets the attach's own refusal through, as it is", async () => {
    const refusal = new Error("SIDEKICK_SITE_NEVER_CAPTURED: no");
    const session = { endpoint: ended(taken) };
    await expect(
      runWithReattach({
        session,
        run: async () => {
          throw new Error("closed");
        },
        attach: async () => {
          throw refusal;
        },
        discard: async () => {},
        sleep: async () => {},
      }),
    ).rejects.toBe(refusal);
  });
});
