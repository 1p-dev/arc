/**
 * A chat with a sender the channel could not verify answers in its own
 * conversation. The check runs on the RESOLVED target, and catches every
 * spelling that threads into the claimed address's verified conversation: a
 * contact name, a `+tag`, other letter case, or a list that includes it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { runMessageAction } from "./message-action-runner.js";
import { resolveOutboundSessionRoute } from "./outbound-session.js";

const cfg = { channels: { email: {} } } as unknown as PlayerOneConfig;

function resolve(input: string) {
  const raw = input.trim();
  if (raw === "Owner") {
    return { to: "owner@example.com", kind: "user" as const };
  }
  return raw.includes("@") ? { to: raw, kind: "user" as const } : null;
}

const emailTestPlugin: ChannelPlugin = {
  ...createChannelTestPluginBase({
    id: "email",
    config: { listAccountIds: () => ["default"], resolveAccount: () => ({ enabled: true }), isConfigured: () => true },
  }),
  outbound: { deliveryMode: "direct" },
  messaging: {
    normalizeTarget: (raw) => raw.trim() || undefined,
    targetResolver: {
      looksLikeId: (raw) => raw.includes("@"),
      hint: "<address>",
      resolveTarget: async ({ input }) => {
        const resolved = resolve(input);
        return resolved ? { ...resolved, source: "directory" as const } : null;
      },
    },
  },
};

async function send(target: string, currentChannelId = "unverified:owner@example.com") {
  const result = await runMessageAction({
    cfg,
    action: "send",
    params: { channel: "email", target, message: "Did you send this?" } as never,
    toolContext: { currentChannelId, currentChannelProvider: "email" } as never,
    dryRun: true,
  });
  return (result as { to?: string }).to;
}

describe("a reply from a chat with an unverified sender", () => {
  beforeEach(() => {
    setActivePluginRegistry(createTestRegistry([{ pluginId: "email", source: "test", plugin: emailTestPlugin }]));
  });
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
  });

  it("is addressed to the unverified conversation however the claimed address is spelled", async () => {
    expect(await send("Owner")).toBe("unverified:owner@example.com");
    expect(await send("owner+x@example.com")).toBe("unverified:owner+x@example.com");
    expect(await send("OWNER@EXAMPLE.COM")).toBe("unverified:OWNER@EXAMPLE.COM");
    expect(await send("Owner <owner+tag@example.com>")).toBe("unverified:owner+tag@example.com");
  });

  it("addresses only the claimed recipient of a list, and leaves the others as they are", async () => {
    expect(await send("a@example.net, owner@example.com")).toBe("a@example.net, unverified:owner@example.com");
  });

  it("leaves other recipients, and chats that are not unverified, alone", async () => {
    expect(await send("someone@example.net")).toBe("someone@example.net");
    expect(await send("owner@example.com", "owner@example.com")).toBe("owner@example.com");
  });
});

describe("the transcript a reply to an unverified conversation is mirrored into", () => {
  const routed = {
    agents: { list: [{ id: "main", default: true }, { id: "assistant" }] },
    bindings: [
      {
        agentId: "assistant",
        match: { channel: "email", accountId: "inbox", peer: { kind: "direct", id: "owner@example.com" } },
      },
      {
        type: "delivery",
        sessionKey: "agent:assistant:main",
        destination: { channel: "email", accountId: "inbox", to: "owner@example.com" },
      },
    ],
  } as unknown as PlayerOneConfig;
  const mirror = (target: string) =>
    resolveOutboundSessionRoute({ cfg: routed, channel: "email", agentId: "assistant", accountId: "inbox", target });

  it("is the unverified conversation on the owner's agent, never the owner's own chat", async () => {
    expect((await mirror("owner@example.com"))?.sessionKey).toBe("agent:assistant:main");
    const unverified = await mirror("unverified:owner@example.com");
    expect(unverified?.agentId).toBe("assistant");
    expect(unverified?.sessionKey).toBe("agent:assistant:email:inbox:direct:unverified:owner@example.com");
  });
});
