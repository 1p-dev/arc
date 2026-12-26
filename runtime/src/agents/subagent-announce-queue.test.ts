import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AnnounceQueueItem,
  type AnnounceQueueSettings,
  enqueueAnnounce,
  resetAnnounceQueuesForTests,
} from "./subagent-announce-queue.js";

const neverGivesUp = async () => {
  throw new Error("the queue gave up on a result");
};

function createRetryingSend() {
  const prompts: string[] = [];
  let attempts = 0;
  let resolved = false;
  let resolveSecondAttempt = () => {};
  const waitForSecondAttempt = new Promise<void>((resolve) => {
    resolveSecondAttempt = resolve;
  });

  const send = vi.fn(async (item: { prompt: string }) => {
    attempts += 1;
    prompts.push(item.prompt);
    if (attempts >= 2 && !resolved) {
      resolved = true;
      resolveSecondAttempt();
    }
    if (attempts === 1) {
      throw new Error("gateway timeout after 60000ms");
    }
  });

  return { send, prompts, waitForSecondAttempt };
}

describe("subagent-announce-queue", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetAnnounceQueuesForTests();
  });

  it("retries failed sends without dropping queued announce items", async () => {
    const sender = createRetryingSend();

    enqueueAnnounce({
      key: "announce:test:retry",
      item: {
        prompt: "subagent completed",
        enqueuedAt: Date.now(),
        sessionKey: "agent:main:telegram:dm:u1",
      },
      settings: { mode: "followup", debounceMs: 0 },
      send: sender.send,
      onGiveUp: neverGivesUp,
    });

    await sender.waitForSecondAttempt;
    expect(sender.send).toHaveBeenCalledTimes(2);
    expect(sender.prompts).toEqual(["subagent completed", "subagent completed"]);
  });

  it("preserves queue summary state across failed summary delivery retries", async () => {
    const sender = createRetryingSend();

    enqueueAnnounce({
      key: "announce:test:summary-retry",
      item: {
        prompt: "first result",
        summaryLine: "first result",
        enqueuedAt: Date.now(),
        sessionKey: "agent:main:telegram:dm:u1",
      },
      settings: { mode: "followup", debounceMs: 0, cap: 1, dropPolicy: "summarize" },
      send: sender.send,
      onGiveUp: neverGivesUp,
    });
    enqueueAnnounce({
      key: "announce:test:summary-retry",
      item: {
        prompt: "second result",
        summaryLine: "second result",
        enqueuedAt: Date.now(),
        sessionKey: "agent:main:telegram:dm:u1",
      },
      settings: { mode: "followup", debounceMs: 0, cap: 1, dropPolicy: "summarize" },
      send: sender.send,
      onGiveUp: neverGivesUp,
    });

    await sender.waitForSecondAttempt;
    expect(sender.send).toHaveBeenCalledTimes(2);
    expect(sender.prompts[0]).toContain("[Queue overflow]");
    expect(sender.prompts[1]).toContain("[Queue overflow]");
  });

  it("retries collect-mode batches without losing queued items", async () => {
    const sender = createRetryingSend();

    enqueueAnnounce({
      key: "announce:test:collect-retry",
      item: {
        prompt: "queued item one",
        enqueuedAt: Date.now(),
        sessionKey: "agent:main:telegram:dm:u1",
      },
      settings: { mode: "collect", debounceMs: 0 },
      send: sender.send,
      onGiveUp: neverGivesUp,
    });
    enqueueAnnounce({
      key: "announce:test:collect-retry",
      item: {
        prompt: "queued item two",
        enqueuedAt: Date.now(),
        sessionKey: "agent:main:telegram:dm:u1",
      },
      settings: { mode: "collect", debounceMs: 0 },
      send: sender.send,
      onGiveUp: neverGivesUp,
    });

    await sender.waitForSecondAttempt;
    expect(sender.send).toHaveBeenCalledTimes(2);
    expect(sender.prompts[0]).toContain("Queued #1");
    expect(sender.prompts[0]).toContain("queued item one");
    expect(sender.prompts[0]).toContain("Queued #2");
    expect(sender.prompts[0]).toContain("queued item two");
    expect(sender.prompts[1]).toContain("Queued #1");
    expect(sender.prompts[1]).toContain("queued item one");
    expect(sender.prompts[1]).toContain("Queued #2");
    expect(sender.prompts[1]).toContain("queued item two");
  });

  it("uses debounce floor for retries when debounce exceeds backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const previousFast = process.env.PLAYER_ONE_TEST_FAST;
    delete process.env.PLAYER_ONE_TEST_FAST;

    try {
      const attempts: number[] = [];
      const send = vi.fn(async () => {
        attempts.push(Date.now());
        if (attempts.length === 1) {
          throw new Error("transient timeout");
        }
      });

      enqueueAnnounce({
        key: "announce:test:retry-debounce-floor",
        item: {
          prompt: "subagent completed",
          enqueuedAt: Date.now(),
          sessionKey: "agent:main:telegram:dm:u1",
        },
        settings: { mode: "followup", debounceMs: 5_000 },
        send,
        onGiveUp: neverGivesUp,
      });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(send).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(send).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(2);
      const [firstAttempt, secondAttempt] = attempts;
      if (firstAttempt === undefined || secondAttempt === undefined) {
        throw new Error("expected two retry attempts");
      }
      expect(secondAttempt - firstAttempt).toBeGreaterThanOrEqual(5_000);
    } finally {
      if (previousFast === undefined) {
        delete process.env.PLAYER_ONE_TEST_FAST;
      } else {
        process.env.PLAYER_ONE_TEST_FAST = previousFast;
      }
    }
  });
});

describe("a result that cannot be delivered", () => {
  const MINUTE = 60_000;
  const refusal = () => Object.assign(new Error("send blocked by session policy"), { gatewayCode: "INVALID_REQUEST" });
  const timeout = () => new Error("gateway timeout after 90000ms");

  let sent: AnnounceQueueItem[];
  let gaveUp: Array<{ announceId?: string; droppedCount: number }>;
  /** What the gateway answers a message with: nothing to accept it, or the error of a failed try. */
  let answer: (message: AnnounceQueueItem) => Error | undefined | Promise<undefined>;

  let writeLine: () => Promise<void>;

  const enqueue = (name: string, settings: Partial<AnnounceQueueSettings> = {}, triedDirectly?: boolean) =>
    enqueueAnnounce({
      key: "announce:test:undelivered",
      item: {
        announceId: name,
        prompt: `result ${name}`,
        summaryLine: `task ${name}`,
        enqueuedAt: Date.now(),
        sessionKey: "agent:main:aa:chat",
        triedDirectly,
      },
      settings: { mode: "followup", debounceMs: 1_000, ...settings },
      send: async (message) => {
        sent.push(message);
        const error = await answer(message);
        if (error) {
          throw error;
        }
      },
      onGiveUp: async (item, droppedCount) => {
        gaveUp.push({ announceId: item.announceId, droppedCount });
        await writeLine();
      },
    });
  const triesOf = (text: string) => sent.filter((message) => message.prompt.includes(text)).length;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("PLAYER_ONE_TEST_FAST", undefined);
    sent = [];
    gaveUp = [];
    answer = () => undefined;
    writeLine = async () => {};
  });

  afterEach(() => {
    resetAnnounceQueuesForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("is given up after three refusals, and the next result arrives", async () => {
    answer = (message) => (message.announceId === "a" ? refusal() : undefined);
    enqueue("a");
    enqueue("b");

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(sent.map((message) => message.announceId)).toEqual(["a", "a", "a", "b"]);
    expect(gaveUp).toEqual([{ announceId: "a", droppedCount: 0 }]);
  });

  it("is retried for 30 minutes after an error that may pass, then given up", async () => {
    answer = (message) => (message.announceId === "a" ? timeout() : undefined);
    enqueue("a");
    enqueue("b");

    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(triesOf("result a")).toBeGreaterThan(20);
    expect(gaveUp).toEqual([]);

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(gaveUp).toEqual([{ announceId: "a", droppedCount: 0 }]);
    expect(triesOf("result b")).toBe(1);
  });

  it("gets three tries even when it waited longer than 30 minutes behind another", async () => {
    answer = (message) => (message.announceId === "a" || triesOf("result b") < 3 ? timeout() : undefined);
    enqueue("a");
    enqueue("b");

    await vi.advanceTimersByTimeAsync(35 * MINUTE);

    expect(gaveUp).toEqual([{ announceId: "a", droppedCount: 0 }]);
    expect(triesOf("result b")).toBe(3);
  });

  it("does not hold up the next result while its line is being written", async () => {
    answer = (message) => (message.announceId === "a" ? refusal() : undefined);
    writeLine = () => new Promise<void>(() => {});
    enqueue("a");
    enqueue("b");

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(sent.at(-1)?.announceId).toBe("b");
  });

  it("repeats a collected message unchanged, and results that arrive meanwhile go in the next one", async () => {
    answer = () => (sent.length < 3 ? timeout() : undefined);
    enqueue("a", { mode: "collect" });
    enqueue("b", { mode: "collect" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sent).toHaveLength(1);
    enqueue("c", { mode: "collect" });

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(sent).toHaveLength(4);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
    expect(sent[0]?.prompt).toContain("result b");
    expect(sent[3]?.prompt).toContain("result c");
    expect(sent[3]?.prompt).not.toContain("result a");
    expect(gaveUp).toEqual([]);
  });

  it("gives a collected message a key of its own, and a single result keeps its own", async () => {
    answer = () => (sent.length <= 3 ? refusal() : undefined);
    enqueue("a", { mode: "collect" });
    enqueue("b", { mode: "collect" });

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(sent[0]?.announceId).toMatch(/^batch:[0-9a-f]{64}$/);
    expect(sent.slice(3).map((message) => message.announceId)).toEqual(["a", "b"]);
  });

  it("is sent by itself with its own key when it was tried directly before", async () => {
    enqueue("a", { mode: "collect" });
    enqueue("b", { mode: "collect" }, true);

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(sent.map((message) => message.announceId)).toEqual(["a", "b"]);
  });

  it("waits between tries when the queue has no debounce", async () => {
    answer = refusal;
    enqueue("a", { debounceMs: 0 });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sent).toHaveLength(3);
  });

  it("does not lose the others of a refused collected message", async () => {
    answer = (message) => (message.prompt.includes("result b") ? refusal() : undefined);
    for (const name of ["a", "b", "c"]) {
      enqueue(name, { mode: "collect" });
    }

    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    expect(sent.slice(3).map((message) => message.announceId)).toEqual(["a", "b", "b", "b", "c"]);
    expect(gaveUp).toEqual([{ announceId: "b", droppedCount: 0 }]);
  });

  it("passes the count of dropped results to the next message", async () => {
    answer = (message) => (message.announceId === "b" ? refusal() : undefined);
    for (const name of ["a", "b"]) {
      enqueue(name, { cap: 1 });
    }
    await vi.advanceTimersByTimeAsync(1_500);
    enqueue("c", { cap: 1 });

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(gaveUp).toEqual([{ announceId: "b", droppedCount: 0 }]);
    expect(sent.at(-1)?.prompt).toContain("Dropped 1 announce");
    expect(sent.at(-1)?.prompt).toContain("task a");
    expect(sent.at(-1)?.prompt).toContain("result c");
  });

  it("hands the count of dropped results to its line when no message is left", async () => {
    answer = refusal;
    enqueue("a", { cap: 1 });
    enqueue("b", { cap: 1 });

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(gaveUp).toEqual([{ announceId: "b", droppedCount: 1 }]);
    expect(sent).toHaveLength(3);
  });

  it("counts only waiting results against the cap, so none is lost while a message is on its way", async () => {
    let accept = () => {};
    answer = (message) =>
      message.announceId === "a"
        ? new Promise<undefined>((resolve) => {
            accept = () => resolve(undefined);
          })
        : undefined;
    enqueue("a", { cap: 1 });
    await vi.advanceTimersByTimeAsync(1_500);
    enqueue("b", { cap: 1 });
    accept();

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(sent.map((message) => message.prompt)).toEqual(["result a", "result b"]);
  });
});
