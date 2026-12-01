import { describe, expect, it } from "vitest";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { buildApnsPushMessage, buildFcmPushMessage, pushCollapseId } from "../push/notification.js";
import { buildPhoneOperatorPushRequest } from "./server-push.js";

const CHAT = "agent:ready:webchat:6f0c2d5e";
/** A phone registration's collapse-id and chatRef key, made up for the test. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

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

  it("maps routed reply alerts (N-10) to wire kind 'reply' on the messages channel with chat collapse id and no inbox itemId", () => {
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

    const apns = buildApnsPushMessage(
      mapped,
      { preview: false, refKey: REF_KEY },
      { allowPreviews: false, nowMs: 1 },
    );
    expect(apns.payload).toMatchObject({
      aps: { alert: { title: "Ready", body: "New message" }, category: "messages" },
      kind: "reply",
      level: "normal",
    });
    expect(apns.payload).not.toHaveProperty("requestId");
    expect(apns.payload).not.toHaveProperty("itemId");

    const fcm = buildFcmPushMessage(
      mapped,
      { preview: false, token: "fcm-tok", refKey: REF_KEY },
      { allowPreviews: false, nowMs: 1 },
    );
    expect(fcm.message.android).toMatchObject({ notification: { channel_id: "messages" } });
    expect(pushCollapseId(mapped, REF_KEY)).toBe(pushCollapseId({ kind: "reply", title: "Ready", chatId: CHAT }, REF_KEY));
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
