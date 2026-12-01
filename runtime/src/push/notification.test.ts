import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildApnsPushMessage,
  buildFcmPushMessage,
  previewLine,
  PUSH_PREVIEW_MAX_CHARS,
  pushApnsCategory,
  pushChatRef,
  pushCollapseId,
  type PushInstanceFacts,
  type PushNotification,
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
  title: "Ready",
  chatId: CHAT,
  previewSource: "The **build** is green.\n\nI also tidied the changelog.",
  badge: 3,
};

const request: PushNotification = {
  kind: "request",
  title: "Ready",
  chatId: CHAT,
  requestId: "op_123",
  previewSource: "Shall I send the invoice to Sam?",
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
    const contact: PushNotification = { ...request, chatId: contactChat };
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
  it("carries no message text by default: who it is from and a fixed line", () => {
    expect(buildApnsPushMessage(reply, noPreview, closed)).toEqual({
      family: "apns",
      payload: {
        aps: {
          alert: { title: "Ready", body: "New message" },
          sound: "default",
          category: "messages",
          "thread-id": CHAT_REF,
          badge: 3,
          "content-available": 1,
        },
        instance: "https://arc.example.com",
        chatRef: CHAT_REF,
        kind: "reply",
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

  it("names the request a tap opens, and says it needs an answer", () => {
    const { payload } = buildApnsPushMessage(request, noPreview, closed);
    expect(payload).toMatchObject({
      aps: { alert: { title: "Ready", body: "Needs your answer" }, "thread-id": CHAT_REF },
      chatRef: CHAT_REF,
      requestId: "op_123",
      kind: "request",
    });
    expect(payload.aps).not.toHaveProperty("badge");
  });

  it("a request from no chat groups with the other requests and names no chat", () => {
    const { payload } = buildApnsPushMessage({ kind: "notice", title: "Arc", requestId: "op_9" }, noPreview, closed);
    expect(payload).toEqual({
      aps: {
        alert: { title: "Arc", body: "New notice" },
        sound: "default",
        "thread-id": "requests",
        "content-available": 1,
      },
      instance: "https://arc.example.com",
      requestId: "op_9",
      kind: "notice",
    });
  });

  it("leaves the instance out when none is configured, and never sends an empty one", () => {
    const { payload } = buildApnsPushMessage(reply, noPreview, { ...closed, instanceOrigin: undefined });
    expect(payload).not.toHaveProperty("instance");
  });
});

describe("answering from the notification", () => {
  const question: PushNotification = { ...request, request: { kind: "choice", options: ["Yes", "No"] } };

  it("a choice of three or fewer gets its own category and carries its options", () => {
    const { payload } = buildApnsPushMessage(question, wantsPreview, open);
    expect(payload).toMatchObject({
      aps: { category: "request.op:op_123" },
      requestId: "op_123",
      requestKind: "choice",
      options: JSON.stringify(["Yes", "No"]),
    });
    expect(pushApnsCategory(question)).toBe("request.op:op_123");
  });

  it("a question that wants words, or more options than fit, opens the app", () => {
    expect(pushApnsCategory({ ...request, request: { kind: "text" } })).toBe("requests");
    expect(pushApnsCategory({ ...request, request: { kind: "choice", options: ["a", "b", "c", "d"] } })).toBe(
      "requests",
    );
    expect(pushApnsCategory(request)).toBe("requests");
    expect(pushApnsCategory({ kind: "notice", title: "Arc", requestId: "op_9" })).toBeUndefined();
  });

  it("the options' words stay out of the payload when no preview may be shown", () => {
    for (const [registration, facts] of [
      [noPreview, open],
      [wantsPreview, closed],
      [noPreview, closed],
    ] as const) {
      const { payload } = buildApnsPushMessage(question, registration, facts);
      expect(payload).not.toHaveProperty("options");
      expect(payload).toMatchObject({ aps: { category: "requests" }, requestId: "op_123", requestKind: "choice" });
      const { data } = buildFcmPushMessage(question, registration, facts).message as { data: Record<string, unknown> };
      expect(data).not.toHaveProperty("options");
    }
  });

  it("the FCM data carries the same, every value a string", () => {
    const { data } = buildFcmPushMessage(question, wantsPreview, open).message as { data: Record<string, unknown> };
    expect(data).toMatchObject({ requestKind: "choice", options: '["Yes","No"]' });
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
  });
});

describe("the FCM message", () => {
  it("is an HTTP v1 message with a notification and string data, on the replies channel", () => {
    const collapseId = pushCollapseId(reply, REF_KEY);
    expect(buildFcmPushMessage(reply, noPreview, closed)).toEqual({
      family: "fcm",
      message: {
        token: "fcm-token",
        notification: { title: "Ready", body: "New message" },
        data: { instance: "https://arc.example.com", chatRef: CHAT_REF, kind: "reply" },
        android: {
          collapse_key: collapseId,
          priority: "HIGH",
          ttl: "86400s",
          notification: { channel_id: "messages", tag: collapseId },
        },
      },
    });
  });

  it("puts a request and a notice on the requests channel", () => {
    const channel = (notification: PushNotification) =>
      (buildFcmPushMessage(notification, noPreview, closed).message.android as { notification: { channel_id: string } })
        .notification.channel_id;
    expect(channel(request)).toBe("requests");
    expect(channel({ kind: "notice", title: "Arc", requestId: "op_9" })).toBe("requests");
    expect(channel({ kind: "test", title: "Arc" })).toBe("messages");
  });

  it("every data value is a string, as FCM requires", () => {
    const { data } = buildFcmPushMessage(request, wantsPreview, open).message as { data: Record<string, unknown> };
    expect(data).toEqual({
      instance: "https://arc.example.com",
      chatRef: CHAT_REF,
      requestId: "op_123",
      kind: "request",
    });
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
  });

  it("carries the first line under the same two conditions as APNs", () => {
    const body = (registration: { preview: boolean; token: string; refKey: string }, facts: PushInstanceFacts) =>
      (buildFcmPushMessage(request, registration, facts).message.notification as { body: string }).body;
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

  it("is one per request, and a request never replaces its chat's reply", () => {
    expect(pushCollapseId({ ...request, requestId: "op_124" }, REF_KEY)).not.toBe(pushCollapseId(request, REF_KEY));
    expect(pushCollapseId(request, REF_KEY)).not.toBe(pushCollapseId(reply, REF_KEY));
  });

  it("fits the 64 bytes apns-collapse-id allows, however long the session key", () => {
    const id = pushCollapseId({ ...reply, chatId: `agent:main:${"k".repeat(500)}` }, REF_KEY);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is keyed: nobody without the phone's key can match it against a guessed session key", () => {
    expect(pushCollapseId(reply, OTHER_REF_KEY)).not.toBe(pushCollapseId(reply, REF_KEY));
  });
});

describe("additive notification channel fields (N-04)", () => {
  const urgentRequest: PushNotification = {
    ...request,
    itemId: "op_123",
    level: "urgent",
    reason: "**Production** deploy blocked on approval\nExtra details",
    request: { kind: "choice", options: ["Approve", "Hold"] },
  };

  it("adds itemId and level alongside today's APNs categories and FCM channel ids", () => {
    const apns = buildApnsPushMessage(urgentRequest, noPreview, closed);
    expect(apns.payload).toMatchObject({
      aps: { category: "requests" },
      requestId: "op_123",
      itemId: "op_123",
      kind: "request",
      level: "urgent",
    });
    expect(apns.payload).not.toHaveProperty("reason");

    const fcm = buildFcmPushMessage(urgentRequest, noPreview, closed);
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "requests" } });
    expect(fcm.message.data).toMatchObject({
      requestId: "op_123",
      itemId: "op_123",
      kind: "request",
      level: "urgent",
    });
    expect(fcm.message.data).not.toHaveProperty("reason");
  });

  it("gates the Urgent reason line behind the same two preview toggles on APNs and FCM", () => {
    const apnsOpen = buildApnsPushMessage(urgentRequest, wantsPreview, open);
    expect(apnsOpen.payload).toMatchObject({
      aps: { category: "request.op:op_123" },
      itemId: "op_123",
      level: "urgent",
      reason: "Production deploy blocked on approval",
    });

    const fcmOpen = buildFcmPushMessage(urgentRequest, wantsPreview, open).message as {
      data: Record<string, unknown>;
    };
    expect(fcmOpen.data).toMatchObject({
      itemId: "op_123",
      level: "urgent",
      reason: "Production deploy blocked on approval",
    });
    expect(Object.values(fcmOpen.data).every((value) => typeof value === "string")).toBe(true);

    for (const [registration, facts] of [
      [noPreview, open],
      [wantsPreview, closed],
      [noPreview, closed],
    ] as const) {
      expect(buildApnsPushMessage(urgentRequest, registration, facts).payload).not.toHaveProperty("reason");
      expect(
        (buildFcmPushMessage(urgentRequest, registration, facts).message as { data: Record<string, unknown> }).data,
      ).not.toHaveProperty("reason");
    }
  });

  it("never emits reason when the level is not urgent", () => {
    for (const level of ["normal", "low", undefined] as const) {
      const notif: PushNotification = { ...urgentRequest, level };
      expect(buildApnsPushMessage(notif, wantsPreview, open).payload).not.toHaveProperty("reason");
      expect(
        (buildFcmPushMessage(notif, wantsPreview, open).message as { data: Record<string, unknown> }).data,
      ).not.toHaveProperty("reason");
    }
  });

  it("truncates an overly long Urgent reason to PUSH_PREVIEW_MAX_CHARS", () => {
    const notif: PushNotification = { ...urgentRequest, reason: "urgent ".repeat(60) };
    const reason = buildApnsPushMessage(notif, wantsPreview, open).payload.reason as string;
    expect(Array.from(reason)).toHaveLength(PUSH_PREVIEW_MAX_CHARS);
    expect(reason.endsWith("…")).toBe(true);
  });
});
