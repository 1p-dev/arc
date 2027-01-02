import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { PlayerOneSchema } from "../config/zod-schema.js";
import { engramSleepSessionKey } from "../engram/runtime-policy.js";
import { createReplyAlertService, type FinishedReply } from "../notifications/reply-alerts.js";
import { setProcessPlayerOneAuthServiceForTest } from "./player-one-auth-process.js";
import type { PlayerOneAuthService } from "./player-one-auth-service.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { createSessionMessageSubscriberRegistry } from "./server-chat.js";
import { listChatViewers, readReplyChatFacts, type ReplyAlertGatewayConnection } from "./server-reply-alerts.js";

/**
 * Who is looking at a chat and what kind of chat a reply finished in, as the
 * routed reply-alert service reads them from live gateway connections and the
 * session catalogue (D6, A2, N-10).
 */

const CHAT = "agent:main:webchat:6f0c2d5e";

function connection(
  connId: string,
  clientId: string,
  deviceId?: string,
  role: "operator" | "node" = "operator",
): ReplyAlertGatewayConnection {
  return {
    connId,
    connect: {
      role,
      client: { id: clientId, version: "1.0.0", platform: "test", mode: GATEWAY_CLIENT_MODES.UI },
      ...(deviceId ? { device: { id: deviceId, publicKey: "k", signature: "s", signedAt: 1, nonce: "n" } } : {}),
    } as ReplyAlertGatewayConnection["connect"],
  };
}

function signedIn(usersByDevice: Record<string, string>): void {
  setProcessPlayerOneAuthServiceForTest({
    getUserByDeviceId: (deviceId: string) => {
      const id = usersByDevice[deviceId];
      return id ? { id, username: id, role: "admin", createdAt: "2026-11-26T10:00:00.000Z" } : null;
    },
  } as unknown as PlayerOneAuthService);
}

const NO_WINDOWS = (): ReadonlySet<string> => new Set();

function viewers(connections: ReplyAlertGatewayConnection[], subscribed: string[], sessionKey = CHAT) {
  return listChatViewers(
    {
      connections: () => connections,
      messageSubscribersOf: (key) => new Set(key === CHAT ? subscribed : []),
      itemWindowsOf: NO_WINDOWS,
    },
    sessionKey,
  );
}

/** The viewers as the gateway wires them: from the real subscriber registry. */
function viewersFrom(
  registry: ReturnType<typeof createSessionMessageSubscriberRegistry>,
  connections: ReplyAlertGatewayConnection[],
  sessionKey = CHAT,
  initiatorConnId?: string,
) {
  return listChatViewers(
    { connections: () => connections, messageSubscribersOf: registry.get, itemWindowsOf: registry.getItemWindows },
    sessionKey,
    { initiatorConnId },
  );
}

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
});

describe("who is looking at a chat", () => {
  it("is every chat client subscribed to its messages, with the person signed in there", () => {
    signedIn({ "sams-laptop": "sam" });
    const connections = [
      connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop"),
      connection("c2", GATEWAY_CLIENT_IDS.IOS_APP, "sams-phone"),
      connection("c3", GATEWAY_CLIENT_IDS.ANDROID_APP, "alexs-phone"),
    ];
    expect(viewers(connections, ["c1", "c2", "c3"])).toEqual([
      { deviceId: "sams-laptop", userId: "sam" },
      { deviceId: "sams-phone", userId: null },
      { deviceId: "alexs-phone", userId: null },
    ]);
  });

  it("names the person a phone signed in to the platform showed in its instance token", () => {
    signedIn({});
    const phone = {
      ...connection("c1", GATEWAY_CLIENT_IDS.IOS_APP, "sams-phone"),
      internal: { platformToken: { subject: "platform-person" } },
    };
    expect(viewers([phone], ["c1"])).toEqual([{ deviceId: "sams-phone", userId: "platform-person" }]);
  });

  it("leaves out a connection that is open but showing another chat", () => {
    signedIn({ "sams-laptop": "sam" });
    const connections = [connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop")];
    expect(viewers(connections, [])).toEqual([]);
    expect(viewers(connections, ["c1"], "agent:main:webchat:another")).toEqual([]);
  });

  it.each([
    ["the runtime's own connection", GATEWAY_CLIENT_IDS.GATEWAY_CLIENT],
    ["a command line", GATEWAY_CLIENT_IDS.CLI],
    ["a paired computer", GATEWAY_CLIENT_IDS.NODE_HOST],
    ["an Arc app", GATEWAY_CLIENT_IDS.APP],
  ])("does not count %s as a person reading, though it is subscribed", (_name, clientId) => {
    expect(viewers([connection("c1", clientId, "a-device")], ["c1"])).toEqual([]);
  });

  it("counts a chat client with no device as a reader nobody can name", () => {
    expect(viewers([connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI)], ["c1"])).toEqual([
      { deviceId: null, userId: null },
    ]);
  });

  it("names nobody when the gateway runs without sign-in", () => {
    expect(viewers([connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop")], ["c1"])).toEqual([
      { deviceId: "sams-laptop", userId: null },
    ]);
  });

  it("counts the live chat-UI connection that started the turn even if it momentarily unsubscribed", () => {
    signedIn({ "franks-laptop": "frank" });
    const liveUi = connection("conn-active-turn", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "franks-laptop");
    expect(
      listChatViewers(
        {
          connections: () => [liveUi],
          messageSubscribersOf: () => new Set(),
          itemWindowsOf: NO_WINDOWS,
        },
        CHAT,
        { initiatorConnId: "conn-active-turn" },
      ),
    ).toEqual([{ deviceId: "franks-laptop", userId: "frank" }]);
  });

  it("does not count the turn initiator once that chat-UI connection disconnects or if it is not a chat UI", () => {
    signedIn({ "franks-laptop": "frank" });
    expect(
      listChatViewers(
        {
          connections: () => [],
          messageSubscribersOf: () => new Set(),
          itemWindowsOf: NO_WINDOWS,
        },
        CHAT,
        { initiatorConnId: "conn-closed-tab" },
      ),
    ).toEqual([]);

    const cli = connection("conn-cli", GATEWAY_CLIENT_IDS.CLI, "franks-laptop");
    expect(
      listChatViewers(
        {
          connections: () => [cli],
          messageSubscribersOf: () => new Set(),
          itemWindowsOf: NO_WINDOWS,
        },
        CHAT,
        { initiatorConnId: "conn-cli" },
      ),
    ).toEqual([]);
  });

  it("finds subscribers stored under the canonical lowercase sessionKey when queried with mixed case", () => {
    signedIn({ "franks-laptop": "frank" });
    const liveUi = connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "franks-laptop");
    expect(
      listChatViewers(
        {
          connections: () => [liveUi],
          messageSubscribersOf: (key) => new Set(key === CHAT ? ["c1"] : []),
          itemWindowsOf: NO_WINDOWS,
        },
        CHAT.toUpperCase(),
      ),
    ).toEqual([{ deviceId: "franks-laptop", userId: "frank" }]);
  });
});

describe("a window that shows one item of a chat", () => {
  const laptop = (connId: string) => connection(connId, GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop");
  const SAM = { deviceId: "sams-laptop", userId: "sam" };

  it("gets the chat's messages and is not someone looking at the chat", () => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("window", CHAT, { itemWindow: true });
    expect(registry.get(CHAT)).toEqual(new Set(["window"]));
    expect(viewersFrom(registry, [laptop("window")])).toEqual([]);
    expect(viewersFrom(registry, [laptop("window")], CHAT.toUpperCase())).toEqual([]);
  });

  it("hides nobody else who has the chat open", () => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("window", CHAT, { itemWindow: true });
    registry.subscribe("page", CHAT);
    registry.subscribe("phone", CHAT);
    const phone = connection("phone", GATEWAY_CLIENT_IDS.IOS_APP, "alexs-phone");
    expect(viewersFrom(registry, [laptop("window"), laptop("page"), phone])).toEqual([
      SAM,
      { deviceId: "alexs-phone", userId: null },
    ]);
  });

  it.each([
    ["the item first", [{ itemWindow: true }, undefined]],
    ["the chat first", [undefined, { itemWindow: true }]],
  ])("counts as a reader when its connection has the chat open as well, %s", (_name, order) => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    for (const options of order) {
      registry.subscribe("both", CHAT, options);
    }
    expect(viewersFrom(registry, [laptop("both")])).toEqual([SAM]);
  });

  it("is not someone looking at the chat either when the turn began with an answer in it", () => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("window", CHAT, { itemWindow: true });
    expect(viewersFrom(registry, [laptop("window")], CHAT, "window")).toEqual([]);
    expect(viewersFrom(registry, [laptop("window")], CHAT.toUpperCase(), "window")).toEqual([]);
    // Its connection has the chat open as well: a reader, as before.
    registry.subscribe("window", CHAT);
    expect(viewersFrom(registry, [laptop("window")], CHAT, "window")).toEqual([SAM]);
  });

  it("changes nothing for another client that began the turn", () => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("window", CHAT, { itemWindow: true });
    const phone = connection("phone", GATEWAY_CLIENT_IDS.IOS_APP, "alexs-phone");
    expect(viewersFrom(registry, [laptop("window"), phone], CHAT, "phone")).toEqual([
      { deviceId: "alexs-phone", userId: null },
    ]);
  });

  it("is not one after an answer sent while its connection was being made again, on the old connection or the new", () => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("old", CHAT, { itemWindow: true });
    registry.unsubscribeAll("old");
    // The answer went out on the new connection before its subscription; the reply ends after it.
    registry.subscribe("new", CHAT, { itemWindow: true });
    expect(viewersFrom(registry, [laptop("new")], CHAT, "new")).toEqual([]);
    expect(viewersFrom(registry, [laptop("new")], CHAT, "old")).toEqual([]);
  });

  it("is about its own chat only", () => {
    signedIn({ "sams-laptop": "sam" });
    const other = "agent:main:webchat:another";
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("c1", CHAT, { itemWindow: true });
    registry.subscribe("c1", other);
    expect(viewersFrom(registry, [laptop("c1")])).toEqual([]);
    expect(viewersFrom(registry, [laptop("c1")], other)).toEqual([SAM]);
  });

  it("is not one either once its item was put back and only its empty page is left, while the turn it began runs on", () => {
    signedIn({ "sams-laptop": "sam" });
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("c1", CHAT, { itemWindow: true });
    registry.unsubscribe("c1", CHAT);
    expect(registry.get(CHAT)).toEqual(new Set());
    expect(viewersFrom(registry, [laptop("c1")], CHAT, "c1")).toEqual([]);
    // The page goes on to open the chat: a reader from then on.
    registry.subscribe("c1", CHAT);
    expect(viewersFrom(registry, [laptop("c1")], CHAT, "c1")).toEqual([SAM]);
  });

  it("leaves nothing behind once it has disconnected, also one that had unsubscribed", () => {
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("c1", CHAT, { itemWindow: true });
    registry.subscribe("c2", CHAT, { itemWindow: true });
    registry.unsubscribe("c2", CHAT);
    registry.unsubscribeAll("c1");
    registry.unsubscribeAll("c2");
    expect(registry.getItemWindows(CHAT)).toEqual(new Set());
  });
});

describe("what kind of chat a reply finished in", () => {
  it.each([
    ["a chat in the web UI", "agent:main:webchat:6f0c2d5e", { chatKind: "chat", agentId: "main", onChannel: false }],
    ["the main chat", "agent:main:main", { chatKind: "chat", agentId: "main", onChannel: false }],
    ["a chat on Telegram", "agent:main:telegram:direct:12345", { chatKind: "chat", agentId: "main", onChannel: true }],
    ["a chat on WhatsApp", "agent:main:whatsapp:direct:4915", { chatKind: "chat", agentId: "main", onChannel: true }],
    ["a scheduled run", "agent:main:cron:nightly:run:1", { chatKind: "scheduled", agentId: "main", onChannel: false }],
    ["a flow run", "agent:main:flowdown:invoice:run-1", { chatKind: "flow", agentId: "main", onChannel: false }],
  ])("%s", (_name, sessionKey, expected) => {
    expect(readReplyChatFacts(sessionKey)).toMatchObject({
      ...expected,
      startedElsewhere: false,
      voiceCallLive: false,
    });
  });

  it("always has a name to put in the title", () => {
    expect(readReplyChatFacts("agent:main:webchat:6f0c2d5e").agentName.length).toBeGreaterThan(0);
  });

  it.each([
    ["an ACP harness worker (agy-pc)", "agent:agy-pc:acp:e44ad7d7-9951-42fa-89c9-b5cd3a5fe57b"],
    ["an ACP harness worker (arc-coder)", "agent:arc-coder:acp:5d06abdb"],
    ["a subagent session", "agent:arc-manager:subagent:a2a-c43eb3df"],
    ["a nested subagent session", "agent:main:aa:x:subagent:y"],
    ["an agent-to-agent session", "agent:main:a2a:digest-1"],
  ])("marks %s as a worker session", (_name, sessionKey) => {
    expect(readReplyChatFacts(sessionKey).workerSession).toBe(true);
  });

  it("marks sessions with a parent in the index as worker sessions and keeps root operator chats clear", () => {
    setChatCatalogDbPathForTests(":memory:");
    const rootChat = "agent:main:aa:operator-root";
    const childChat = "agent:main:aa:spawned-child";
    const leadOnlyChat = "agent:main:aa:lead-linked";
    sessionIndexSetLineage(rootChat, { leadKey: null, rootKey: rootChat, depth: 0 });
    sessionIndexSetLineage(childChat, { leadKey: rootChat, rootKey: rootChat, depth: 1 });
    sessionIndexSetLineage(leadOnlyChat, { leadKey: rootChat, rootKey: rootChat, depth: 0 });

    expect(readReplyChatFacts(rootChat).workerSession).toBeUndefined();
    expect(readReplyChatFacts(childChat).workerSession).toBe(true);
    expect(readReplyChatFacts(leadOnlyChat).workerSession).toBe(true);
  });
});

describe("chats no person types in", () => {
  const ENGRAM_SLEEP = "agent:engram:sleep:local-arc-memory:8fdaf07f-3c1e-4b52-9d0a-6a1e2b3c4d5e";
  const HOOK_INGRESS = "agent:local-lead:hook:ingress";
  const ENGRAM_OWN_CHAT = "agent:engram:aa:444a0a1b-7c2d-4e8f-9a01-b2c3d4e5f6a7";
  const ENGRAM_MAIN = "agent:engram:main";

  it.each([
    ["an Engram memory sleep", ENGRAM_SLEEP],
    [
      "a sleep keyed as the coordinator builds it",
      engramSleepSessionKey("div-arc-ui", "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0"),
    ],
    ["the main agent's webhook ingress chat", "agent:main:hook:ingress"],
    ["another agent's webhook ingress chat", HOOK_INGRESS],
    ["a webhook chat the caller named", "agent:ops-manager:hook:gmail:1"],
  ])("marks %s as a worker session", (_name, sessionKey) => {
    expect(readReplyChatFacts(sessionKey)).toMatchObject({ chatKind: "chat", workerSession: true });
  });

  it("keeps a person's chat clear, including one a webhook was routed into and their own chats with Engram", () => {
    expect(readReplyChatFacts(CHAT).workerSession).toBeUndefined();
    expect(readReplyChatFacts(ENGRAM_OWN_CHAT)).toMatchObject({ chatKind: "chat", agentId: "engram" });
    expect(readReplyChatFacts(ENGRAM_OWN_CHAT).workerSession).toBeUndefined();
    expect(readReplyChatFacts(ENGRAM_MAIN)).toMatchObject({ chatKind: "chat", agentId: "engram" });
    expect(readReplyChatFacts(ENGRAM_MAIN).workerSession).toBeUndefined();
    expect(readReplyChatFacts("agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7").workerSession).toBeUndefined();
  });

  it("alerts for a reply in the person's own chats, Engram's included, and never for a sleep or a webhook's chat", async () => {
    const work: Promise<void>[] = [];
    const route = vi.fn(async () => ({ failedChannels: [] }));
    const service = createReplyAlertService({
      outbox: { submit: (_label, task) => void work.push(task(new AbortController().signal)) },
      chatFacts: readReplyChatFacts,
      chatViewers: () => [],
      route: route as unknown as NonNullable<Parameters<typeof createReplyAlertService>[0]["route"]>,
      now: () => 1_766_000_000_000,
      log: { warn: () => undefined },
    });
    const finished = (sessionKey: string, runId: string): FinishedReply => ({
      sessionKey,
      runId,
      text: "All the content is now in nodes.",
      aborted: false,
    });

    service.replyFinished(finished(ENGRAM_SLEEP, "sleep-run"));
    service.replyFinished(finished(HOOK_INGRESS, "hook-run"));
    service.replyFinished(finished(CHAT, "chat-run"));
    service.replyFinished(finished(ENGRAM_OWN_CHAT, "engram-chat-run"));
    service.replyFinished(finished(ENGRAM_MAIN, "engram-main-run"));
    await Promise.all(work);

    const routed = route.mock.calls.map((call) => (call as unknown as [{ kind: string; chatId: string }])[0]);
    expect(routed.map(({ kind, chatId }) => ({ kind, chatId }))).toEqual([
      { kind: "reply", chatId: CHAT },
      { kind: "reply", chatId: ENGRAM_OWN_CHAT },
      { kind: "reply", chatId: ENGRAM_MAIN },
    ]);
  });
});

describe("gateway.notifications.replyAlerts.enabled config schema (T-2b616525581c)", () => {
  it("accepts boolean enabled and rejects unknown sibling keys", () => {
    const off = PlayerOneSchema.safeParse({ gateway: { notifications: { replyAlerts: { enabled: false } } } });
    expect(off.success).toBe(true);

    const on = PlayerOneSchema.safeParse({ gateway: { notifications: { replyAlerts: { enabled: true } } } });
    expect(on.success).toBe(true);

    const bad = PlayerOneSchema.safeParse({ gateway: { notifications: { replyAlerts: { enabled: "nope" } } } });
    expect(bad.success).toBe(false);

    const extra = PlayerOneSchema.safeParse({ gateway: { notifications: { replyAlerts: { unknown: true } } } });
    expect(extra.success).toBe(false);
  });
});
