import { describe, expect, it } from "vitest";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { buildApnsPushMessage, buildFcmPushMessage, pushCollapseId } from "../push/notification.js";
import { buildPhoneOperatorPushRequest } from "./server-push.js";

const CHAT = "agent:ready:webchat:6f0c2d5e";
/** A phone registration's collapse-id and chatRef key, made up for the test. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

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
      kind: "approval",
      level: "normal",
      title: "Ready",
      chatId: "agent:ready:webchat:abc",
      previewSource: "Run production migration?",
      request: { kind: "text" },
    });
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
