import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listOperatorRequests } from "../channels/operator/registry.js";
import { addChannel } from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { buildPhoneOperatorPushRequest } from "../gateway/server-push.js";
import type { PushRegistration } from "../infra/push-registrations.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { type BuiltPushMessage, pushChatRef } from "../push/notification.js";
import { createPushOutbox } from "../push/outbox.js";
import type { PushProviders, PushSendTarget } from "../push/providers.js";
import { createPushService } from "../push/service.js";
import {
  clearNotificationChannelsForTests,
  createPhoneNotificationChannel,
  createReplyAlertService,
  createWebUiNotificationChannel,
  decideReplyAlert,
  registerNotificationChannel,
  switchContactMode,
  type ChatViewer,
  type NotificationDeliveryInput,
  type ReplyAlertFacts,
  type ReplyChatFacts,
  type RouteNotificationResult,
  type WebUiAlertPayload,
} from "./index.js";

const START = Date.parse("2026-12-01T12:00:00.000Z");
const CHAT = "agent:ready:webchat:6f0c2d5e";
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

function phone(deviceId: string, overrides: Partial<PushRegistration> = {}): PushRegistration {
  return {
    deviceId,
    userId: "sam",
    token: `${deviceId}-token`, // secret-scan-ok: made-up value for test
    kind: "apns",
    appId: "playerone.sidekick",
    preview: false,
    refKey: REF_KEY,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

function decisionFacts(overrides: Partial<ReplyAlertFacts> = {}): ReplyAlertFacts {
  return {
    text: "Done.",
    aborted: false,
    chatKind: "chat",
    onChannel: false,
    startedElsewhere: false,
    voiceCallLive: false,
    pretend: false,
    viewers: [],
    ...overrides,
  };
}

let testCounter = 0;

function createRoutedWorld() {
  testCounter += 1;
  const state = {
    nowMs: START,
    browserConnected: true,
    registrations: [phone("iphone")] as PushRegistration[],
    unreadChats: 3 as number | undefined,
    allowPreviews: false,
    chat: {
      chatKind: "chat",
      agentId: "ready",
      agentName: "Ready",
      onChannel: false,
      startedElsewhere: false,
      voiceCallLive: false,
      pretend: false,
    } as ReplyChatFacts,
    viewers: [] as ChatViewer[],
  };

  const webAlerts: WebUiAlertPayload[] = [];
  const pushSent: Array<{ registration: PushSendTarget; message: BuiltPushMessage }> = [];
  const telegramSent: NotificationDeliveryInput[] = [];
  const warn = vi.fn<(message: string, meta?: Record<string, unknown>) => void>();
  const info = vi.fn<(message: string, meta?: Record<string, unknown>) => void>();

  const pushOutbox = createPushOutbox({ log: { warn }, gateKey: `n10-push-${testCounter}` });
  const providers: PushProviders = {
    resolve: async () => ({
      ok: true,
      value: {
        transport: "direct",
        send: async (registration, message) => {
          pushSent.push({ registration, message });
          return { ok: true, transport: "direct" };
        },
      },
    }),
  };
  const pushService = createPushService({
    listRegistrations: async () => state.registrations,
    pruneToken: async () => false,
    providers,
    outbox: pushOutbox,
    unreadChatCount: () => state.unreadChats,
    instanceOrigin: () => "https://arc.example.com",
    allowPreviews: () => state.allowPreviews,
    now: () => state.nowMs,
    log: { info, warn },
  });

  registerNotificationChannel(
    createWebUiNotificationChannel({
      hasConnectedBrowser: () => state.browserConnected,
      emitAlert: (payload) => webAlerts.push(payload),
      now: () => state.nowMs,
    }),
  );
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => state.registrations.length > 0,
      notify: async (input) =>
        await pushService.operatorRequest(
          buildPhoneOperatorPushRequest(input, (agentId) => (agentId === "ready" ? "Ready" : undefined)),
        ),
    }),
  );
  registerNotificationChannel({
    id: "telegram",
    declare: () => ({
      id: "telegram",
      label: "Telegram",
      addressing: { kind: "configured", fields: [{ key: "chat_id", label: "Chat ID" }], multiple: true },
      payload: { content: "full", markdown: true },
      answering: { modes: ["buttons", "native-reply", "text-reply"] },
      canUpdate: true,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => ({ ok: true }),
    deliver: async (input) => {
      telegramSent.push(input);
      return { ok: true, deliveries: [{ conversationId: "12345", messageId: "tg-1" }] };
    },
  });

  const operator = ensureOperatorCard();
  addChannel({
    contactId: operator.id,
    channel: "telegram",
    address: "12345",
    verified: true,
    verifiedBy: "operator",
  });

  const replyOutbox = createPushOutbox({ log: { warn }, gateKey: `n10-reply-${testCounter}` });
  const service = createReplyAlertService({
    outbox: replyOutbox,
    chatFacts: () => state.chat,
    chatViewers: () => state.viewers,
    now: () => state.nowMs,
    log: { warn },
  });

  const settleAll = async () => {
    await replyOutbox.settled();
    await pushOutbox.settled();
  };

  return { state, webAlerts, pushSent, telegramSent, warn, operator, service, replyOutbox, settleAll };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearNotificationChannelsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  clearNotificationChannelsForTests();
});

describe("decideReplyAlert (channel-agnostic eligibility and active-reader check)", () => {
  it("notifies when a person's own internal chat has a reply nobody is reading", () => {
    expect(decideReplyAlert(decisionFacts())).toEqual({ notify: true });
  });

  it.each([
    ["a run that said nothing", { text: "  \n" }, "no-reply-text"],
    ["a NO_REPLY silent token", { text: "NO_REPLY" }, "no-reply-text"],
    ["a whitespace-padded NO_REPLY silent token", { text: "  NO_REPLY\n" }, "no-reply-text"],
    ["a truncated NO_RE silent fragment", { text: "NO_RE" }, "no-reply-text"],
    ["a run the person stopped", { aborted: true }, "stopped"],
    ["a helper's chat", { chatKind: "helper" }, "not-a-persons-chat"],
    ["a scheduled run", { chatKind: "scheduled" }, "not-a-persons-chat"],
    ["a flow run", { chatKind: "flow" }, "not-a-persons-chat"],
    ["an API chat", { chatKind: "api" }, "not-a-persons-chat"],
    [
      "an ACP coding-harness session",
      { sessionKey: "agent:agy-pc:acp:e44ad7d7-9951-42fa-89c9-b5cd3a5fe57b" },
      "worker-session",
    ],
    ["a subagent session", { sessionKey: "agent:arc-manager:subagent:a2a-c43eb3df" }, "worker-session"],
    ["a nested subagent session", { sessionKey: "agent:main:aa:x:subagent:y" }, "worker-session"],
    ["an agent-to-agent session", { sessionKey: "agent:main:a2a:digest-1" }, "worker-session"],
    ["a session with a parent", { sessionKey: "agent:main:aa:child", workerSession: true }, "worker-session"],
    ["a chat on a channel", { onChannel: true }, "channel-chat"],
    ["a chat another instance started", { startedElsewhere: true }, "started-elsewhere"],
    ["a chat with a live voice call", { voiceCallLive: true }, "voice-call"],
    ["a pretend project chat", { pretend: true }, "pretend-project"],
  ] as const)("%s notifies nobody", (_name, overrides, reason) => {
    expect(decideReplyAlert(decisionFacts(overrides))).toEqual({ notify: false, reason });
  });

  it.each([
    ["main chat", "agent:main:main"],
    ["webchat session", "agent:main:webchat:6f0c2d5e"],
    ["assistant-ui operator chat", "agent:main:aa:8f0c7d1e"],
  ])("still notifies for an unread reply in an operator's %s", (_name, sessionKey) => {
    expect(decideReplyAlert(decisionFacts({ sessionKey, workerSession: false }))).toEqual({ notify: true });
  });

  it("blocks every channel when any chat client (browser, phone, or unnamed) is already reading the chat", () => {
    const cases: ChatViewer[][] = [
      [{ deviceId: "sams-laptop", userId: "sam" }],
      [{ deviceId: "sams-phone", userId: null }],
      [{ deviceId: null, userId: null }],
    ];
    for (const viewers of cases) {
      expect(decideReplyAlert(decisionFacts({ viewers }))).toEqual({ notify: false, reason: "being-read" });
    }
  });
});

describe("N-10 reply alerts routed by active notification mode at Normal", () => {
  it("in Sleep, a reply rings nothing and writes no inbox item", async () => {
    const { operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    switchContactMode({ contactId: operator.id, modeId: "sleep", now: START });

    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "Nightly summary ready.", aborted: false });
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(pushSent).toEqual([]);
    expect(telegramSent).toEqual([]);
    expect(listOperatorRequests()).toEqual([]);
  });

  it("in Work, a reply in a chat that is not open lights the web UI only (no phone push, no Telegram, no inbox item)", async () => {
    const { operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    switchContactMode({ contactId: operator.id, modeId: "work", now: START });

    service.replyFinished({
      sessionKey: CHAT,
      runId: "run-1",
      text: "Secret reply body that must not ride on web alert",
      aborted: false,
    });
    await settleAll();

    expect(webAlerts).toEqual([
      {
        type: "deliver",
        kind: "reply",
        level: "normal",
        tags: ["source:agent", "kind:reply", "recipient:operator", "channel:in-app"],
        chatId: CHAT,
        senderAgentId: "ready",
        expectReply: false,
        ts: START,
      },
    ]);
    expect(JSON.stringify(webAlerts)).not.toContain("Secret reply body");
    expect(pushSent).toEqual([]);
    expect(telegramSent).toEqual([]);
    expect(listOperatorRequests()).toEqual([]);
  });

  it("in Work with no browser connected, fails over to phone push with N-01 reply payload and badge", async () => {
    const { state, operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    state.browserConnected = false;
    switchContactMode({ contactId: operator.id, modeId: "work", now: START });

    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "The build is green.", aborted: false });
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(telegramSent).toEqual([]);
    expect(pushSent).toHaveLength(1);
    expect(pushSent[0]?.message.family).toBe("apns");
    if (pushSent[0]?.message.family === "apns") {
      expect(pushSent[0].message.payload).toEqual({
        aps: {
          alert: { title: "Ready", body: "New message" },
          sound: "default",
          "interruption-level": "active",
          "thread-id": pushChatRef(REF_KEY, CHAT),
          badge: 3,
          category: "reply",
          "content-available": 1,
        },
        instance: "https://arc.example.com",
        chatRef: pushChatRef(REF_KEY, CHAT),
        kind: "reply",
        level: "normal",
      });
    }
    expect(listOperatorRequests()).toEqual([]);
  });

  it("in Work with no browser and no phone, fails over to Telegram", async () => {
    const { state, operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    state.browserConnected = false;
    state.registrations = [];
    switchContactMode({ contactId: operator.id, modeId: "work", now: START });

    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "The build is green.", aborted: false });
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(pushSent).toEqual([]);
    expect(telegramSent).toHaveLength(1);
    expect(telegramSent[0]).toMatchObject({
      kind: "reply",
      level: "normal",
      senderName: "Ready",
      senderAgentId: "ready",
      text: "The build is green.",
      chatId: CHAT,
      expectReply: false,
    });
    expect(telegramSent[0]?.itemId).toBeUndefined();
  });

  it("in Home, routes Normal reply alert to phone only even while a browser is connected", async () => {
    const { operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    switchContactMode({ contactId: operator.id, modeId: "home", now: START });

    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "Finished.", aborted: false });
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(telegramSent).toEqual([]);
    expect(pushSent).toHaveLength(1);
  });

  it("applies the active-reader check on every channel (silences web UI, phone, and Telegram)", async () => {
    const { state, operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    state.viewers = [{ deviceId: "sams-laptop", userId: "sam" }];

    for (const modeId of ["work", "home", "current"]) {
      switchContactMode({ contactId: operator.id, modeId, now: START });
      service.replyFinished({
        sessionKey: CHAT,
        runId: `run-${modeId}`,
        text: "You are already looking at this.",
        aborted: false,
      });
    }
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(pushSent).toEqual([]);
    expect(telegramSent).toEqual([]);
  });

  it("deduplicates repeated final events for the same run, forgets after 10 minutes, and never queues empty/aborted replies", async () => {
    const { state, operator, service, webAlerts, replyOutbox, settleAll } = createRoutedWorld();
    switchContactMode({ contactId: operator.id, modeId: "work", now: START });

    service.replyFinished({ sessionKey: CHAT, runId: "run-empty", text: "   ", aborted: false });
    service.replyFinished({ sessionKey: CHAT, runId: "run-stop", text: "Cut off", aborted: true });
    service.replyFinished({ sessionKey: "", runId: "run-nokey", text: "Hi", aborted: false });
    expect(replyOutbox.counters().done).toBe(0);

    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "First", aborted: false });
    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "First", aborted: false });
    await settleAll();
    expect(webAlerts).toHaveLength(1);

    state.nowMs += 10 * 60_000 + 1;
    service.replyFinished({ sessionKey: CHAT, runId: "run-2", text: "Second", aborted: false });
    service.replyFinished({ sessionKey: CHAT, runId: "run-1", text: "First again", aborted: false });
    await settleAll();
    expect(webAlerts).toHaveLength(3);
  });

  it("never delays the chat path and logs channel failures without leaking reply text", async () => {
    const { state, operator, service, warn, settleAll } = createRoutedWorld();
    state.browserConnected = false;
    state.registrations = [];
    registerNotificationChannel({
      id: "telegram",
      declare: () => ({
        id: "telegram",
        label: "Telegram",
        addressing: { kind: "configured", fields: [{ key: "chat_id", label: "Chat ID" }], multiple: true },
        payload: { content: "full", markdown: true },
        answering: { modes: ["text-reply"] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: false, error: "telegram_down" }),
    });
    switchContactMode({ contactId: operator.id, modeId: "work", now: START });

    expect(() =>
      service.replyFinished({ sessionKey: CHAT, runId: "run-fail", text: "Top secret reply text", aborted: false }),
    ).not.toThrow();
    await settleAll();

    expect(warn).toHaveBeenCalledWith(
      "reply alert delivery failed on one or more channels",
      expect.objectContaining({
        evt: "reply-alert-channel-failed",
        failed: [{ channel: "telegram", error: "telegram_down" }],
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Top secret reply text");
  });

  it("never notifies for ACP, subagent, a2a, or parent-spawned sessions while operator chats alert", async () => {
    const { state, operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    switchContactMode({ contactId: operator.id, modeId: "work", now: START });

    service.replyFinished({
      sessionKey: "agent:agy-pc:acp:e44ad7d7-9951-42fa-89c9-b5cd3a5fe57b",
      runId: "run-acp",
      text: "Worker finished.",
      aborted: false,
    });
    service.replyFinished({
      sessionKey: "agent:arc-coder:acp:5d06abdb",
      runId: "run-acp-2",
      text: "Coder finished.",
      aborted: false,
    });
    service.replyFinished({
      sessionKey: "agent:arc-manager:subagent:a2a-c43eb3df",
      runId: "run-subagent",
      text: "Subagent finished.",
      aborted: false,
    });
    service.replyFinished({
      sessionKey: "agent:main:a2a:digest-1",
      runId: "run-a2a",
      text: "Peer finished.",
      aborted: false,
    });
    state.chat = { ...state.chat, workerSession: true };
    service.replyFinished({
      sessionKey: "agent:ready:aa:spawned-child",
      runId: "run-parent",
      text: "Spawned child finished.",
      aborted: false,
    });
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(pushSent).toEqual([]);
    expect(telegramSent).toEqual([]);

    state.chat = { ...state.chat, workerSession: false };
    service.replyFinished({
      sessionKey: "agent:ready:aa:8f0c7d1e",
      runId: "run-operator",
      text: "Your report is ready.",
      aborted: false,
    });
    await settleAll();

    expect(webAlerts).toHaveLength(1);
    expect(pushSent).toEqual([]);
    expect(telegramSent).toEqual([]);

    // With no browser and no phone, Work fails over to Telegram for the operator's chat, still never for workers.
    state.browserConnected = false;
    state.registrations = [];
    service.replyFinished({
      sessionKey: "agent:agy-pc:acp:e44ad7d7-9951-42fa-89c9-b5cd3a5fe57b",
      runId: "run-acp-tg",
      text: "Worker finished again.",
      aborted: false,
    });
    service.replyFinished({
      sessionKey: "agent:ready:aa:8f0c7d1e",
      runId: "run-operator-tg",
      text: "Report ready on Telegram.",
      aborted: false,
    });
    await settleAll();

    expect(telegramSent).toHaveLength(1);
    expect(telegramSent[0]?.chatId).toBe("agent:ready:aa:8f0c7d1e");
  });

  it("silences reply alerts synchronously when the emergency replyAlerts.enabled switch is false (T-2b616525581c)", async () => {
    const routed: unknown[] = [];
    const pending: Array<Promise<void>> = [];
    let enabled = false;
    const service = createReplyAlertService({
      outbox: {
        submit: (_key, task) => {
          pending.push(task(new AbortController().signal));
          return true;
        },
      },
      enabled: () => enabled,
      chatFacts: () => ({
        chatKind: "chat",
        agentId: "main",
        agentName: "Mai",
        onChannel: false,
        startedElsewhere: false,
        voiceCallLive: false,
      }),
      chatViewers: () => [],
      log: { warn: () => {} },
      route: async (params) => {
        routed.push(params);
        return {
          modeId: "current",
          modeName: "Current",
          strategy: "all-at-once",
          level: "normal",
          notifiedChannels: ["in-app"],
          failedChannels: [],
          skippedChannels: [],
          hasMoreSteps: false,
          nextStepIndex: null,
          stepWaitMs: 600_000,
          deliveries: [],
        } as unknown as RouteNotificationResult;
      },
    });

    service.replyFinished({
      sessionKey: "agent:main:aa:operator-chat",
      runId: "run-off",
      text: "Hello while disabled",
      aborted: false,
    });
    await Promise.all(pending);
    expect(routed).toEqual([]);

    enabled = true;
    service.replyFinished({
      sessionKey: "agent:main:aa:operator-chat",
      runId: "run-on",
      text: "Hello while enabled",
      aborted: false,
    });
    await Promise.all(pending);
    expect(routed).toHaveLength(1);
  });

  it("never alerts on any channel in Current mode for NO_REPLY or truncated NO_RE turns", async () => {
    const { operator, service, webAlerts, pushSent, telegramSent, settleAll } = createRoutedWorld();
    switchContactMode({ contactId: operator.id, modeId: "current", now: START });

    service.replyFinished({ sessionKey: CHAT, runId: "run-silent-1", text: "NO_REPLY", aborted: false });
    service.replyFinished({ sessionKey: CHAT, runId: "run-silent-2", text: "  NO_REPLY  ", aborted: false });
    service.replyFinished({ sessionKey: CHAT, runId: "run-silent-3", text: "NO_RE", aborted: false });
    await settleAll();

    expect(webAlerts).toEqual([]);
    expect(pushSent).toEqual([]);
    expect(telegramSent).toEqual([]);
  });

  it("passes initiatorConnId to chatViewers so an active chat-UI turn never alerts in Current mode", async () => {
    const seenOpts: Array<{ initiatorConnId?: string } | undefined> = [];
    const routed: unknown[] = [];
    const pending: Array<Promise<void>> = [];
    const service = createReplyAlertService({
      outbox: {
        submit: (_key, task) => {
          pending.push(task(new AbortController().signal));
          return true;
        },
      },
      chatFacts: () => ({
        chatKind: "chat",
        agentId: "main",
        agentName: "Mai",
        onChannel: false,
        startedElsewhere: false,
        voiceCallLive: false,
      }),
      chatViewers: (_sessionKey, opts) => {
        seenOpts.push(opts);
        return opts?.initiatorConnId === "conn-live-ui" ? [{ deviceId: "franks-browser", userId: "frank" }] : [];
      },
      log: { warn: () => {} },
      route: async (params) => {
        routed.push(params);
        return {
          modeId: "current",
          modeName: "Current",
          strategy: "all-at-once",
          level: "normal",
          notifiedChannels: ["telegram"],
          failedChannels: [],
          skippedChannels: [],
          hasMoreSteps: false,
          nextStepIndex: null,
          stepWaitMs: 600_000,
          deliveries: [],
        } as unknown as RouteNotificationResult;
      },
    });

    service.replyFinished({
      sessionKey: CHAT,
      runId: "run-active-ui",
      text: "Here is your answer.",
      aborted: false,
      initiatorConnId: "conn-live-ui",
    });
    await Promise.all(pending);

    expect(seenOpts).toEqual([{ initiatorConnId: "conn-live-ui" }]);
    expect(routed).toEqual([]);
  });
});
