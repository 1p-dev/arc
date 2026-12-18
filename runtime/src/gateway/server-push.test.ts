import { afterEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { sessionIndexMarkAllRead } from "../chat-catalog/session-index.js";
import { importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { IncomingCalls } from "../push/incoming-call.js";
import { buildApnsPushMessage, buildFcmPushMessage, pushCollapseId } from "../push/notification.js";
import { createPushOutbox, PUSH_OUTBOX_MAX_QUEUED, PUSH_OUTBOX_WIDTH } from "../push/outbox.js";
import { mayAutoStart } from "../push/run-push.js";
import { PRIMARY_OWNER_META_KEY, recordOperatorParticipation } from "../sidebar/operator-participation.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import {
  buildPhoneOperatorPushRequest,
  listConnectedChatDevices,
  type PushGatewayConnection,
  phoneTakesNormalAlerts,
  readRunPushChatFacts,
  ringForPhoneChannel,
  RUN_PUSH_OUTBOX_GATE,
  RUN_PUSH_OUTBOX_MAX_QUEUED,
  RUN_PUSH_OUTBOX_WIDTH,
  unreadChatCount,
} from "./server-push.js";
import { readReplyChatFacts } from "./server-reply-alerts.js";

const CHAT = "agent:ready:webchat:6f0c2d5e";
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

  it("a helper's or teammate's chat is a worker's, and the person's own chat is not", () => {
    expect(readRunPushChatFacts("agent:main:subagent:a2a-7d1e")).toMatchObject({ workerSession: true });
    expect(readRunPushChatFacts(CHAT)).not.toHaveProperty("workerSession");
    expect(readRunPushChatFacts(CHAT)).not.toHaveProperty("pretend");
  });

  it("has no title without a catalogue row, which is what a phone without a preview gets anyway", () => {
    expect(readRunPushChatFacts(CHAT)).not.toHaveProperty("title");
  });

  it("agrees with the reply's facts on what kind of chat it is", () => {
    for (const key of [CHAT, "agent:main:telegram:direct:12345", "agent:main:cron:nightly:run:1"]) {
      const reply = readReplyChatFacts(key);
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

describe("which chats may start a run's status on a phone", () => {
  it.each([
    ["an Engram memory sleep", "agent:engram:sleep:local-arc-memory:8fdaf07f-3c1e-4b52-9d0a-6a1e2b3c4d5e"],
    ["the main agent's webhook ingress chat", "agent:main:hook:ingress"],
    ["another agent's webhook ingress chat", "agent:local-lead:hook:ingress"],
  ])("never %s", (_name, sessionKey) => {
    const facts = readRunPushChatFacts(sessionKey);
    expect(facts).toMatchObject({ chatKind: "chat", workerSession: true });
    expect(mayAutoStart(facts)).toBe(false);
  });

  it.each([
    ["the person's own chat", CHAT],
    ["the person's own chat with Engram", "agent:engram:aa:444a0a1b-7c2d-4e8f-9a01-b2c3d4e5f6a7"],
    ["the person's main chat with Engram", "agent:engram:main"],
  ])("still %s", (_name, sessionKey) => {
    const facts = readRunPushChatFacts(sessionKey);
    expect(facts).not.toHaveProperty("workerSession");
    expect(mayAutoStart(facts)).toBe(true);
  });

  it("skips the same chats the reply alerts skip", () => {
    for (const key of [
      CHAT,
      "agent:engram:sleep:div-arc-ui:0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0",
      "agent:engram:aa:444a0a1b",
      "agent:ops-manager:hook:gmail:1",
      "agent:main:subagent:a2a-7d1e",
    ]) {
      expect(readRunPushChatFacts(key).workerSession ?? false).toBe(readReplyChatFacts(key).workerSession ?? false);
    }
  });
});

describe("whether the person's mode sends a normal alert to the phone", () => {
  it("yes when the route's steps hold the phone, no when they do not or the route cannot be read", () => {
    expect(phoneTakesNormalAlerts(() => ({ steps: [{ channelId: "web-ui" }, { channelId: "push" }] }))).toBe(true);
    expect(phoneTakesNormalAlerts(() => ({ steps: [{ channelId: "web-ui" }] }))).toBe(false);
    expect(phoneTakesNormalAlerts(() => ({ steps: [] }))).toBe(false);
    expect(
      phoneTakesNormalAlerts(() => {
        throw new Error("no modes table");
      }),
    ).toBe(false);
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

  it("uses the agent name as title — never senderName or a chat title — and preserves question/approval kinds", () => {
    const mappedQuestion = buildPhoneOperatorPushRequest(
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

    expect(mappedQuestion).toEqual({
      requestId: "op_42",
      itemId: "op_42",
      webPath: "/inbox/op_42",
      kind: "question",
      level: "urgent",
      reason: "Deploy stalled",
      title: "Ready",
      chatId: "agent:ready:webchat:abc",
      previewSource: "Approve the release?",
      request: { kind: "choice", options: ["Approve", "Cancel"] },
    });

    const mappedApproval = buildPhoneOperatorPushRequest(
      {
        itemId: "op_44",
        kind: "approval",
        level: "normal",
        tags: ["source:agent", "kind:approval", "recipient:operator"],
        senderName: "Ready",
        senderAgentId: "ready",
        text: "Run production migration?",
        chatId: "agent:ready:webchat:abc",
        expectReply: true,
      },
      resolveName,
    );

    expect(mappedApproval).toEqual({
      requestId: "op_44",
      itemId: "op_44",
      webPath: "/inbox/op_44",
      kind: "approval",
      level: "normal",
      title: "Ready",
      chatId: "agent:ready:webchat:abc",
      previewSource: "Run production migration?",
      request: { kind: "text" },
    });
  });

  it("carries requestId, itemId, and webPath for info and notice entries, and omits webPath for replies", () => {
    for (const kind of ["info", "notice"] as const) {
      const mapped = buildPhoneOperatorPushRequest(
        {
          itemId: `op_${kind}`,
          kind,
          level: "low",
          tags: ["source:agent", `kind:${kind}`, "recipient:operator"],
          senderName: "Ready",
          senderAgentId: "ready",
          text: "Backup finished with 0 warnings",
          chatId: CHAT,
          expectReply: false,
        },
        resolveName,
      );
      expect(mapped).toEqual({
        requestId: `op_${kind}`,
        itemId: `op_${kind}`,
        webPath: `/inbox/op_${kind}`,
        kind,
        level: "low",
        title: "Ready",
        chatId: CHAT,
        previewSource: "Backup finished with 0 warnings",
      });
      const apns = buildApnsPushMessage(
        mapped,
        { preview: false, refKey: REF_KEY },
        { allowPreviews: false, nowMs: 1 },
      );
      expect(apns.payload).toMatchObject({
        requestId: `op_${kind}`,
        itemId: `op_${kind}`,
        webPath: `/inbox/op_${kind}`,
        kind,
      });
      const fcm = buildFcmPushMessage(
        mapped,
        { preview: false, token: "fcm-tok", refKey: REF_KEY },
        { allowPreviews: false, nowMs: 1 },
      );
      expect(fcm.message.data).toMatchObject({
        requestId: `op_${kind}`,
        itemId: `op_${kind}`,
        webPath: `/inbox/op_${kind}`,
        kind,
      });
    }
  });

  it("maps routed reply alerts (N-10) to wire kind 'reply', category 'reply', interruption-level 'active', and messages channel", () => {
    const mapped = buildPhoneOperatorPushRequest(
      {
        kind: "reply",
        level: "normal",
        tags: ["source:agent", "kind:reply", "recipient:operator"],
        senderName: "Ready",
        senderAgentId: "ready",
        text: "The build is green.",
        chatId: CHAT,
        expectReply: false,
      },
      resolveName,
    );

    expect(mapped).toEqual({
      kind: "reply",
      level: "normal",
      title: "Ready",
      chatId: CHAT,
      previewSource: "The build is green.",
    });

    const apns = buildApnsPushMessage(mapped, { preview: false, refKey: REF_KEY }, { allowPreviews: false, nowMs: 1 });
    expect(apns.payload).toMatchObject({
      aps: { alert: { title: "Ready", body: "New message" }, "interruption-level": "active", category: "reply" },
      kind: "reply",
      level: "normal",
    });
    expect(apns.payload).not.toHaveProperty("requestId");
    expect(apns.payload).not.toHaveProperty("itemId");
    expect(apns.payload).not.toHaveProperty("webPath");

    const fcm = buildFcmPushMessage(
      mapped,
      { preview: false, token: "fcm-tok", refKey: REF_KEY },
      { allowPreviews: false, nowMs: 1 },
    );
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "messages" } });
    expect(pushCollapseId(mapped, REF_KEY)).toBe(
      pushCollapseId({ kind: "reply", title: "Ready", chatId: CHAT }, REF_KEY),
    );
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
      webPath: "/inbox/op_43",
      kind: "notice",
      level: "urgent",
      title: PRODUCT_NAME,
      chatId: "agent:ready:flowdown:invoice:run-1",
      previewSource: "Invoice failed",
    });
  });

  it("maps operator test sends to kind 'test' with no itemId, omitted APNs category, passive interruption-level, and messages channel", () => {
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
      kind: "test",
      level: "low",
      title: "Ready",
      previewSource: "Test notification from Communication page",
    });

    const apns = buildApnsPushMessage(mapped, { preview: false, refKey: REF_KEY }, { allowPreviews: false, nowMs: 1 });
    expect(apns.payload.aps).toMatchObject({
      alert: { title: "Ready", body: "Test notification" },
      "interruption-level": "passive",
    });
    expect(apns.payload.aps).not.toHaveProperty("category");
    expect(apns.payload).not.toHaveProperty("requestId");
    expect(apns.payload).not.toHaveProperty("itemId");
    expect(apns.payload).not.toHaveProperty("webPath");

    const fcm = buildFcmPushMessage(
      mapped,
      { preview: false, token: "fcm-tok", refKey: REF_KEY },
      { allowPreviews: false, nowMs: 1 },
    );
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "messages" } });
    expect(pushCollapseId(mapped, REF_KEY)).toBe(pushCollapseId({ kind: "test", title: "Ready" }, REF_KEY));
  });

  it("pins build-10 APNs categories and request shapes for options + separate recommendation", () => {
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
      aps: { "interruption-level": "active", category: "request.op:op_3" },
      kind: "question",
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
      aps: { "interruption-level": "active", category: "question" },
      kind: "question",
      requestKind: "text",
    });
    expect(apnsText.payload).not.toHaveProperty("options");
  });
});

describe("the phone channel's ring over the gateway's ringer", () => {
  const ringInput = { itemId: "req-1", chatId: "agent:main:main", reason: "Production is down", senderAgentId: "ops" };

  it("hands the item, chat, reason and calling agent to the ringer and answers how many took it", async () => {
    const ring = vi.fn<IncomingCalls["ring"]>(async () => ({
      ok: true as const,
      callId: "call-1",
      rung: 1,
      phones: 2,
      reasonWritten: false,
    }));
    const calls: IncomingCalls = { ring, declined: vi.fn() };
    expect(await ringForPhoneChannel(calls, ringInput)).toEqual({ rung: 1, phones: 2 });
    expect(ring).toHaveBeenCalledWith({
      itemId: "req-1",
      chatId: "agent:main:main",
      reason: "Production is down",
      agentId: "ops",
    });
  });

  it("says no-phone when nothing can take a call, and a failed ring otherwise", async () => {
    const noPhone: IncomingCalls = {
      ring: async () => ({ ok: false, reason: "no-phone", error: "none" }),
      declined: vi.fn(),
    };
    expect(await ringForPhoneChannel(noPhone, ringInput)).toBe("no-phone");
    const invalid: IncomingCalls = {
      ring: async () => ({ ok: false, reason: "invalid", error: "bad" }),
      declined: vi.fn(),
    };
    expect(await ringForPhoneChannel(invalid, ringInput)).toEqual({ rung: 0, phones: 0 });
  });
});

describe("unreadChatCount for the phone push badge (T-1214)", () => {
  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
  });

  it("counts only unread non-archived operator chats in session_operator_last and excludes workers", async () => {
    setPlayerOneDbPathForTests(":memory:");
    const db = getPlayerOneDb();
    const ownerId = "owner-user-1";
    db.prepare("INSERT OR REPLACE INTO player_one_meta (key, value) VALUES (?, ?)").run(
      PRIMARY_OWNER_META_KEY,
      ownerId,
    );

    const ts = "2026-12-14T16:00:00.000Z";
    importChats([
      {
        sessionKey: "agent:main:aa:mine-1",
        sessionId: "s1",
        agentId: "main",
        unreadAgentCount: 2,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:aa:mine-2",
        sessionId: "s2",
        agentId: "main",
        unreadAgentCount: 1,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:aa:mine-read",
        sessionId: "s3",
        agentId: "main",
        unreadAgentCount: 0,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:aa:mine-archived",
        sessionId: "s4",
        agentId: "main",
        unreadAgentCount: 3,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:aa:not-mine",
        sessionId: "s5",
        agentId: "main",
        unreadAgentCount: 4,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:aa:other-user",
        sessionId: "s6",
        agentId: "main",
        unreadAgentCount: 2,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:arc-coder:acp:worker-1",
        sessionId: "s7",
        agentId: "arc-coder",
        unreadAgentCount: 5,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:subagent:helper-1",
        sessionId: "s8",
        agentId: "main",
        unreadAgentCount: 6,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:main:cron:nightly:run:1",
        sessionId: "s9",
        agentId: "main",
        unreadAgentCount: 1,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        sessionKey: "agent:passthrough:ext:api-1",
        sessionId: "s10",
        agentId: "passthrough",
        unreadAgentCount: 1,
        messageCount: 2,
        createdAt: ts,
        updatedAt: ts,
      },
    ]);
    // Mark archived row in SQL (importChats does not carry isArchived) and mark worker rows as
    // chatKind='chat' (like persistent ACP / detached subagent) AND record operator participation
    // on one ACP row to prove worker sessions are excluded even if present in session_operator_last.
    db.prepare("UPDATE session_index SET isArchived = 1 WHERE sessionKey = ?").run("agent:main:aa:mine-archived");
    db.prepare("UPDATE session_index SET chatKind = 'chat' WHERE sessionKey IN (?, ?)").run(
      "agent:arc-coder:acp:worker-1",
      "agent:main:subagent:helper-1",
    );

    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:mine-1",
      agentId: "main",
      operatorId: ownerId,
      emitEvent: false,
      db,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:mine-2",
      agentId: "main",
      operatorId: ownerId,
      emitEvent: false,
      db,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:mine-read",
      agentId: "main",
      operatorId: ownerId,
      emitEvent: false,
      db,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:mine-archived",
      agentId: "main",
      operatorId: ownerId,
      emitEvent: false,
      db,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:arc-coder:acp:worker-1",
      agentId: "arc-coder",
      operatorId: ownerId,
      emitEvent: false,
      db,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:other-user",
      agentId: "main",
      operatorId: "other-user-2",
      emitEvent: false,
      db,
    });

    expect(unreadChatCount()).toBe(2);
    // Sidebar's My chats unread count agrees on operator chats (excluding the synthetic ACP row once cleared).
    db.prepare("UPDATE session_index SET unread = 0, unreadAgentCount = 0 WHERE sessionKey = ?").run(
      "agent:arc-coder:acp:worker-1",
    );
    expect(sessionIndexMarkAllRead({ participatedByOperatorId: ownerId, dryRun: true }).count).toBe(2);
  });
});
