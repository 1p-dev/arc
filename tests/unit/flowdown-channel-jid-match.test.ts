import { describe, expect, it } from "vitest";
import {
  channelEventMatches,
  normaliseMessageReceivedEvent,
} from "../../plugin/src/flowTriggerRuntime";

// Regression for #140: an inbound WhatsApp message never fired a Flowdown
// `channel.message` trigger even though the same trigger fired for Telegram.
//
// WhatsApp delivers identifiers as JIDs — `<e164>@s.whatsapp.net` for a DM,
// `<group>@g.us` for a group — and crucially WITHOUT the leading "+". Operators
// author the trigger allowlist with the bare phone number, usually `+<e164>`.
// The matcher compared the two by exact string equality, so the operator's
// `+442079460123` never matched the wire's `442079460123@s.whatsapp.net` and the
// trigger silently went dead. These tests drive the real inbound shape (the one
// the WhatsApp bridge builds via deriveInboundMessageHookContext ->
// toPluginMessageReceivedEvent/Context) through the real normaliser and matcher.

const WA_JID = "442079460123@s.whatsapp.net";

/** Build the { event, context } pair the WhatsApp bridge hands to the hook. */
function whatsappInbound(overrides: { jid?: string; text?: string } = {}) {
  const jid = overrides.jid ?? WA_JID;
  return {
    event: {
      from: jid,
      content: overrides.text ?? "yes go ahead",
      timestamp: 1780000000000,
      metadata: {
        originatingChannel: "whatsapp",
        provider: "whatsapp",
        surface: "whatsapp",
        senderId: jid,
        conversationId: jid,
        accountId: "wa-main",
        messageId: "wamid.HBgLTEST",
      },
    },
    context: { channelId: "whatsapp", accountId: "wa-main", conversationId: jid },
  };
}

function inbound(channel: string, sender: string, text = "ok") {
  return {
    event: {
      from: sender,
      content: text,
      timestamp: 1,
      metadata: { provider: channel, senderId: sender, conversationId: sender },
    },
    context: { channelId: channel, accountId: `${channel}-main`, conversationId: sender },
  };
}

/** A minimal active event subscription carrying just the filter under test. */
function eventSub(filter: Record<string, unknown>) {
  return {
    id: "sub-test",
    subscriptionId: "sub-test",
    flowName: "test-flow",
    flowPath: "/tmp/test-flow/FLOW.md",
    workspaceId: "ws-test",
    type: "event",
    state: "active" as const,
    declaration: { type: "event", filter },
    registeredAt: 0,
    fireCount: 0,
    nextFireAt: null,
  };
}

function matches(inb: { event: unknown; context: unknown }, filter: Record<string, unknown>): boolean {
  const message = normaliseMessageReceivedEvent(inb.event, inb.context);
  expect(message).not.toBeNull();
  return channelEventMatches(eventSub(filter), message as Record<string, unknown>);
}

describe("#140 WhatsApp JID <-> E.164 trigger matching", () => {
  const baseWa = { source: "channel", channel: "whatsapp", messageType: "text" };

  it("matches a bare-E.164 `from` allowlist against a WhatsApp JID (the bug)", () => {
    expect(matches(whatsappInbound(), { ...baseWa, from: ["+442079460123"] })).toBe(true);
  });

  it("matches a `from` allowlist written without the leading +", () => {
    expect(matches(whatsappInbound(), { ...baseWa, from: ["442079460123"] })).toBe(true);
  });

  it("matches a bare-E.164 `chatId` filter against a WhatsApp JID", () => {
    expect(matches(whatsappInbound(), { source: "channel", channel: "whatsapp", chatId: "+442079460123" })).toBe(true);
  });

  it("matches a group-JID conversation against a bare group-id chatId filter", () => {
    const groupJid = "12036300000-1600000000@g.us";
    const inb = whatsappInbound({ jid: groupJid });
    expect(matches(inb, { source: "channel", channel: "whatsapp", chatId: "12036300000-1600000000" })).toBe(true);
  });

  it("still matches when the filter already holds the exact JID", () => {
    expect(matches(whatsappInbound(), { ...baseWa, from: [WA_JID] })).toBe(true);
  });

  it("does NOT match a different WhatsApp number", () => {
    expect(matches(whatsappInbound(), { ...baseWa, from: ["+40000000000"] })).toBe(false);
  });

  it("regression guard: Telegram exact `from` still matches", () => {
    expect(matches(inbound("telegram", "555000123"), { source: "channel", channel: "telegram", from: ["555000123"] })).toBe(true);
  });

  it("does NOT collapse distinct e-mail addresses (no @-suffix over-strip)", () => {
    // Two distinct mailboxes at the same domain must stay distinct — the JID
    // suffix strip is scoped to WhatsApp address domains, never generic e-mail.
    expect(matches(inbound("email", "bob@example.com"), { source: "channel", channel: "email", from: ["alice@example.com"] })).toBe(false);
  });

  it("wildcard `from: [\"*\"]` admits any sender (adapter policy still gates upstream)", () => {
    expect(matches(inbound("email", "anyone@anywhere.example"), { source: "channel", channel: "email", from: ["*"] })).toBe(true); // pii-ok: reserved synthetic test domain.
    expect(matches(whatsappInbound(), { ...baseWa, from: ["*"] })).toBe(true);
  });
});
