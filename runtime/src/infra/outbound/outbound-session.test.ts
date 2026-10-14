import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { setDefaultChannelPluginRegistryForTests } from "../../commands/channel-test-helpers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getSessionEntry, resolveStorePath, saveSessionStore } from "../../config/sessions.js";
import { resolveAgentRoute } from "../../routing/resolve-route.js";
import { buildAgentPeerSessionKey } from "../../routing/session-key.js";
import { ensureOutboundSessionEntry, resolveOutboundSessionRoute } from "./outbound-session.js";

function canonicalDirectKey(channel: string, peerId: string, accountId?: string): string {
  return buildAgentPeerSessionKey({
    agentId: "main",
    channel,
    accountId,
    peerKind: "direct",
    peerId,
  });
}

describe("resolveOutboundSessionRoute", () => {
  beforeEach(() => {
    setDefaultChannelPluginRegistryForTests();
  });

  const baseConfig = {} as PlayerOneConfig;

  it("resolves provider-specific session routes", async () => {
    const perChannelPeerCfg = { session: { dmScope: "per-channel-peer" } } as PlayerOneConfig;
    const identityLinksCfg = {
      session: {
        dmScope: "per-peer",
        identityLinks: {
          alice: ["discord:123"],
        },
      },
    } as PlayerOneConfig;
    const slackMpimCfg = {
      channels: {
        slack: {
          dm: {
            groupChannels: ["G123"],
          },
        },
      },
    } as PlayerOneConfig;
    const cases: Array<{
      name: string;
      cfg: PlayerOneConfig;
      channel: string;
      target: string;
      replyToId?: string;
      threadId?: string;
      expected: {
        sessionKey: string;
        from?: string;
        to?: string;
        threadId?: string | number;
        chatType?: "channel" | "direct" | "group";
      };
    }> = [
      {
        name: "WhatsApp group jid",
        cfg: baseConfig,
        channel: "whatsapp",
        target: "120363040000000000@g.us",
        expected: {
          sessionKey: "agent:main:whatsapp:group:120363040000000000@g.us",
          from: "120363040000000000@g.us",
          to: "120363040000000000@g.us",
          chatType: "group",
        },
      },
      {
        name: "Matrix room target",
        cfg: baseConfig,
        channel: "matrix",
        target: "room:!ops:matrix.example",
        expected: {
          sessionKey: "agent:main:matrix:channel:!ops:matrix.example",
          from: "matrix:channel:!ops:matrix.example",
          to: "room:!ops:matrix.example",
          chatType: "channel",
        },
      },
      {
        name: "MSTeams conversation target",
        cfg: baseConfig,
        channel: "msteams",
        target: "conversation:19:meeting_abc@thread.tacv2",
        expected: {
          sessionKey: "agent:main:msteams:channel:19:meeting_abc@thread.tacv2",
          from: "msteams:channel:19:meeting_abc@thread.tacv2",
          to: "conversation:19:meeting_abc@thread.tacv2",
          chatType: "channel",
        },
      },
      {
        name: "Slack thread",
        cfg: baseConfig,
        channel: "slack",
        target: "channel:C123",
        replyToId: "456",
        expected: {
          sessionKey: "agent:main:slack:channel:c123:thread:456",
          from: "slack:channel:C123",
          to: "channel:C123",
          threadId: "456",
        },
      },
      {
        name: "Telegram topic group",
        cfg: baseConfig,
        channel: "telegram",
        target: "-100123456:topic:42",
        expected: {
          sessionKey: "agent:main:telegram:group:-100123456:topic:42",
          from: "telegram:group:-100123456:topic:42",
          to: "telegram:-100123456",
          threadId: 42,
        },
      },
      {
        name: "Telegram DM with topic",
        cfg: perChannelPeerCfg,
        channel: "telegram",
        target: "123456789:topic:99",
        expected: {
          sessionKey: `${canonicalDirectKey("telegram", "123456789")}:thread:99`,
          from: "telegram:123456789:topic:99",
          to: "telegram:123456789",
          threadId: 99,
          chatType: "direct",
        },
      },
      {
        name: "Telegram unresolved username DM",
        cfg: perChannelPeerCfg,
        channel: "telegram",
        target: "@alice",
        expected: {
          sessionKey: canonicalDirectKey("telegram", "@alice"),
          chatType: "direct",
        },
      },
      {
        name: "Telegram DM scoped threadId fallback",
        cfg: perChannelPeerCfg,
        channel: "telegram",
        target: "12345",
        threadId: "12345:99",
        expected: {
          sessionKey: `${canonicalDirectKey("telegram", "12345")}:thread:99`,
          from: "telegram:12345:topic:99",
          to: "telegram:12345",
          threadId: 99,
          chatType: "direct",
        },
      },
      {
        name: "identity-links per-peer",
        cfg: identityLinksCfg,
        channel: "discord",
        target: "user:123",
        expected: {
          sessionKey: canonicalDirectKey("discord", "123"),
        },
      },
      {
        name: "delivery-linked peer aligns outbound to the linked chat",
        cfg: {
          bindings: [
            {
              type: "delivery",
              sessionKey: "agent:main:main",
              destination: { channel: "telegram", to: "555000123" },
            },
          ],
        } as PlayerOneConfig,
        channel: "telegram",
        target: "555000123",
        expected: {
          sessionKey: "agent:main:main",
          chatType: "direct",
        },
      },
      {
        name: "Slack user DM target",
        cfg: perChannelPeerCfg,
        channel: "slack",
        target: "user:U12345ABC",
        expected: {
          sessionKey: canonicalDirectKey("slack", "U12345ABC"),
          from: "slack:U12345ABC",
          to: "user:U12345ABC",
          chatType: "direct",
        },
      },
      {
        name: "Slack channel target without thread",
        cfg: baseConfig,
        channel: "slack",
        target: "channel:C999XYZ",
        expected: {
          sessionKey: "agent:main:slack:channel:c999xyz",
          from: "slack:channel:C999XYZ",
          to: "channel:C999XYZ",
          chatType: "channel",
        },
      },
      {
        name: "Nextcloud Talk room target",
        cfg: baseConfig,
        channel: "nextcloud-talk",
        target: "room:opsroom42",
        expected: {
          sessionKey: "agent:main:nextcloud-talk:group:opsroom42",
          from: "nextcloud-talk:room:opsroom42",
          to: "nextcloud-talk:opsroom42",
          chatType: "group",
        },
      },
      {
        name: "BlueBubbles chat_* prefix stripping",
        cfg: baseConfig,
        channel: "bluebubbles",
        target: "chat_guid:ABC123",
        expected: {
          sessionKey: "agent:main:bluebubbles:group:abc123",
          from: "group:ABC123",
        },
      },
      {
        name: "Zalo direct target",
        cfg: perChannelPeerCfg,
        channel: "zalo",
        target: "zl:123456",
        expected: {
          sessionKey: canonicalDirectKey("zalo", "123456"),
          from: "zalo:123456",
          to: "zalo:123456",
          chatType: "direct",
        },
      },
      {
        name: "Zalo Personal DM target",
        cfg: perChannelPeerCfg,
        channel: "zalouser",
        target: "123456",
        expected: {
          sessionKey: canonicalDirectKey("zalouser", "123456"),
          chatType: "direct",
        },
      },
      {
        name: "Nostr prefixed target",
        cfg: perChannelPeerCfg,
        channel: "nostr",
        target: "nostr:npub1example",
        expected: {
          sessionKey: canonicalDirectKey("nostr", "npub1example"),
          from: "nostr:npub1example",
          to: "nostr:npub1example",
          chatType: "direct",
        },
      },
      {
        name: "Tlon group target",
        cfg: baseConfig,
        channel: "tlon",
        target: "group:~zod/main",
        expected: {
          sessionKey: "agent:main:tlon:group:chat/~zod/main",
          from: "tlon:group:chat/~zod/main",
          to: "tlon:chat/~zod/main",
          chatType: "group",
        },
      },
      {
        name: "Slack mpim allowlist -> group key",
        cfg: slackMpimCfg,
        channel: "slack",
        target: "channel:G123",
        expected: {
          sessionKey: "agent:main:slack:group:g123",
          from: "slack:group:G123",
        },
      },
      {
        name: "Feishu explicit group prefix keeps group routing",
        cfg: baseConfig,
        channel: "feishu",
        target: "group:oc_group_chat",
        expected: {
          sessionKey: "agent:main:feishu:group:oc_group_chat",
          from: "feishu:group:oc_group_chat",
          to: "oc_group_chat",
          chatType: "group",
        },
      },
      {
        name: "Feishu explicit dm prefix keeps direct routing",
        cfg: perChannelPeerCfg,
        channel: "feishu",
        target: "dm:oc_dm_chat",
        expected: {
          sessionKey: canonicalDirectKey("feishu", "oc_dm_chat"),
          from: "feishu:oc_dm_chat",
          to: "oc_dm_chat",
          chatType: "direct",
        },
      },
      {
        name: "Feishu bare oc_ target defaults to direct routing",
        cfg: perChannelPeerCfg,
        channel: "feishu",
        target: "oc_ambiguous_chat",
        expected: {
          sessionKey: canonicalDirectKey("feishu", "oc_ambiguous_chat"),
          from: "feishu:oc_ambiguous_chat",
          to: "oc_ambiguous_chat",
          chatType: "direct",
        },
      },
    ];

    for (const testCase of cases) {
      const route = await resolveOutboundSessionRoute({
        cfg: testCase.cfg,
        channel: testCase.channel,
        agentId: "main",
        target: testCase.target,
        replyToId: testCase.replyToId,
        threadId: testCase.threadId,
      });
      expect(route?.sessionKey, testCase.name).toBe(testCase.expected.sessionKey);
      if (testCase.expected.from !== undefined) {
        expect(route?.from, testCase.name).toBe(testCase.expected.from);
      }
      if (testCase.expected.to !== undefined) {
        expect(route?.to, testCase.name).toBe(testCase.expected.to);
      }
      if (testCase.expected.threadId !== undefined) {
        expect(route?.threadId, testCase.name).toBe(testCase.expected.threadId);
      }
      if (testCase.expected.chatType !== undefined) {
        expect(route?.chatType, testCase.name).toBe(testCase.expected.chatType);
      }
    }
  });

  it("uses resolved Discord user targets to route bare numeric ids as DMs", async () => {
    const route = await resolveOutboundSessionRoute({
      cfg: { session: { dmScope: "per-channel-peer" } } as PlayerOneConfig,
      channel: "discord",
      agentId: "main",
      target: "123",
      resolvedTarget: {
        to: "user:123",
        kind: "user",
        source: "directory",
      },
    });

    expect(route).toMatchObject({
      sessionKey: canonicalDirectKey("discord", "123"),
      from: "discord:123",
      to: "user:123",
      chatType: "direct",
    });
  });

  // The operator's Discord alert address is a bare user id. A Discord id does
  // not say whether it is a person or a channel, and a bare one is read as a
  // channel (`channel:<id>`), so the copy of what Player One sent the operator was
  // filed in a channel session apart from the direct one they write in. The
  // operator channel addresses it `user:<id>` (`operatorTargetAddress`), which
  // lands in their DM's session.
  it("routes the operator's Discord DM, addressed by their user, into the session their own DM messages run in", async () => {
    const cfg = { session: { dmScope: "per-account-channel-peer" } } as PlayerOneConfig;
    const userId = "1100000000000000001";
    const inbound = resolveAgentRoute({
      cfg,
      channel: "discord",
      accountId: "default",
      peer: { kind: "direct", id: userId },
    });

    const addressed = await resolveOutboundSessionRoute({
      cfg,
      channel: "discord",
      agentId: "main",
      accountId: "default",
      target: `user:${userId}`,
    });
    const asChannel = await resolveOutboundSessionRoute({
      cfg,
      channel: "discord",
      agentId: "main",
      accountId: "default",
      target: `channel:${userId}`,
    });

    expect(inbound.sessionKey).toBe(`agent:main:discord:default:direct:${userId}`);
    expect(addressed?.sessionKey).toBe(inbound.sessionKey);
    expect(addressed).toMatchObject({ chatType: "direct", to: `user:${userId}` });
    expect(asChannel?.sessionKey).not.toBe(inbound.sessionKey);
  });

  it("uses resolved Mattermost user targets to route bare ids as DMs", async () => {
    const userId = "dthcxgoxhifn3pwh65cut3ud3w";
    const route = await resolveOutboundSessionRoute({
      cfg: { session: { dmScope: "per-channel-peer" } } as PlayerOneConfig,
      channel: "mattermost",
      agentId: "main",
      target: userId,
      resolvedTarget: {
        to: `user:${userId}`,
        kind: "user",
        source: "directory",
      },
    });

    expect(route).toMatchObject({
      sessionKey: canonicalDirectKey("mattermost", userId),
      from: `mattermost:${userId}`,
      to: `user:${userId}`,
      chatType: "direct",
    });
  });

  // mai, 2026-10-02: Player One's operator alerts reach the operator's Slack user id
  // bare (their alert address is a `user_id`). Read as a channel, the copy of
  // what Player One sent was filed under `slack:channel:<id>`, while the operator's
  // own messages in that DM run in the direct session: one DM, two chats.
  it("routes a bare Slack user id into the session that user's own DM messages run in", async () => {
    const cfg = { session: { dmScope: "per-account-channel-peer" } } as PlayerOneConfig;
    const userId = "U0123OPERAT";
    const inbound = resolveAgentRoute({
      cfg,
      channel: "slack",
      accountId: "default",
      peer: { kind: "direct", id: userId },
    });

    const bare = await resolveOutboundSessionRoute({
      cfg,
      channel: "slack",
      agentId: "main",
      accountId: "default",
      target: userId,
    });
    const prefixed = await resolveOutboundSessionRoute({
      cfg,
      channel: "slack",
      agentId: "main",
      accountId: "default",
      target: `user:${userId}`,
    });

    expect(inbound.sessionKey).toBe("agent:main:slack:default:direct:u0123operat");
    expect(bare?.sessionKey).toBe(inbound.sessionKey);
    expect(bare).toMatchObject({ chatType: "direct", to: `user:${userId}` });
    expect(prefixed?.sessionKey).toBe(inbound.sessionKey);
  });

  it.each([
    ["unset dmScope", {} as PlayerOneConfig],
    ["explicit main dmScope", { session: { dmScope: "main" } } as PlayerOneConfig],
  ])("aligns account-scoped proactive DMs with canonical inbound routing (%s)", async (_name, cfg) => {
    const first = await resolveOutboundSessionRoute({
      cfg,
      channel: "telegram",
      accountId: "Bot-A",
      agentId: "main",
      target: "123456789",
    });
    const repeat = await resolveOutboundSessionRoute({
      cfg,
      channel: "telegram",
      accountId: "Bot-A",
      agentId: "main",
      target: "123456789",
    });
    const second = await resolveOutboundSessionRoute({
      cfg,
      channel: "telegram",
      accountId: "Bot-A",
      agentId: "main",
      target: "987654321",
    });
    const inbound = resolveAgentRoute({
      cfg,
      channel: "telegram",
      accountId: "Bot-A",
      peer: { kind: "direct", id: "123456789" },
    });

    expect(first).toMatchObject({
      agentId: "main",
      sessionKey: inbound.sessionKey,
      baseSessionKey: inbound.sessionKey,
      chatType: "direct",
    });
    expect(repeat?.sessionKey).toBe(first?.sessionKey);
    expect(second?.sessionKey).not.toBe(first?.sessionKey);
    expect(first?.sessionKey).toBe("agent:main:telegram:bot-a:direct:123456789");
  });

  it("gives a project-assignment placeholder a transcript identity", async () => {
    const sessionKey = `agent:main:telegram:main:direct:${crypto.randomUUID()}`;
    const store = path.join(os.tmpdir(), "outbound-session-placeholder", "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store } } as PlayerOneConfig;
    const storePath = resolveStorePath(cfg.session?.store, { agentId: "main" });
    await saveSessionStore(storePath, {
      [sessionKey]: {
        sessionId: "",
        chatType: "direct",
        updatedAt: Date.now(),
      },
    });

    await ensureOutboundSessionEntry({
      cfg,
      agentId: "main",
      channel: "telegram",
      accountId: "main",
      route: {
        agentId: "main",
        sessionKey,
        baseSessionKey: sessionKey,
        peer: { kind: "direct", id: "123456789" },
        chatType: "direct",
        from: "telegram:123456789",
        to: "telegram:123456789",
      },
    });

    expect(getSessionEntry(storePath, sessionKey)?.sessionId).toMatch(/\S/);
    expect(getSessionEntry(storePath, sessionKey)?.chatType).toBe("direct");
  });

  describe("a coding harness (channel mcp)", () => {
    // The default agent is `main`, and a binding would send every mcp message
    // to `main` if one existed: neither may take the chat from the sender.
    const cfg = {
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      bindings: [{ agentId: "main", match: { channel: "mcp" } }],
    } as unknown as PlayerOneConfig;

    it("keeps the chat with the agent that sent, as its direct chat with the key", async () => {
      const route = await resolveOutboundSessionRoute({
        cfg,
        channel: "mcp",
        agentId: "ops",
        accountId: "default",
        target: "ak_Laptop-9",
      });

      expect(route).toMatchObject({
        agentId: "ops",
        sessionKey: "agent:ops:mcp:default:direct:ak_laptop-9",
        baseSessionKey: "agent:ops:mcp:default:direct:ak_laptop-9",
        chatType: "direct",
        from: "mcp:ak_Laptop-9",
        to: "ak_Laptop-9",
      });
    });

    it("gives the default agent nothing, whichever agent sends", async () => {
      const fromOps = await resolveOutboundSessionRoute({ cfg, channel: "mcp", agentId: "ops", target: "mcp:ak_x" });
      const fromMain = await resolveOutboundSessionRoute({ cfg, channel: "mcp", agentId: "main", target: "ak_x" });

      expect(fromOps?.sessionKey).toBe("agent:ops:mcp:default:direct:ak_x");
      expect(fromMain?.sessionKey).toBe("agent:main:mcp:default:direct:ak_x");
      // The control: the same config routes an ordinary channel to the default agent.
      const telegram = await resolveOutboundSessionRoute({
        cfg,
        channel: "telegram",
        agentId: "ops",
        target: "123456789",
      });
      expect(telegram?.agentId).toBe("main");
    });
  });

  it("rejects bare numeric Discord targets when the caller has no kind hint", async () => {
    await expect(
      resolveOutboundSessionRoute({
        cfg: { session: { dmScope: "per-channel-peer" } } as PlayerOneConfig,
        channel: "discord",
        agentId: "main",
        target: "123",
      }),
    ).rejects.toThrow(/Ambiguous Discord recipient/);
  });
});
