import { describe, expect, it } from "vitest";
import type { FinalizedMsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  buildCanonicalSentMessageHookContext,
  deriveInboundMessageHookContext,
  toPluginInboundClaimContext,
  toPluginInboundClaimEvent,
  toInternalMessagePreprocessedContext,
  toInternalMessageReceivedContext,
  toInternalMessageSentContext,
  toInternalMessageTranscribedContext,
  toPluginMessageContext,
  toPluginMessageReceivedEvent,
  toPluginMessageSentEvent,
} from "./message-hook-mappers.js";

function makeInboundCtx(overrides: Partial<FinalizedMsgContext> = {}): FinalizedMsgContext {
  return {
    From: "telegram:user:123",
    To: "telegram:chat:456",
    Body: "body",
    BodyForAgent: "body-for-agent",
    BodyForCommands: "commands-body",
    RawBody: "raw-body",
    Transcript: "hello transcript",
    Timestamp: 1710000000,
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "telegram:chat:456",
    AccountId: "acc-1",
    MessageSid: "msg-1",
    ReplyToId: "msg-0",
    SenderId: "sender-1",
    SenderName: "User One",
    SenderUsername: "userone",
    SenderE164: "+15551234567",
    MessageThreadId: 42,
    MediaPath: "/tmp/audio.ogg",
    MediaType: "audio/ogg",
    GroupSubject: "ops",
    GroupChannel: "ops-room",
    GroupSpace: "guild-1",
    ...overrides,
  } as FinalizedMsgContext;
}

describe("message hook mappers", () => {
  it("derives canonical inbound context with body precedence and group metadata", () => {
    const canonical = deriveInboundMessageHookContext(makeInboundCtx());

    expect(canonical.content).toBe("commands-body");
    expect(canonical.channelId).toBe("telegram");
    expect(canonical.conversationId).toBe("telegram:chat:456");
    expect(canonical.messageId).toBe("msg-1");
    expect(canonical.replyToMessageId).toBe("msg-0");
    expect(canonical.isGroup).toBe(true);
    expect(canonical.groupId).toBe("telegram:chat:456");
    expect(canonical.guildId).toBe("guild-1");
  });

  it("marks group/channel ChatType as isGroup even when GroupSubject and GroupChannel are unset", () => {
    for (const [channel, chatType] of [
      ["googlechat", "channel"],
      ["twitch", "group"],
      ["zalo", "group"],
      ["telegram", "group"],
    ] as const) {
      const canonical = deriveInboundMessageHookContext(
        makeInboundCtx({
          Provider: channel,
          Surface: channel,
          OriginatingChannel: channel,
          ChatType: chatType,
          GroupSubject: undefined,
          GroupChannel: undefined,
        }),
      );
      expect(canonical.isGroup).toBe(true);
      expect(toPluginInboundClaimEvent(canonical).isGroup).toBe(true);
    }

    const direct = deriveInboundMessageHookContext(
      makeInboundCtx({
        ChatType: "direct",
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(direct.isGroup).toBe(false);
    expect(toPluginInboundClaimEvent(direct).isGroup).toBe(false);
  });

  // Email's `To`/`OriginatingTo` is the mailbox the mail was delivered to --
  // ours -- so the shared `OriginatingTo ?? To` precedence reported the same
  // address as the conversation for every correspondent. The documented payload
  // (flowdown-compiler-email-channel) is the sender.
  describe("email conversation binding", () => {
    function makeEmailCtx(overrides: Partial<FinalizedMsgContext> = {}): FinalizedMsgContext {
      return makeInboundCtx({
        From: "alice@example.com",
        To: "support@1p.dev",
        Provider: "email",
        Surface: "email",
        OriginatingChannel: "email",
        OriginatingTo: "support@1p.dev",
        SenderId: "alice@example.com",
        GroupSubject: undefined,
        GroupChannel: undefined,
        ...overrides,
      });
    }

    it("reports the correspondent, not the mailbox we received on", () => {
      const canonical = deriveInboundMessageHookContext(makeEmailCtx());

      expect(canonical.conversationId).toBe("alice@example.com");
      expect(canonical.conversationId).not.toBe("support@1p.dev");
    });

    it("keeps the raw origin target on the payload so nothing is lost", () => {
      // Routing, dedupe and delivery still read OriginatingTo; only the hook's
      // conversation binding changes.
      const canonical = deriveInboundMessageHookContext(makeEmailCtx());

      expect(canonical.originatingTo).toBe("support@1p.dev");
      expect(canonical.to).toBe("support@1p.dev");
    });

    it("scopes the conversation per correspondent rather than per mailbox", () => {
      const alice = deriveInboundMessageHookContext(makeEmailCtx());
      const bob = deriveInboundMessageHookContext(makeEmailCtx({ From: "bob@example.com" }));

      expect(alice.conversationId).not.toBe(bob.conversationId);
    });

    it("leaves every other channel on the shared precedence", () => {
      // Telegram and friends already put the conversation in OriginatingTo.
      const canonical = deriveInboundMessageHookContext(makeInboundCtx());
      expect(canonical.conversationId).toBe("telegram:chat:456");
    });

    it("uses the correspondent (not our mailbox) on inbound_claim contexts and events", () => {
      const canonical = deriveInboundMessageHookContext(
        makeEmailCtx({
          To: "assistant@example.org",
          OriginatingTo: "assistant@example.org",
          BodyForCommands: "Subject: Re: Deploy?\nFrom: Alice <alice@example.com>\nAuth: dmarc=pass\n\n1",
          PlainBody: "1",
          ReplyToId: "alert-1@mail.example.org",
        }),
      );

      expect(toPluginInboundClaimContext(canonical).conversationId).toBe("alice@example.com");
      const claimEvent = toPluginInboundClaimEvent(canonical);
      expect(claimEvent.conversationId).toBe("alice@example.com");
      expect(claimEvent.conversationId).not.toBe("assistant@example.org");
      expect(claimEvent.plainBody).toBe("1");
      expect(claimEvent.content).toContain("Subject: Re: Deploy?");
      expect(claimEvent.metadata).toMatchObject({
        to: "assistant@example.org",
        replyToMessageId: "alert-1@mail.example.org",
      });
    });
  });

  // A button press arrives as an inbound whose text is the button's value. The
  // claim hooks must be able to tell it from something a person typed: the
  // operator channel took a pressed `triage_yes` as the typed answer to an
  // unrelated open question (mai, 2026-09-30).
  it("tells the inbound-claim hooks which message's button was pressed, and only for a press", () => {
    const press = toPluginInboundClaimEvent(
      deriveInboundMessageHookContext(makeInboundCtx({ BodyForCommands: "triage_yes", PressedMessageId: "501" })),
    );
    expect(press.content).toBe("triage_yes");
    expect(press.metadata).toMatchObject({ pressedMessageId: "501" });

    const typed = toPluginInboundClaimEvent(deriveInboundMessageHookContext(makeInboundCtx()));
    expect(typed.metadata).not.toHaveProperty("pressedMessageId");
  });

  it("tells the inbound-claim hooks when the channel could not verify the sender, and only then", () => {
    const canonical = deriveInboundMessageHookContext(makeInboundCtx());
    expect(toPluginInboundClaimEvent(canonical, { senderIdentityUnverified: true }).senderIdentityUnverified).toBe(
      true,
    );
    expect(toPluginInboundClaimEvent(canonical, { senderIdentityUnverified: false })).not.toHaveProperty(
      "senderIdentityUnverified",
    );
    expect(toPluginInboundClaimEvent(canonical)).not.toHaveProperty("senderIdentityUnverified");
  });

  it("carries an unverified sender onto every inbound hook event, and only then", () => {
    const unverified = deriveInboundMessageHookContext(makeInboundCtx({ SenderIdentityUnverified: true }));
    expect(toPluginInboundClaimEvent(unverified).senderIdentityUnverified).toBe(true);
    expect(toPluginMessageReceivedEvent(unverified).metadata).toMatchObject({ senderIdentityUnverified: true });
    const verified = deriveInboundMessageHookContext(makeInboundCtx());
    expect(toPluginMessageReceivedEvent(verified).metadata).not.toHaveProperty("senderIdentityUnverified");
  });

  it("supports explicit content/messageId overrides", () => {
    const canonical = deriveInboundMessageHookContext(makeInboundCtx(), {
      content: "override-content",
      messageId: "override-msg",
    });

    expect(canonical.content).toBe("override-content");
    expect(canonical.messageId).toBe("override-msg");
  });

  it("maps canonical inbound context to plugin/internal received payloads", () => {
    const canonical = deriveInboundMessageHookContext(makeInboundCtx());

    expect(toPluginMessageContext(canonical)).toEqual({
      channelId: "telegram",
      accountId: "acc-1",
      conversationId: "telegram:chat:456",
    });
    expect(toPluginMessageReceivedEvent(canonical)).toEqual({
      from: "telegram:user:123",
      content: "commands-body",
      timestamp: 1710000000,
      metadata: expect.objectContaining({
        messageId: "msg-1",
        replyToMessageId: "msg-0",
        senderName: "User One",
        threadId: 42,
      }),
    });
    expect(toInternalMessageReceivedContext(canonical)).toEqual({
      from: "telegram:user:123",
      content: "commands-body",
      timestamp: 1710000000,
      channelId: "telegram",
      accountId: "acc-1",
      conversationId: "telegram:chat:456",
      messageId: "msg-1",
      metadata: expect.objectContaining({
        senderUsername: "userone",
        senderE164: "+15551234567",
        replyToMessageId: "msg-0",
      }),
    });
  });

  it("normalizes Discord channel targets for inbound claim contexts", () => {
    const canonical = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "discord",
        Surface: "discord",
        OriginatingChannel: "discord",
        To: "channel:123456789012345678",
        OriginatingTo: "channel:123456789012345678",
        GroupChannel: "general",
        GroupSubject: "guild",
      }),
    );

    expect(toPluginInboundClaimContext(canonical)).toEqual({
      channelId: "discord",
      accountId: "acc-1",
      conversationId: "channel:123456789012345678",
      parentConversationId: undefined,
      senderId: "sender-1",
      messageId: "msg-1",
    });
  });

  it("normalizes Discord DM targets for inbound claim contexts", () => {
    const canonical = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "discord",
        Surface: "discord",
        OriginatingChannel: "discord",
        From: "discord:1177378744822943744",
        To: "channel:1480574946919846079",
        OriginatingTo: "channel:1480574946919846079",
        GroupChannel: undefined,
        GroupSubject: undefined,
      }),
    );

    expect(toPluginInboundClaimContext(canonical)).toEqual({
      channelId: "discord",
      accountId: "acc-1",
      conversationId: "user:1177378744822943744",
      parentConversationId: undefined,
      senderId: "sender-1",
      messageId: "msg-1",
    });
  });

  it("derives WhatsApp inbound_claim conversationId from OriginatingTo rather than To", () => {
    const separatePhoneDm = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "whatsapp",
        Surface: "whatsapp",
        OriginatingChannel: "whatsapp",
        From: "+15550000001",
        To: "+15550001111",
        OriginatingTo: "+15550000001",
        SenderId: "+15550000001",
        ChatType: "direct",
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimContext(separatePhoneDm).conversationId).toBe("+15550000001");
    expect(toPluginInboundClaimEvent(separatePhoneDm).conversationId).toBe("+15550000001");

    const otherPeerDm = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "whatsapp",
        Surface: "whatsapp",
        OriginatingChannel: "whatsapp",
        From: "+447700900111",
        To: "+15550000001",
        OriginatingTo: "+447700900111",
        SenderId: "+447700900111",
        ChatType: "direct",
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimEvent(otherPeerDm).conversationId).toBe("+447700900111");

    const groupMsg = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "whatsapp",
        Surface: "whatsapp",
        OriginatingChannel: "whatsapp",
        From: "120363000000000001@g.us",
        To: "+15550000001",
        OriginatingTo: "120363000000000001@g.us",
        SenderId: "+447700900111",
        ChatType: "group",
        GroupSubject: "Ops",
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimEvent(groupMsg).conversationId).toBe("120363000000000001@g.us");

    const tlonDm = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "tlon",
        Surface: "tlon",
        OriginatingChannel: "tlon",
        From: "tlon:~zod",
        To: "tlon:~bot",
        OriginatingTo: "tlon:~zod",
        SenderId: "~zod",
        ChatType: "direct",
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimEvent(tlonDm).conversationId).toBe("~zod");

    const nostrDm = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "nostr",
        Surface: "nostr",
        OriginatingChannel: "nostr",
        From: "nostr:peer-pubkey",
        To: "nostr:bot-pubkey",
        OriginatingTo: "nostr:peer-pubkey",
        SenderId: "peer-pubkey",
        ChatType: "direct",
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimEvent(nostrDm).conversationId).toBe("peer-pubkey");

    const telegramSlash = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
        From: "telegram:5551212",
        To: "slash:5551212",
        OriginatingTo: "telegram:5551212",
        SenderId: "5551212",
        ChatType: "direct",
        MessageThreadId: undefined,
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimEvent(telegramSlash).conversationId).toBe("slash:5551212");

    const slackSlash = deriveInboundMessageHookContext(
      makeInboundCtx({
        Provider: "slack",
        Surface: "slack",
        OriginatingChannel: "slack",
        From: "slack:U0OPER",
        To: "slash:U0OPER",
        OriginatingTo: "user:U0OPER",
        SenderId: "U0OPER",
        ChatType: "direct",
        GroupSubject: undefined,
        GroupChannel: undefined,
      }),
    );
    expect(toPluginInboundClaimEvent(slackSlash).conversationId).toBe("slash:U0OPER");
  });

  it("maps transcribed and preprocessed internal payloads", () => {
    const cfg = {} as PlayerOneConfig;
    const canonical = deriveInboundMessageHookContext(makeInboundCtx({ Transcript: undefined }));

    const transcribed = toInternalMessageTranscribedContext(canonical, cfg);
    expect(transcribed.transcript).toBe("");
    expect(transcribed.cfg).toBe(cfg);

    const preprocessed = toInternalMessagePreprocessedContext(canonical, cfg);
    expect(preprocessed.transcript).toBeUndefined();
    expect(preprocessed.isGroup).toBe(true);
    expect(preprocessed.groupId).toBe("telegram:chat:456");
    expect(preprocessed.cfg).toBe(cfg);
  });

  it("maps sent context consistently for plugin/internal hooks", () => {
    const canonical = buildCanonicalSentMessageHookContext({
      to: "telegram:chat:456",
      content: "reply",
      success: false,
      error: "network error",
      channelId: "telegram",
      accountId: "acc-1",
      messageId: "out-1",
      isGroup: true,
      groupId: "telegram:chat:456",
    });

    expect(toPluginMessageContext(canonical)).toEqual({
      channelId: "telegram",
      accountId: "acc-1",
      conversationId: "telegram:chat:456",
    });
    expect(toPluginMessageSentEvent(canonical)).toEqual({
      to: "telegram:chat:456",
      content: "reply",
      success: false,
      error: "network error",
    });
    expect(toInternalMessageSentContext(canonical)).toEqual({
      to: "telegram:chat:456",
      content: "reply",
      success: false,
      error: "network error",
      channelId: "telegram",
      accountId: "acc-1",
      conversationId: "telegram:chat:456",
      messageId: "out-1",
      isGroup: true,
      groupId: "telegram:chat:456",
    });
  });
});
