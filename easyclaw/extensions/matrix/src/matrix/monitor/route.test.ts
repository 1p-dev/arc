import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing as sessionBindingTesting,
  createTestRegistry,
  registerSessionBindingAdapter,
  resolveAgentRoute,
  setActivePluginRegistry,
  type OpenClawConfig,
} from "../../../../../test/helpers/extensions/matrix-monitor-route.js";
import { matrixPlugin } from "../../channel.js";
import { resolveMatrixInboundRoute } from "./route.js";

const baseCfg = {
  session: { mainKey: "main" },
  agents: {
    list: [{ id: "main" }, { id: "sender-agent" }, { id: "room-agent" }, { id: "acp-agent" }],
  },
} satisfies OpenClawConfig;

function resolveDmRoute(cfg: OpenClawConfig) {
  return resolveMatrixInboundRoute({
    cfg,
    accountId: "ops",
    roomId: "!dm:example.org",
    senderId: "@alice:example.org",
    isDirectMessage: true,
    messageId: "$msg1",
    resolveAgentRoute,
  });
}

describe("resolveMatrixInboundRoute", () => {
  beforeEach(() => {
    sessionBindingTesting.resetSessionBindingAdaptersForTests();
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "matrix", source: "test", plugin: matrixPlugin }]),
    );
  });

  it("prefers sender-bound DM routing over DM room fallback bindings", () => {
    const cfg = {
      ...baseCfg,
      bindings: [
        {
          agentId: "room-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "channel", id: "!dm:example.org" },
          },
        },
        {
          agentId: "sender-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "direct", id: "@alice:example.org" },
          },
        },
      ],
    } satisfies OpenClawConfig;

    const { route, configuredBinding } = resolveDmRoute(cfg);

    expect(configuredBinding).toBeNull();
    expect(route.agentId).toBe("sender-agent");
    expect(route.matchedBy).toBe("binding.peer");
    // A direct binding selects the agent but must not take the sender's key with it
    // (#437). The Matrix ID keeps its own colons: the sender is the whole opaque
    // tail, not the first colon-delimited token.
    expect(route.sessionKey).toBe("agent:sender-agent:matrix:ops:direct:@alice:example.org");
  });

  it("uses the DM room as a parent-peer fallback before account-level bindings", () => {
    const cfg = {
      ...baseCfg,
      bindings: [
        {
          agentId: "acp-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
          },
        },
        {
          agentId: "room-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "channel", id: "!dm:example.org" },
          },
        },
      ],
    } satisfies OpenClawConfig;

    const { route, configuredBinding } = resolveDmRoute(cfg);

    expect(configuredBinding).toBeNull();
    expect(route.agentId).toBe("room-agent");
    expect(route.matchedBy).toBe("binding.peer.parent");
    // The room decides which agent answers; it never merges the room's senders into
    // one transcript, so the key stays the sender's (#437).
    expect(route.sessionKey).toBe("agent:room-agent:matrix:ops:direct:@alice:example.org");
  });

  it("lets configured ACP room bindings override DM parent-peer routing", () => {
    const cfg = {
      ...baseCfg,
      bindings: [
        {
          agentId: "room-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "channel", id: "!dm:example.org" },
          },
        },
        {
          type: "acp",
          agentId: "acp-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "channel", id: "!dm:example.org" },
          },
        },
      ],
    } satisfies OpenClawConfig;

    const { route, configuredBinding } = resolveDmRoute(cfg);

    expect(configuredBinding?.spec.agentId).toBe("acp-agent");
    expect(route.agentId).toBe("acp-agent");
    expect(route.matchedBy).toBe("binding.channel");
    expect(route.sessionKey).toContain("agent:acp-agent:acp:binding:matrix:ops:");
  });

  it("lets runtime conversation bindings override both sender and room route matches", () => {
    const touch = vi.fn();
    registerSessionBindingAdapter({
      channel: "matrix",
      accountId: "ops",
      listBySession: () => [],
      resolveByConversation: (ref) =>
        ref.conversationId === "!dm:example.org"
          ? {
              bindingId: "ops:!dm:example.org",
              targetSessionKey: "agent:bound:session-1",
              targetKind: "session",
              conversation: {
                channel: "matrix",
                accountId: "ops",
                conversationId: "!dm:example.org",
              },
              status: "active",
              boundAt: Date.now(),
              metadata: { boundBy: "user-1" },
            }
          : null,
      touch,
    });

    const cfg = {
      ...baseCfg,
      bindings: [
        {
          agentId: "sender-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "direct", id: "@alice:example.org" },
          },
        },
        {
          agentId: "room-agent",
          match: {
            channel: "matrix",
            accountId: "ops",
            peer: { kind: "channel", id: "!dm:example.org" },
          },
        },
      ],
    } satisfies OpenClawConfig;

    const { route, configuredBinding, runtimeBindingId } = resolveDmRoute(cfg);

    expect(configuredBinding).toBeNull();
    expect(runtimeBindingId).toBe("ops:!dm:example.org");
    expect(route.agentId).toBe("bound");
    expect(route.matchedBy).toBe("binding.channel");
    expect(route.sessionKey).toBe("agent:bound:session-1");
    expect(touch).not.toHaveBeenCalled();
  });
});
