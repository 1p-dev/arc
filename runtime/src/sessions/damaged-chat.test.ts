import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { queryInboxView } from "../channels/operator/inbox-query.js";
import {
  cancelOperatorRequest,
  claimOperatorRequestAction,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  finaliseOperatorRequestAction,
  markOperatorNoticesRead,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { SessionStore } from "../config/sessions/session-store.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { damagedChatNoticePath, tellOperatorChatIsDamaged } from "./damaged-chat-notice.js";
import { isReplaceableChat, readDamagedChat } from "./damaged-chat.js";

const noticeActivity = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    finished: 0,
    draining: false,
    markFinished() {
      state.finished += 1;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return state;
});

vi.mock("../channels/operator/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../channels/operator/registry.js")>();
  return {
    ...actual,
    isOperatorNoticeCoolingDown: (
      ...args: Parameters<typeof actual.isOperatorNoticeCoolingDown>
    ): ReturnType<typeof actual.isOperatorNoticeCoolingDown> => {
      if (noticeActivity.draining) {
        noticeActivity.markFinished();
        return true;
      }
      let cooling = false;
      try {
        cooling = actual.isOperatorNoticeCoolingDown(...args);
        return cooling;
      } catch (error) {
        noticeActivity.markFinished();
        throw error;
      } finally {
        if (cooling) {
          noticeActivity.markFinished();
        }
      }
    },
    askOperator: async (...args: Parameters<typeof actual.askOperator>): ReturnType<typeof actual.askOperator> => {
      if (noticeActivity.draining) {
        noticeActivity.markFinished();
        throw new Error("test teardown aborted in-flight damaged-chat notice");
      }
      try {
        return await actual.askOperator(...args);
      } finally {
        noticeActivity.markFinished();
      }
    },
  };
});

const corrupt = { state: "corrupt" as const, updatedAt: 1, identity: "x", titleSource: null };
const foundEntry = { state: "found" as const, entry: { sessionId: "s-1", updatedAt: 1 } };

describe("a damaged chat", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["agent:main:aa:1", true],
    ["agent:main:dashboard:1", true],
    ["agent:main:voice:1", true],
    ["agent:main:VOICE:1", true],
    ["agent:main:voice:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:main:subagent:1", true],
    ["agent:claude:acp:1", true],
    ["agent:main:flowdown:1", true],
    ["agent:main:software:1", true],
    ["agent:main:software:direct:1", true],
    ["agent:main:flow-runtime:run-1:call-1", true],
    ["agent:main:prepared-task:task-1", true],
    ["agent:main:cron:job:run:run-1", true],
    ["agent:main:openai:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:main:openresponses:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:main:hook:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:passthrough:main", true],
    ["agent:passthrough:aa:1", true],
    ["agent:passthrough:custom:1", true],
    ["agent:passthrough:openai-user:alice", true],
    ["agent:passthrough:voice:15551234567", true],
    ["agent:main:something-new:1", true],
    ["agent:main:main", false],
    ["agent:main:main:sentry", false],
    ["agent:main:telegram:default:direct:1", false],
    ["agent:main:discord:channel:1", false],
    ["agent:main:cron:job", false],
    ["agent:main:openai-user:alice", false],
    ["openai-user:alice", false],
    ["agent:main:openresponses-user:alice", false],
    ["openresponses-user:alice", false],
    ["voice:15551234567", false],
    ["agent:main:voice:15551234567", false],
    ["hook:gmail:inbox", false],
    ["agent:main:hook:alerts", false],
    ["global", false],
    ["global:sentry", false],
    ["agent:main:global:sentry", false],
    ["main", false],
    ["main:sentry", false],
  ])("%s can be replaced by a new chat: %s", (sessionKey, replaceable) => {
    expect(isReplaceableChat(sessionKey)).toBe(replaceable);
  });

  it("treats a configured custom mainKey and its sentry chat as fixed-address chats", () => {
    expect(isReplaceableChat("agent:ops:work", { mainKey: "work" })).toBe(false);
    expect(isReplaceableChat("agent:ops:work:sentry", { mainKey: "work" })).toBe(false);
    expect(isReplaceableChat("agent:ops:other", { mainKey: "work" })).toBe(true);
  });

  it("answers healthy immediately when the exact key is found without checking other spellings", () => {
    const strict = vi.spyOn(SessionStore, "getStrict").mockReturnValue(foundEntry);
    const find = vi.spyOn(SessionStore, "findDamagedKeys");
    expect(readDamagedChat("/store", "agent:main:main")).toBeUndefined();
    expect(strict).toHaveBeenCalledWith("/store", "agent:main:main");
    expect(find).not.toHaveBeenCalled();
  });

  it("stops immediately when the exact key is corrupt", () => {
    vi.spyOn(SessionStore, "getStrict").mockReturnValue(corrupt);
    const find = vi.spyOn(SessionStore, "findDamagedKeys");
    expect(readDamagedChat("/store", "agent:main:main")).toEqual({ replaceable: false });
    expect(find).not.toHaveBeenCalled();
  });

  it("checks case and alias spellings only when the exact key is missing", () => {
    vi.spyOn(SessionStore, "getStrict").mockReturnValue({ state: "missing" });
    const find = vi.spyOn(SessionStore, "findDamagedKeys").mockReturnValue({
      state: "ok",
      keys: ["agent:main:MAIN"],
    });
    expect(readDamagedChat("/store", "agent:main:main")).toEqual({ replaceable: false });
    expect(find).toHaveBeenCalledWith("/store", ["agent:main:main", "main"]);
  });

  it("is not one whose store can't be read, for a moment or for good", () => {
    const read = vi.spyOn(SessionStore, "getStrict").mockReturnValue({ state: "unavailable" });
    expect(readDamagedChat("/store", "agent:main:main")).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);

    read.mockReturnValueOnce({ state: "unavailable" }).mockReturnValueOnce({ state: "missing" });
    vi.spyOn(SessionStore, "findDamagedKeys").mockReturnValue({ state: "ok", keys: [] });
    expect(readDamagedChat("/store", "agent:main:main")).toBeUndefined();
  });

  it.each([
    ["voice:15551234567", {}, "/chat/agent/main/voice/15551234567"],
    ["global:sentry", {}, "/chat/agent/main/global/sentry"],
    ["global", { session: { scope: "global" as const, mainKey: "work" } }, "/chat/agent/main/work"],
    ["agent:main:main:sentry", {}, "/chat/agent/main/main/sentry"],
  ])("builds an openable /chat/agent/ notice path for %s", (sessionKey, cfg, expectedPath) => {
    const noticePath = damagedChatNoticePath(sessionKey, cfg);
    expect(noticePath).toBe(expectedPath);
    expect(noticePath.startsWith("/chat/agent/")).toBe(true);
  });
});

describe("tellOperatorChatIsDamaged 24-hour cooldown", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const T0 = new Date("2026-12-30T12:00:00.000Z");
  const NOTICE_WAIT_MS = scaleTestTimeout(10_000);
  const TEST_TIMEOUT_MS = scaleTestTimeout(120_000);
  let tmpDir: string;
  let dbPath: string;
  let started = 0;

  const waitForFinishedCount = async (targetCount: number, timeoutMs = NOTICE_WAIT_MS): Promise<void> => {
    if (noticeActivity.finished < targetCount) {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubscribe = noticeActivity.subscribe(() => {
          if (noticeActivity.finished >= targetCount) {
            if (timer) {
              clearTimeout(timer);
            }
            unsubscribe();
            resolve();
          }
        });
        timer = setTimeout(() => {
          unsubscribe();
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for damaged-chat notice to finish`));
        }, timeoutMs);
      });
    }
    // Let the post-askOperator microtask (markOperatorNoticesRead) settle before assertions or teardown.
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  const tellDamaged = (sessionKey: string): void => {
    started += 1;
    tellOperatorChatIsDamaged(sessionKey);
  };

  const expectSuppressedNotice = async (sessionKey: string): Promise<void> => {
    tellDamaged(sessionKey);
    await waitForFinishedCount(started);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);
  };

  // vi.waitFor moves the faked Date clock forward on each poll retry, so
  // cooldown edges below are measured from Date.now() right after settling.
  const waitForUnreadNotice = async (): Promise<string> => {
    await vi.waitFor(
      () => {
        const requests = queryInboxView({ view: "waiting", recipient: "mine" }).requests;
        expect(requests).toHaveLength(1);
        expect(requests[0]?.unread).toBe(true);
      },
      { timeout: NOTICE_WAIT_MS },
    );
    return queryInboxView({ view: "waiting", recipient: "mine" }).requests[0].id;
  };

  // Warm the chat-catalog dynamic import before any case starts its fake clock or wait timeout.
  beforeAll(async () => {
    await import("../chat-catalog/session-index.js");
  }, scaleTestTimeout(30_000));

  beforeEach(() => {
    noticeActivity.draining = false;
    started = noticeActivity.finished;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "damaged-chat-cooldown-"));
    dbPath = path.join(tmpDir, "orchestration.db");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(dbPath);
    setPlayerOneDbPathForTests(":memory:");
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    registerNotificationChannel(
      createWebUiNotificationChannel({
        emitAlert: () => undefined,
        hasConnectedBrowser: () => false,
      }),
    );
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
  });

  afterEach(async () => {
    noticeActivity.draining = true;
    vi.useRealTimers();
    try {
      await waitForFinishedCount(started);
    } catch {
      // Still tear down the store even if a notice hung.
    }
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }, scaleTestTimeout(30_000));

  it(
    "suppresses the same chat for 24 hours after read (across a restart), lets another chat through, and raises again after 24 hours",
    async () => {
      const chatA = "agent:main:aa:damaged-a";
      const chatB = "agent:main:aa:damaged-b";

      tellDamaged(chatA);
      const firstId = await waitForUnreadNotice();

      markOperatorNoticesRead([firstId]);
      const readAt = Date.now();
      expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

      // Same chat again (and after reopening the DB to simulate a restart): no new entry.
      await expectSuppressedNotice(chatA);

      closeOrchestrationDb();
      setOrchestrationDbPathForTests(dbPath);
      vi.setSystemTime(new Date(readAt + DAY_MS - 1_000));
      await expectSuppressedNotice(chatA);

      // Another damaged chat still gets its own notice right away.
      tellDamaged(chatB);
      const chatBId = await waitForUnreadNotice();
      markOperatorNoticesRead([chatBId]);

      // After 24 hours, chat A raises a fresh notice again.
      vi.setSystemTime(new Date(readAt + DAY_MS));
      tellDamaged(chatA);
      const nextId = await waitForUnreadNotice();
      expect(nextId).not.toBe(firstId);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "starts cooldown on button press or dismiss, and not on Arc withdrawal",
    async () => {
      const chat = "agent:main:aa:damaged-actions";

      tellDamaged(chat);
      const firstId = await waitForUnreadNotice();
      const claim = claimOperatorRequestAction({ requestId: firstId });
      expect(claim.ok).toBe(true);
      if (!claim.ok) {
        throw new Error("expected claim to succeed");
      }
      const { claimToken: lease } = claim.claim;
      await finaliseOperatorRequestAction({ requestId: firstId, claimToken: lease });
      const actionAt = Date.now();
      await expectSuppressedNotice(chat);

      vi.setSystemTime(new Date(actionAt + DAY_MS - 1_000));
      await expectSuppressedNotice(chat);

      vi.setSystemTime(new Date(actionAt + DAY_MS));
      tellDamaged(chat);
      const secondId = await waitForUnreadNotice();
      await dismissOperatorRequest({ requestId: secondId, via: "in-app", undoWindowMs: 0 });
      const dismissedAt = Date.now();
      await expectSuppressedNotice(chat);

      vi.setSystemTime(new Date(dismissedAt + DAY_MS - 1_000));
      await expectSuppressedNotice(chat);

      vi.setSystemTime(new Date(dismissedAt + DAY_MS));
      tellDamaged(chat);
      const thirdId = await waitForUnreadNotice();
      await cancelOperatorRequest({ requestId: thirdId, reason: "withdrawn_by_arc", notifyReplyTarget: false });
      tellDamaged(chat);
      const afterWithdrawId = await waitForUnreadNotice();
      expect(afterWithdrawId).not.toBe(thirdId);
    },
    TEST_TIMEOUT_MS,
  );
});
