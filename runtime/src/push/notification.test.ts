import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildApnsPushMessage,
  buildFcmPushMessage,
  previewLine,
  PUSH_PREVIEW_MAX_CHARS,
  pushAndroidChannelId,
  pushApnsCategory,
  pushApnsInterruptionLevel,
  pushChatRef,
  pushCollapseId,
  type PushInstanceFacts,
  type PushNotification,
  type PushNotificationKind,
} from "./notification.js";

const NOW_MS = 1_700_000_000_000;
const CHAT = "agent:main:webchat:6f0c2d5e";
/** 32 bytes, base64url, as `push.register` hands a phone its key. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");
const OTHER_REF_KEY = Buffer.alloc(32, 9).toString("base64url");
const CHAT_REF = pushChatRef(REF_KEY, CHAT);

const closed: PushInstanceFacts = { instanceOrigin: "https://arc.example.com", allowPreviews: false, nowMs: NOW_MS };
const open: PushInstanceFacts = { ...closed, allowPreviews: true };

const reply: PushNotification = {
  kind: "reply",
  level: "normal",
  title: "Ready",
  chatId: CHAT,
  previewSource: "The **build** is green.\n\nI also tidied the changelog.",
  badge: 3,
};

const question: PushNotification = {
  kind: "question",
  level: "normal",
  title: "Ready",
  chatId: CHAT,
  requestId: "op_123",
  itemId: "op_123",
  previewSource: "Shall I send the invoice to Sam?",
};

const approval: PushNotification = {
  kind: "approval",
  level: "normal",
  title: "Ready",
  chatId: CHAT,
  requestId: "op_124",
  itemId: "op_124",
  previewSource: "Approve the production deploy?",
};

const wantsPreview = { preview: true, token: "fcm-token", refKey: REF_KEY };
const noPreview = { preview: false, token: "fcm-token", refKey: REF_KEY };

describe("the chat's name in a notification", () => {
  it("is HMAC-SHA256 of the session key under the phone's refKey, base64url, its first 22 characters", () => {
    const expected = createHmac("sha256", Buffer.from(REF_KEY, "base64url"))
      .update(CHAT, "utf8")
      .digest("base64url")
      .slice(0, 22);
    expect(CHAT_REF).toBe(expected);
    expect(CHAT_REF).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("is stable for a chat and a key, differs by chat, and differs by phone", () => {
    expect(pushChatRef(REF_KEY, CHAT)).toBe(CHAT_REF);
    expect(pushChatRef(REF_KEY, "agent:main:webchat:other")).not.toBe(CHAT_REF);
    expect(pushChatRef(OTHER_REF_KEY, CHAT)).not.toBe(CHAT_REF);
  });

  it("a session key that names a contact reaches no field of either payload", () => {
    const contactChat = "agent:main:whatsapp:direct:+447700900123";
    const contact: PushNotification = { ...question, chatId: contactChat };
    for (const message of [
      buildApnsPushMessage(contact, wantsPreview, open),
      buildFcmPushMessage(contact, wantsPreview, open),
    ]) {
      const wire = JSON.stringify(message);
      expect(wire).not.toContain("+447700900123");
      expect(wire).not.toContain("chatId");
      expect(wire).toContain(pushChatRef(REF_KEY, contactChat));
    }
  });
});

describe("the APNs payload", () => {
  it("carries no message text by default: who it is from, fixed line, reply category, and active interruption-level", () => {
    expect(buildApnsPushMessage(reply, noPreview, closed)).toEqual({
      family: "apns",
      payload: {
        aps: {
          alert: { title: "Ready", body: "New message" },
          sound: "default",
          "interruption-level": "active",
          category: "reply",
          "thread-id": CHAT_REF,
          badge: 3,
          "content-available": 1,
        },
        instance: "https://arc.example.com",
        chatRef: CHAT_REF,
        kind: "reply",
        level: "normal",
      },
      collapseId: pushCollapseId(reply, REF_KEY),
      expiresAtSec: 1_700_086_400,
    });
  });

  it("carries the reply's first line only when the phone asked and the instance allows it", () => {
    const body = (registration: { preview: boolean; refKey: string }, facts: PushInstanceFacts) =>
      (buildApnsPushMessage(reply, registration, facts).payload.aps as { alert: { body: string } }).alert.body;
    expect(body(wantsPreview, open)).toBe("The build is green.");
    expect(body(wantsPreview, closed)).toBe("New message");
    expect(body(noPreview, open)).toBe("New message");
    expect(body(noPreview, closed)).toBe("New message");
  });

  it("names a question and an approval with their own kind, category, and fixed body", () => {
    const qPayload = buildApnsPushMessage(question, noPreview, closed).payload;
    expect(qPayload).toMatchObject({
      aps: {
        alert: { title: "Ready", body: "Needs your answer" },
        "interruption-level": "active",
        category: "question",
        "thread-id": CHAT_REF,
      },
      chatRef: CHAT_REF,
      requestId: "op_123",
      itemId: "op_123",
      kind: "question",
      level: "normal",
    });
    expect(qPayload.aps).not.toHaveProperty("badge");

    const aPayload = buildApnsPushMessage(approval, noPreview, closed).payload;
    expect(aPayload).toMatchObject({
      aps: {
        alert: { title: "Ready", body: "Needs your approval" },
        "interruption-level": "active",
        category: "approval",
        "thread-id": CHAT_REF,
      },
      chatRef: CHAT_REF,
      requestId: "op_124",
      itemId: "op_124",
      kind: "approval",
      level: "normal",
    });
  });

  it("a notice from no chat groups under requests, uses the notice category, and names no chat", () => {
    const { payload } = buildApnsPushMessage(
      { kind: "notice", level: "low", title: "Arc", requestId: "op_9", itemId: "op_9" },
      noPreview,
      closed,
    );
    expect(payload).toEqual({
      aps: {
        alert: { title: "Arc", body: "New notice" },
        sound: "default",
        "interruption-level": "passive",
        category: "notice",
        "thread-id": "requests",
        "content-available": 1,
      },
      instance: "https://arc.example.com",
      requestId: "op_9",
      itemId: "op_9",
      webPath: "/apps/arc/arc-live?entry=op_9",
      kind: "notice",
      level: "low",
    });
  });

  it("leaves the instance out when none is configured, and never sends an empty one", () => {
    const { payload } = buildApnsPushMessage(reply, noPreview, { ...closed, instanceOrigin: undefined });
    expect(payload).not.toHaveProperty("instance");
  });
});

describe("build-10 notification classes (N-01 wire contract)", () => {
  const matrix: ReadonlyArray<{
    kind: PushNotificationKind;
    level: "urgent" | "normal" | "low";
    expectedChannel: "urgent" | "requests" | "notices" | "messages";
    expectedInterruption: "time-sensitive" | "active" | "passive";
    expectedCategory: string | undefined;
  }> = [
    {
      kind: "question",
      level: "urgent",
      expectedChannel: "urgent",
      expectedInterruption: "time-sensitive",
      expectedCategory: "question",
    },
    {
      kind: "question",
      level: "normal",
      expectedChannel: "requests",
      expectedInterruption: "active",
      expectedCategory: "question",
    },
    {
      kind: "question",
      level: "low",
      expectedChannel: "requests",
      expectedInterruption: "passive",
      expectedCategory: "question",
    },
    {
      kind: "approval",
      level: "urgent",
      expectedChannel: "urgent",
      expectedInterruption: "time-sensitive",
      expectedCategory: "approval",
    },
    {
      kind: "approval",
      level: "normal",
      expectedChannel: "requests",
      expectedInterruption: "active",
      expectedCategory: "approval",
    },
    {
      kind: "approval",
      level: "low",
      expectedChannel: "requests",
      expectedInterruption: "passive",
      expectedCategory: "approval",
    },
    {
      kind: "notice",
      level: "urgent",
      expectedChannel: "urgent",
      expectedInterruption: "time-sensitive",
      expectedCategory: "notice",
    },
    {
      kind: "notice",
      level: "normal",
      expectedChannel: "notices",
      expectedInterruption: "active",
      expectedCategory: "notice",
    },
    {
      kind: "notice",
      level: "low",
      expectedChannel: "notices",
      expectedInterruption: "passive",
      expectedCategory: "notice",
    },
    {
      kind: "reply",
      level: "urgent",
      expectedChannel: "urgent",
      expectedInterruption: "time-sensitive",
      expectedCategory: "reply",
    },
    {
      kind: "reply",
      level: "normal",
      expectedChannel: "messages",
      expectedInterruption: "active",
      expectedCategory: "reply",
    },
    {
      kind: "reply",
      level: "low",
      expectedChannel: "messages",
      expectedInterruption: "passive",
      expectedCategory: "reply",
    },
    {
      kind: "test",
      level: "urgent",
      expectedChannel: "urgent",
      expectedInterruption: "time-sensitive",
      expectedCategory: undefined,
    },
    {
      kind: "test",
      level: "normal",
      expectedChannel: "messages",
      expectedInterruption: "active",
      expectedCategory: undefined,
    },
    {
      kind: "test",
      level: "low",
      expectedChannel: "messages",
      expectedInterruption: "passive",
      expectedCategory: undefined,
    },
  ];

  it.each(matrix)(
    "$kind at $level maps to channel_id=$expectedChannel, interruption-level=$expectedInterruption, category=$expectedCategory",
    ({ kind, level, expectedChannel, expectedInterruption, expectedCategory }) => {
      const notif: PushNotification = {
        kind,
        level,
        title: "Ready",
        ...(kind === "question" || kind === "approval" || kind === "notice"
          ? { requestId: "op_m1", itemId: "op_m1" }
          : {}),
        ...(kind !== "test" ? { chatId: CHAT } : {}),
      };

      expect(pushApnsInterruptionLevel(level)).toBe(expectedInterruption);
      expect(pushAndroidChannelId(notif)).toBe(expectedChannel);
      expect(pushApnsCategory(notif)).toBe(expectedCategory);

      const apns = buildApnsPushMessage(notif, noPreview, closed);
      const aps = apns.payload.aps as Record<string, unknown>;
      expect(aps["interruption-level"]).toBe(expectedInterruption);
      if (expectedCategory === undefined) {
        expect(aps).not.toHaveProperty("category");
      } else {
        expect(aps.category).toBe(expectedCategory);
      }
      expect(apns.payload.kind).toBe(kind);
      expect(apns.payload.level).toBe(level);

      const fcm = buildFcmPushMessage(notif, noPreview, closed);
      expect(fcm.message.android).toMatchObject({ notification: { channel_id: expectedChannel } });
      expect(fcm.message.data).toMatchObject({ kind, level });
    },
  );

  it("defaults interruption-level to active and keeps category omitted on push.selfTest (level absent)", () => {
    const selfTest: PushNotification = { kind: "test", title: "Arc" };
    expect(pushApnsInterruptionLevel(undefined)).toBe("active");
    const apns = buildApnsPushMessage(selfTest, noPreview, closed);
    expect(apns.payload.aps).toMatchObject({ "interruption-level": "active" });
    expect(apns.payload.aps).not.toHaveProperty("category");
    expect(apns.payload).not.toHaveProperty("level");

    const fcm = buildFcmPushMessage(selfTest, noPreview, closed);
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "messages" } });
    expect(fcm.message.data).not.toHaveProperty("level");
  });
});

describe("answering from the notification", () => {
  const choiceQuestion: PushNotification = { ...question, request: { kind: "choice", options: ["Yes", "No"] } };
  const choiceApproval: PushNotification = { ...approval, request: { kind: "choice", options: ["Approve", "Deny"] } };

  it("a choice question or approval of three or fewer gets request.op:<itemId> and carries its options", () => {
    for (const item of [choiceQuestion, choiceApproval]) {
      const { payload } = buildApnsPushMessage(item, wantsPreview, open);
      expect(payload).toMatchObject({
        aps: { category: `request.op:${item.itemId}` },
        requestId: item.requestId,
        itemId: item.itemId,
        kind: item.kind,
        requestKind: "choice",
        options: JSON.stringify(item.request?.kind === "choice" ? item.request.options : []),
      });
      expect(pushApnsCategory(item)).toBe(`request.op:${item.itemId}`);
    }
  });

  it("a question or approval that wants words, or more options than fit, uses its static kind category", () => {
    expect(pushApnsCategory({ ...question, request: { kind: "text" } })).toBe("question");
    expect(pushApnsCategory({ ...question, request: { kind: "choice", options: ["a", "b", "c", "d"] } })).toBe(
      "question",
    );
    expect(pushApnsCategory(question)).toBe("question");
    expect(pushApnsCategory(approval)).toBe("approval");
    expect(pushApnsCategory({ ...approval, request: { kind: "text" } })).toBe("approval");
    expect(pushApnsCategory({ kind: "notice", title: "Arc", requestId: "op_9" })).toBe("notice");
    expect(pushApnsCategory({ kind: "test", title: "Arc" })).toBeUndefined();
  });

  it("the options' words stay out of the payload when no preview may be shown", () => {
    for (const [registration, facts] of [
      [noPreview, open],
      [wantsPreview, closed],
      [noPreview, closed],
    ] as const) {
      const { payload } = buildApnsPushMessage(choiceQuestion, registration, facts);
      expect(payload).not.toHaveProperty("options");
      expect(payload).toMatchObject({
        aps: { category: "question" },
        requestId: "op_123",
        itemId: "op_123",
        kind: "question",
        requestKind: "choice",
      });
      const { data } = buildFcmPushMessage(choiceQuestion, registration, facts).message as {
        data: Record<string, unknown>;
      };
      expect(data).not.toHaveProperty("options");
    }
  });

  it("the FCM data carries the same, every value a string", () => {
    const { data } = buildFcmPushMessage(choiceQuestion, wantsPreview, open).message as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({ kind: "question", requestKind: "choice", options: '["Yes","No"]' });
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
  });
});

describe("the FCM message", () => {
  it("is an HTTP v1 message with a notification and string data, on the messages channel", () => {
    const collapseId = pushCollapseId(reply, REF_KEY);
    expect(buildFcmPushMessage(reply, noPreview, closed)).toEqual({
      family: "fcm",
      message: {
        token: "fcm-token",
        notification: { title: "Ready", body: "New message" },
        data: { instance: "https://arc.example.com", chatRef: CHAT_REF, kind: "reply", level: "normal" },
        android: {
          collapse_key: collapseId,
          priority: "HIGH",
          ttl: "86400s",
          notification: { channel_id: "messages", tag: collapseId },
        },
      },
    });
  });

  it("routes each kind and level onto its build-10 Android channel", () => {
    const channel = (notification: PushNotification) =>
      (buildFcmPushMessage(notification, noPreview, closed).message.android as { notification: { channel_id: string } })
        .notification.channel_id;
    expect(channel(question)).toBe("requests");
    expect(channel(approval)).toBe("requests");
    expect(channel({ kind: "notice", level: "normal", title: "Arc", requestId: "op_9" })).toBe("notices");
    expect(channel({ kind: "notice", level: "urgent", title: "Arc", requestId: "op_9" })).toBe("urgent");
    expect(channel({ kind: "reply", level: "urgent", title: "Ready", chatId: CHAT })).toBe("urgent");
    expect(channel({ kind: "test", title: "Arc" })).toBe("messages");
  });

  it("every data value is a string, as FCM requires", () => {
    const { data } = buildFcmPushMessage(question, wantsPreview, open).message as { data: Record<string, unknown> };
    expect(data).toEqual({
      instance: "https://arc.example.com",
      chatRef: CHAT_REF,
      requestId: "op_123",
      itemId: "op_123",
      webPath: "/apps/arc/arc-live?entry=op_123",
      kind: "question",
      level: "normal",
    });
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
  });

  it("carries the first line under the same two conditions as APNs", () => {
    const body = (registration: { preview: boolean; token: string; refKey: string }, facts: PushInstanceFacts) =>
      (buildFcmPushMessage(question, registration, facts).message.notification as { body: string }).body;
    expect(body(wantsPreview, open)).toBe("Shall I send the invoice to Sam?");
    expect(body(wantsPreview, closed)).toBe("Needs your answer");
    expect(body(noPreview, open)).toBe("Needs your answer");
  });
});

describe("the preview line", () => {
  it.each([
    ["plain text", "Done.", "Done."],
    ["only the first line", "First line.\nSecond line.", "First line."],
    ["leading blank lines are skipped", "\n\n  \nHello there", "Hello there"],
    ["markdown is taken off", "## **Summary** of `main`", "Summary of main"],
    ["a quote loses its mark", "> As you said", "As you said"],
    ["a code block is never the line", "```json\n{}\n```\nThat is the config.", "That is the config."],
    ["a block fenced with tildes neither", "~~~\nrm -rf build\n~~~\nCleaned.", "Cleaned."],
    ["a block left open hides what follows it", "Here it is:\n```\nconst a = 1;", "Here it is:"],
    ["runs of spaces collapse", "a   b\t\tc", "a b c"],
    ["nothing to show", "   \n\n", ""],
    ["only a fence", "```", ""],
  ])("%s", (_name, text, expected) => {
    expect(previewLine(text)).toBe(expected);
  });

  it("is cut to the preview length with a mark that says it was cut", () => {
    const line = previewLine("word ".repeat(100));
    expect(Array.from(line)).toHaveLength(PUSH_PREVIEW_MAX_CHARS);
    expect(line.endsWith("…")).toBe(true);
    expect(previewLine("x".repeat(PUSH_PREVIEW_MAX_CHARS))).toBe("x".repeat(PUSH_PREVIEW_MAX_CHARS));
  });

  it("never cuts a character in half", () => {
    const line = previewLine("🎮".repeat(200));
    expect(Array.from(line)).toHaveLength(PUSH_PREVIEW_MAX_CHARS);
    expect(line).toBe(`${"🎮".repeat(PUSH_PREVIEW_MAX_CHARS - 1)}…`);
  });

  it("a preview with nothing readable in it falls back to the fixed line", () => {
    const empty: PushNotification = { ...reply, previewSource: "```\n```" };
    expect(buildApnsPushMessage(empty, wantsPreview, open).payload.aps).toMatchObject({
      alert: { body: "New message" },
    });
  });
});

describe("the collapse id", () => {
  it("is one per chat for replies, so a later reply replaces an earlier one", () => {
    const later: PushNotification = { ...reply, previewSource: "Another reply", badge: 9 };
    expect(pushCollapseId(later, REF_KEY)).toBe(pushCollapseId(reply, REF_KEY));
    expect(pushCollapseId({ ...reply, chatId: "agent:main:webchat:other" }, REF_KEY)).not.toBe(
      pushCollapseId(reply, REF_KEY),
    );
  });

  it("is one per item, and a question never replaces its chat's reply", () => {
    expect(pushCollapseId({ ...question, requestId: "op_124", itemId: "op_124" }, REF_KEY)).not.toBe(
      pushCollapseId(question, REF_KEY),
    );
    expect(pushCollapseId(question, REF_KEY)).not.toBe(pushCollapseId(reply, REF_KEY));
  });

  it("fits the 64 bytes apns-collapse-id allows, however long the session key", () => {
    const id = pushCollapseId({ ...reply, chatId: `agent:main:${"k".repeat(500)}` }, REF_KEY);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is keyed: nobody without the phone's key can match it against a guessed session key", () => {
    expect(pushCollapseId(reply, OTHER_REF_KEY)).not.toBe(pushCollapseId(reply, REF_KEY));
  });
});

describe("urgent reason and privacy gating", () => {
  const urgentApproval: PushNotification = {
    ...approval,
    level: "urgent",
    reason: "**Production** deploy blocked on approval\nExtra details",
    request: { kind: "choice", options: ["Approve", "Hold"] },
  };

  it("routes urgent approvals to time-sensitive APNs and the urgent Android channel while gating reason", () => {
    const apns = buildApnsPushMessage(urgentApproval, noPreview, closed);
    expect(apns.payload).toMatchObject({
      aps: { "interruption-level": "time-sensitive", category: "approval" },
      requestId: "op_124",
      itemId: "op_124",
      kind: "approval",
      level: "urgent",
    });
    expect(apns.payload).not.toHaveProperty("reason");

    const fcm = buildFcmPushMessage(urgentApproval, noPreview, closed);
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "urgent" } });
    expect(fcm.message.data).toMatchObject({
      requestId: "op_124",
      itemId: "op_124",
      kind: "approval",
      level: "urgent",
    });
    expect(fcm.message.data).not.toHaveProperty("reason");
  });

  it("gates the Urgent reason line behind the same two preview toggles on APNs and FCM", () => {
    const apnsOpen = buildApnsPushMessage(urgentApproval, wantsPreview, open);
    expect(apnsOpen.payload).toMatchObject({
      aps: { "interruption-level": "time-sensitive", category: "request.op:op_124" },
      itemId: "op_124",
      kind: "approval",
      level: "urgent",
      reason: "Production deploy blocked on approval",
    });

    const fcmOpen = buildFcmPushMessage(urgentApproval, wantsPreview, open).message as {
      data: Record<string, unknown>;
    };
    expect(fcmOpen.data).toMatchObject({
      itemId: "op_124",
      kind: "approval",
      level: "urgent",
      reason: "Production deploy blocked on approval",
    });
    expect(Object.values(fcmOpen.data).every((value) => typeof value === "string")).toBe(true);

    for (const [registration, facts] of [
      [noPreview, open],
      [wantsPreview, closed],
      [noPreview, closed],
    ] as const) {
      expect(buildApnsPushMessage(urgentApproval, registration, facts).payload).not.toHaveProperty("reason");
      expect(
        (buildFcmPushMessage(urgentApproval, registration, facts).message as { data: Record<string, unknown> }).data,
      ).not.toHaveProperty("reason");
    }
  });

  it("never emits reason when the level is not urgent", () => {
    for (const level of ["normal", "low", undefined] as const) {
      const notif: PushNotification = { ...urgentApproval, level };
      expect(buildApnsPushMessage(notif, wantsPreview, open).payload).not.toHaveProperty("reason");
      expect(
        (buildFcmPushMessage(notif, wantsPreview, open).message as { data: Record<string, unknown> }).data,
      ).not.toHaveProperty("reason");
    }
  });

  it("truncates an overly long Urgent reason to PUSH_PREVIEW_MAX_CHARS", () => {
    const notif: PushNotification = { ...urgentApproval, reason: "urgent ".repeat(60) };
    const reason = buildApnsPushMessage(notif, wantsPreview, open).payload.reason as string;
    expect(Array.from(reason)).toHaveLength(PUSH_PREVIEW_MAX_CHARS);
    expect(reason.endsWith("…")).toBe(true);
  });
});

describe("entry webPath in phone push payloads", () => {
  it("emits webPath on APNs and FCM for every inbox kind regardless of preview toggles, and omits it on reply and test", () => {
    for (const kind of ["question", "approval", "notice", "info"] as const) {
      const notif: PushNotification = {
        kind,
        level: "normal",
        title: "Ready",
        requestId: `op_${kind}`,
        itemId: `op_${kind}`,
      };
      for (const [registration, facts] of [
        [noPreview, closed],
        [wantsPreview, open],
      ] as const) {
        const apns = buildApnsPushMessage(notif, registration, facts);
        expect(apns.payload.webPath).toBe(`/apps/arc/arc-live?entry=op_${kind}`);
        const fcm = buildFcmPushMessage(notif, registration, facts).message as { data: Record<string, string> };
        expect(fcm.data.webPath).toBe(`/apps/arc/arc-live?entry=op_${kind}`);
      }
    }

    for (const nonInbox of [reply, { kind: "test" as const, title: "Arc" }]) {
      const apns = buildApnsPushMessage(nonInbox, wantsPreview, open);
      expect(apns.payload).not.toHaveProperty("webPath");
      const fcm = buildFcmPushMessage(nonInbox, wantsPreview, open).message as { data: Record<string, string> };
      expect(fcm.data).not.toHaveProperty("webPath");
    }
  });
});
