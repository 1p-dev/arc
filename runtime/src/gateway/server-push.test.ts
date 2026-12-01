import { afterEach, describe, expect, it } from "vitest";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { buildApnsPushMessage, buildFcmPushMessage, pushCollapseId } from "../push/notification.js";
import { createPushOutbox, PUSH_OUTBOX_MAX_QUEUED, PUSH_OUTBOX_WIDTH } from "../push/outbox.js";
import { setProcessPlayerOneAuthServiceForTest } from "./player-one-auth-process.js";
import type { PlayerOneAuthService } from "./player-one-auth-service.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import {
  buildPhoneOperatorPushRequest,
  listChatViewers,
  listConnectedChatDevices,
  type PushGatewayConnection,
  readPushChatFacts,
  readRunPushChatFacts,
  RUN_PUSH_OUTBOX_GATE,
  RUN_PUSH_OUTBOX_MAX_QUEUED,
  RUN_PUSH_OUTBOX_WIDTH,
} from "./server-push.js";

/**
 * Who is looking at a chat, as the phone notifications read it from the live
 * connections and their message subscriptions.
 */

const CHAT = "agent:main:webchat:6f0c2d5e";
/** A phone registration's collapse-id and chatRef key, made up for the test. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

function connection(
  connId: string,
  clientId: string,
  deviceId?: string,
  role: "operator" | "node" = "operator",
): PushGatewayConnection {
  return {
    connId,
    connect: {
      role,
      client: { id: clientId, version: "1.0.0", platform: "test", mode: GATEWAY_CLIENT_MODES.UI },
      ...(deviceId ? { device: { id: deviceId, publicKey: "k", signature: "s", signedAt: 1, nonce: "n" } } : {}),
    } as PushGatewayConnection["connect"],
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

function viewers(connections: PushGatewayConnection[], subscribed: string[], sessionKey = CHAT) {
  return listChatViewers(
    {
      connections: () => connections,
      messageSubscribersOf: (key) => new Set(key === CHAT ? subscribed : []),
    },
    sessionKey,
  );
}

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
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
      // A phone app has no browser session: the service names its person from its registration.
      { deviceId: "sams-phone", userId: null },
      { deviceId: "alexs-phone", userId: null },
    ]);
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
});

describe("what kind of chat a reply finished in", () => {
  it.each([
    ["a chat in the web UI", "agent:main:webchat:6f0c2d5e", { chatKind: "chat", onChannel: false }],
    ["the main chat", "agent:main:main", { chatKind: "chat", onChannel: false }],
    ["a chat on Telegram", "agent:main:telegram:direct:12345", { chatKind: "chat", onChannel: true }],
    ["a chat on WhatsApp", "agent:main:whatsapp:direct:4915", { chatKind: "chat", onChannel: true }],
    ["a scheduled run", "agent:main:cron:nightly:run:1", { chatKind: "scheduled", onChannel: false }],
    ["a flow run", "agent:main:flowdown:invoice:run-1", { chatKind: "flow", onChannel: false }],
  ])("%s", (_name, sessionKey, expected) => {
    expect(readPushChatFacts(sessionKey)).toMatchObject({ ...expected, startedElsewhere: false, voiceCallLive: false });
  });

  it("always has a name to put in the title", () => {
    expect(readPushChatFacts("agent:main:webchat:6f0c2d5e").agentName.length).toBeGreaterThan(0);
  });
});

describe("which devices follow a run themselves", () => {
  it("is every chat client with a device, whatever chat it shows", () => {
    const connections = [
      connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI, "sams-laptop"),
      connection("c2", GATEWAY_CLIENT_IDS.IOS_APP, " sams-phone "),
      connection("c3", GATEWAY_CLIENT_IDS.ANDROID_APP, "alexs-pixel"),
      connection("c4", GATEWAY_CLIENT_IDS.ANDROID_APP, "alexs-pixel"),
    ];
    expect(listConnectedChatDevices({ connections: () => connections })).toEqual(
      new Set(["sams-laptop", "sams-phone", "alexs-pixel"]),
    );
  });

  it("leaves out a connection with no device, and one that is not a chat client", () => {
    const connections = [
      connection("c1", GATEWAY_CLIENT_IDS.WEBCHAT_UI),
      connection("c2", GATEWAY_CLIENT_IDS.CLI, "a-cli"),
      connection("c3", GATEWAY_CLIENT_IDS.IOS_APP, "   "),
    ];
    expect(listConnectedChatDevices({ connections: () => connections })).toEqual(new Set());
  });
});

describe("what a run's status needs of a chat", () => {
  it.each([
    ["a chat in the web UI", "agent:main:webchat:6f0c2d5e", { chatKind: "chat", onChannel: false, harness: false }],
    ["a chat on Telegram", "agent:main:telegram:direct:12345", { chatKind: "chat", onChannel: true, harness: false }],
    ["a scheduled run", "agent:main:cron:nightly:run:1", { chatKind: "scheduled", onChannel: false, harness: false }],
    ["a coding harness's chat", "agent:arc-coder:acp:2b7c9f10-1111-4c3a-9d55-0e2f3a4b5c6d", { harness: true }],
  ])("%s", (_name, sessionKey, expected) => {
    const facts = readRunPushChatFacts(sessionKey);
    expect(facts).toMatchObject({ ...expected, startedElsewhere: false, voiceCallLive: false });
    expect(facts.agentName.length).toBeGreaterThan(0);
  });

  it("has no title without a catalogue row, which is what a phone without a preview gets anyway", () => {
    expect(readRunPushChatFacts(CHAT)).not.toHaveProperty("title");
  });

  it("agrees with the reply's facts on what kind of chat it is", () => {
    for (const key of [CHAT, "agent:main:telegram:direct:12345", "agent:main:cron:nightly:run:1"]) {
      const reply = readPushChatFacts(key);
      expect(readRunPushChatFacts(key)).toMatchObject({
        chatKind: reply.chatKind,
        onChannel: reply.onChannel,
        startedElsewhere: reply.startedElsewhere,
        voiceCallLive: reply.voiceCallLive,
        agentName: reply.agentName,
      });
    }
  });
});

describe("the run status's own outbox", () => {
  it("is a gate apart from the notifications', narrower and with a shorter queue", () => {
    expect(RUN_PUSH_OUTBOX_GATE).not.toBe("push-outbox");
    expect(RUN_PUSH_OUTBOX_WIDTH).toBeLessThanOrEqual(PUSH_OUTBOX_WIDTH);
    expect(RUN_PUSH_OUTBOX_MAX_QUEUED).toBeLessThan(PUSH_OUTBOX_MAX_QUEUED);
  });

  it("a full run outbox drops run work, never a notification", async () => {
    const warn = () => {};
    const runs = createPushOutbox({
      log: { warn },
      gateKey: `${RUN_PUSH_OUTBOX_GATE}-test`,
      width: RUN_PUSH_OUTBOX_WIDTH,
      maxQueued: RUN_PUSH_OUTBOX_MAX_QUEUED,
    });
    const notifications = createPushOutbox({ log: { warn }, gateKey: "push-outbox-test" });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (let index = 0; index < RUN_PUSH_OUTBOX_WIDTH + RUN_PUSH_OUTBOX_MAX_QUEUED + 20; index += 1) {
      runs.submit("run-step", async () => await held);
    }
    let notified = false;
    notifications.submit("operator-request", async () => {
      notified = true;
    });
    await notifications.settled();
    expect(notified).toBe(true);
    release();
    await runs.settled();
    expect(runs.counters().dropped).toBe(20);
    expect(notifications.counters()).toMatchObject({ done: 1, dropped: 0 });
  });
});

describe("mapping a notification delivery to a phone push request", () => {
  const resolveName = (agentId: string) => (agentId === "ready" ? "Ready" : undefined);

  it("uses the agent name as title — never senderName or a chat title — and preserves additive fields", () => {
    const mapped = buildPhoneOperatorPushRequest(
      {
        itemId: "op_42",
        kind: "question",
        level: "urgent",
        reason: "Deploy stalled",
        tags: ["source:agent", "kind:question", "recipient:operator"],
        senderName: "Chat titled 'Secret Salary Discussion'",
        senderAgentId: "ready",
        text: "Approve the release?",
        chatId: "agent:ready:webchat:abc",
        expectReply: true,
        options: ["Approve", "Cancel"],
      },
      resolveName,
    );

    expect(mapped).toEqual({
      requestId: "op_42",
      itemId: "op_42",
      kind: "request",
      level: "urgent",
      reason: "Deploy stalled",
      title: "Ready",
      chatId: "agent:ready:webchat:abc",
      previewSource: "Approve the release?",
      request: { kind: "choice", options: ["Approve", "Cancel"] },
    });
  });

  it("falls back to PRODUCT_NAME for non-agent sources even when a session chatId is present", () => {
    const mapped = buildPhoneOperatorPushRequest(
      {
        itemId: "op_43",
        kind: "notice",
        level: "urgent",
        tags: ["source:flow", "kind:notice", "recipient:operator"],
        senderName: "flow invoice-bot",
        text: "Invoice failed",
        chatId: "agent:ready:flowdown:invoice:run-1",
        expectReply: false,
      },
      resolveName,
    );

    expect(mapped).toEqual({
      requestId: "op_43",
      itemId: "op_43",
      kind: "notice",
      level: "urgent",
      title: PRODUCT_NAME,
      chatId: "agent:ready:flowdown:invoice:run-1",
      previewSource: "Invoice failed",
    });
  });

  it("keeps the existing wire for operator test sends (kind: notice, agent title, requests channel, notice collapse id)", () => {
    const mapped = buildPhoneOperatorPushRequest(
      {
        itemId: "op_test",
        kind: "test",
        level: "low",
        tags: ["source:agent", "kind:test"],
        senderName: "ui",
        senderAgentId: "ready",
        text: "Test notification from Communication page",
        expectReply: false,
      },
      resolveName,
    );

    expect(mapped).toEqual({
      requestId: "op_test",
      itemId: "op_test",
      kind: "notice",
      level: "low",
      title: "Ready",
      previewSource: "Test notification from Communication page",
    });

    const fcm = buildFcmPushMessage(
      mapped,
      { preview: false, token: "fcm-tok", refKey: REF_KEY },
      { allowPreviews: false, nowMs: 1 },
    );
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "requests" } });
    expect(pushCollapseId(mapped, REF_KEY)).toBe(
      pushCollapseId({ kind: "notice", title: "Ready", requestId: "op_test" }, REF_KEY),
    );
  });

  it("pins byte-identical APNs categories and request shapes for options + separate recommendation", () => {
    const threePlusRec = buildPhoneOperatorPushRequest(
      {
        itemId: "op_3",
        kind: "question",
        level: "normal",
        tags: ["source:agent", "kind:question"],
        senderName: "agent ready",
        senderAgentId: "ready",
        text: "Pick one",
        expectReply: true,
        options: ["A", "B", "C"],
        recommendation: "D",
      },
      resolveName,
    );
    expect(threePlusRec.request).toEqual({ kind: "choice", options: ["A", "B", "C"] });
    const apnsThree = buildApnsPushMessage(
      threePlusRec,
      { preview: true, refKey: REF_KEY },
      { allowPreviews: true, nowMs: 1 },
    );
    expect(apnsThree.payload).toMatchObject({
      aps: { category: "request.op:op_3" },
      requestKind: "choice",
      options: JSON.stringify(["A", "B", "C"]),
    });

    const noOptionsWithRec = buildPhoneOperatorPushRequest(
      {
        itemId: "op_rec_only",
        kind: "question",
        level: "normal",
        tags: ["source:agent", "kind:question"],
        senderName: "agent ready",
        senderAgentId: "ready",
        text: "Any comments?",
        expectReply: true,
        recommendation: "D",
      },
      resolveName,
    );
    expect(noOptionsWithRec.request).toEqual({ kind: "text" });
    const apnsText = buildApnsPushMessage(
      noOptionsWithRec,
      { preview: true, refKey: REF_KEY },
      { allowPreviews: true, nowMs: 1 },
    );
    expect(apnsText.payload).toMatchObject({
      aps: { category: "requests" },
      requestKind: "text",
    });
    expect(apnsText.payload).not.toHaveProperty("options");
  });
});
