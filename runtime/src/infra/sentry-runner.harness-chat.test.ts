import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as replyModule from "../auto-reply/reply.js";
import { createAcpSessionMeta } from "../auto-reply/reply/test-fixtures/acp-runtime.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey, SessionStore } from "../config/sessions.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { resetOutsideWakeLimitForTests } from "./outside-wake-limit.js";
import { runSentryOnce, startSentryRunner } from "./sentry-runner.js";
import { requestSentryNow, resetSentryWakeStateForTests } from "./sentry-wake.js";
import { enqueueSystemEvent, peekSystemEventEntries, resetSystemEventsForTest } from "./system-events.js";

/**
 * Heartbeats of an agent whose main chat runs on a coding harness: outside events wait there, and the agent's own
 * heartbeats run as in any chat. The chat is a harness's by its stored row; only the reply is replaced.
 */
let fixtureRoot = "";
let fixtureCount = 0;
let replySpy: MockInstance<typeof replyModule.getReplyFromConfig>;

async function setUp(opts: { harness: boolean; checklist?: boolean; isolatedSession?: boolean }) {
  const dir = path.join(fixtureRoot, `case-${fixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  if (opts.checklist) {
    await fs.writeFile(path.join(dir, "SENTRY.md"), "- Check the build\n", "utf-8");
  }
  const storePath = path.join(dir, "sessions.json");
  const cfg = {
    agents: {
      defaults: {
        workspace: dir,
        sentry: { every: "30m", target: "none", ...(opts.isolatedSession ? { isolatedSession: true } : {}) },
      },
    },
    session: { store: storePath },
  } as PlayerOneConfig;
  const sessionKey = resolveMainSessionKey(cfg);
  await SessionStore.upsert(storePath, sessionKey, {
    sessionId: `main-session-${fixtureCount}`,
    updatedAt: Date.now(),
    ...(opts.harness ? { acp: createAcpSessionMeta() } : {}),
  });
  return { cfg, sessionKey };
}

const waiting = (sessionKey: string) => peekSystemEventEntries(sessionKey).map((event) => event.text);

function reset() {
  resetSystemEventsForTest();
  resetSentryWakeStateForTests();
  resetOutsideWakeLimitForTests();
}

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "p1-sentry-harness-chat-"));
});

afterAll(async () => {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  reset();
  replySpy = vi.spyOn(replyModule, "getReplyFromConfig").mockResolvedValue({ text: "SENTRY_OK" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  reset();
});

describe("heartbeats of an agent whose main chat runs on a coding harness", () => {
  it.each([
    ["a webhook", "hook", "hook:wake"],
    ["a software caller's wake", "api", "wake"],
    ["a contact's note, on the interval", "contact", "interval"],
    ["a scheduled wake", "api", "cron:job-1"],
    ["a finished command of an outside turn", "api", "exec-event"],
    ["the follow-up run", "hook", "outside-events"],
  ] as Array<[string, MessageOrigin, string]>)("leaves %s waiting in the chat", async (_name, origin, reason) => {
    const { cfg, sessionKey } = await setUp({ harness: true });
    enqueueSystemEvent("Build 12 is ready", { sessionKey, origin });

    expect(await runSentryOnce({ cfg, reason })).toEqual({ status: "skipped", reason: "harness-chat" });
    expect(replySpy).not.toHaveBeenCalled();
    expect(waiting(sessionKey)).toEqual(["Build 12 is ready"]);
  });

  it("leaves it waiting in the main chat when heartbeats run in a session of their own", async () => {
    const { cfg, sessionKey } = await setUp({ harness: true, isolatedSession: true });
    enqueueSystemEvent("Build 12 is ready", { sessionKey, origin: "hook" });

    expect(await runSentryOnce({ cfg, reason: "hook:wake" })).toEqual({ status: "skipped", reason: "harness-chat" });
    expect(replySpy).not.toHaveBeenCalled();
    expect(waiting(sessionKey)).toEqual(["Build 12 is ready"]);
    expect(waiting(`${sessionKey}:sentry`)).toEqual([]);
  });

  it("runs the agent's own heartbeat, and starts none for the event that waits beside it", async () => {
    const { cfg, sessionKey } = await setUp({ harness: true, checklist: true });
    enqueueSystemEvent("Build 12 is ready", { sessionKey, origin: "hook" });

    expect((await runSentryOnce({ cfg, reason: "interval" })).status).toBe("ran");
    expect(replySpy).toHaveBeenCalledOnce();
    expect(replySpy.mock.calls[0]?.[0].InputProvenance?.origin).toBeUndefined();

    expect(await runSentryOnce({ cfg, reason: "outside-events" })).toEqual({
      status: "skipped",
      reason: "harness-chat",
    });
    expect(replySpy).toHaveBeenCalledOnce();
    expect(waiting(sessionKey)).toEqual(["Build 12 is ready"]);
  });

  it("runs for the operator's own event", async () => {
    const { cfg, sessionKey } = await setUp({ harness: true });
    enqueueSystemEvent("Look at the build", { sessionKey, origin: "operator" });

    expect((await runSentryOnce({ cfg, reason: "wake" })).status).toBe("ran");
    expect(replySpy).toHaveBeenCalledOnce();
  });

  it("runs for an outside event in a chat that is not on a harness", async () => {
    const { cfg, sessionKey } = await setUp({ harness: false });
    enqueueSystemEvent("Build 12 is ready", { sessionKey, origin: "hook" });

    expect(await runSentryOnce({ cfg, reason: "hook:wake" })).toMatchObject({
      status: "ran",
      outsideEventsOnly: true,
    });
    expect(replySpy).toHaveBeenCalledOnce();
  });
});

describe("the heartbeat schedule while outside events wait in a harness chat", () => {
  it("keeps its next time when a wake is left waiting, and moves on once the interval was due", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const runSpy = vi.fn().mockResolvedValue({ status: "skipped", reason: "harness-chat" });
    const runner = startSentryRunner({
      cfg: { agents: { defaults: { sentry: { every: "30m" } } } } as PlayerOneConfig,
      runOnce: runSpy,
    });
    try {
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      requestSentryNow({ reason: "wake", coalesceMs: 0 });
      await vi.advanceTimersByTimeAsync(1);
      expect(runSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
      expect(runSpy).toHaveBeenCalledTimes(2);
      expect(runSpy.mock.calls[1]?.[0]).toMatchObject({ reason: "interval" });

      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(runSpy).toHaveBeenCalledTimes(2);
    } finally {
      runner.stop();
    }
  });
});
