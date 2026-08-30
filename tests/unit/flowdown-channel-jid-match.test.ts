import { describe, expect, it } from "vitest";
import {
  channelEventMatches,
  normaliseMessageReceivedEvent,
} from "../../easyclaw/src/flowdown/ingress/trigger-matching.js";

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

function matches(
  inb: { event: unknown; context: unknown },
  filter: Record<string, unknown>,
): boolean {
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
    expect(
      matches(whatsappInbound(), {
        source: "channel",
        channel: "whatsapp",
        chatId: "+442079460123",
      }),
    ).toBe(true);
  });

  it("matches a group-JID conversation against a bare group-id chatId filter", () => {
    const groupJid = "12036300000-1600000000@g.us";
    const inb = whatsappInbound({ jid: groupJid });
    expect(
      matches(inb, { source: "channel", channel: "whatsapp", chatId: "12036300000-1600000000" }),
    ).toBe(true);
  });

  it("still matches when the filter already holds the exact JID", () => {
    expect(matches(whatsappInbound(), { ...baseWa, from: [WA_JID] })).toBe(true);
  });

  it("does NOT match a different WhatsApp number", () => {
    expect(matches(whatsappInbound(), { ...baseWa, from: ["+40000000000"] })).toBe(false);
  });

  it("regression guard: Telegram exact `from` still matches", () => {
    expect(
      matches(inbound("telegram", "555000123"), {
        source: "channel",
        channel: "telegram",
        from: ["555000123"],
      }),
    ).toBe(true);
  });

  it("does NOT collapse distinct e-mail addresses (no @-suffix over-strip)", () => {
    // Two distinct mailboxes at the same domain must stay distinct — the JID
    // suffix strip is scoped to WhatsApp address domains, never generic e-mail.
    expect(
      matches(inbound("email", "bob@example.com"), {
        source: "channel",
        channel: "email",
        from: ["alice@example.com"],
      }),
    ).toBe(false);
  });

  it('wildcard `from: ["*"]` admits any sender (adapter policy still gates upstream)', () => {
    expect(
      matches(inbound("email", "anyone@anywhere.example"), {
        source: "channel",
        channel: "email",
        from: ["*"],
      }),
    ).toBe(true); // pii-ok: reserved synthetic test domain.
    expect(matches(whatsappInbound(), { ...baseWa, from: ["*"] })).toBe(true);
  });
});

// Email's inbound `To` is the mailbox the mail was delivered to -- OURS -- so
// the hook payload used to report our own address as the conversation for every
// correspondent. `chatId` now carries the sender, matching what
// flowdown-compiler-email-channel documents. A filter written against the old
// payload holds our address, so the matcher accepts that too.
describe("email conversation binding and chatId compatibility", () => {
  const baseEmail = { source: "channel", channel: "email", messageType: "text" };
  const OURS = "support@host.example.com";
  const SENDER = "alice@example.com";

  /** The shape the email bridge produces once conversationId is the sender. */
  function emailInbound(sender = SENDER, ours = OURS) {
    return {
      event: {
        from: sender,
        content: "can you send me a quote?",
        timestamp: 1780000000000,
        metadata: {
          originatingChannel: "email",
          provider: "email",
          surface: "email",
          senderId: sender,
          conversationId: sender,
          to: ours,
          originatingTo: ours,
          accountId: "sales",
          messageId: "<msg-1@example.com>",
        },
      },
      context: { channelId: "email", accountId: "sales", conversationId: sender },
    };
  }

  it("matches a chatId filter written as the sender, per the documented payload", () => {
    expect(matches(emailInbound(), { ...baseEmail, chatId: SENDER })).toBe(true);
  });

  it("still matches a legacy chatId filter holding our own mailbox", () => {
    // The compatibility path: flows authored against the old payload keep firing.
    expect(matches(emailInbound(), { ...baseEmail, chatId: OURS })).toBe(true);
  });

  it("does not match an unrelated address", () => {
    expect(matches(emailInbound(), { ...baseEmail, chatId: "bob@example.com" })).toBe(false);
  });

  it("stays scoped to the sender: a different correspondent does not match", () => {
    expect(matches(emailInbound("bob@example.com"), { ...baseEmail, chatId: SENDER })).toBe(false);
  });

  it("does not widen chatId on other channels, where `to` is a real conversation", () => {
    // Telegram carries a `to` too; accepting it would make a filter for one chat
    // match another. Only email opts into the account-address candidate.
    const telegram = {
      event: {
        from: "555000123",
        content: "ok",
        timestamp: 1,
        metadata: {
          provider: "telegram",
          senderId: "555000123",
          conversationId: "telegram:111",
          to: "telegram:222",
        },
      },
      context: { channelId: "telegram", accountId: "tg-main", conversationId: "telegram:111" },
    };
    expect(matches(telegram, { source: "channel", channel: "telegram", chatId: "111" })).toBe(true);
    expect(matches(telegram, { source: "channel", channel: "telegram", chatId: "222" })).toBe(
      false,
    );
  });
});
