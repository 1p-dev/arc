import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentRoute } from "../../routing/resolve-route.js";
import type { ConfiguredBindingResolution } from "./binding-types.js";

const bindingMocks = vi.hoisted(() => ({
  resolveConfiguredBinding: vi.fn(),
}));

vi.mock("./binding-registry.js", () => ({
  resolveConfiguredBinding: bindingMocks.resolveConfiguredBinding,
}));

import { resolveConfiguredBindingRoute } from "./binding-routing.js";

function createBindingResolution(): ConfiguredBindingResolution {
  return {
    statefulTarget: {
      kind: "stateful",
      driverId: "acp",
      sessionKey: "agent:codex:acp:binding:telegram:bot-a:conversation",
      agentId: "codex",
    },
  } as ConfiguredBindingResolution;
}

beforeEach(() => {
  bindingMocks.resolveConfiguredBinding.mockReset();
  bindingMocks.resolveConfiguredBinding.mockReturnValue(createBindingResolution());
});

describe("resolveConfiguredBindingRoute", () => {
  it("selects the bound agent without merging two direct senders", () => {
    const routeFor = (id: string) =>
      resolveAgentRoute({
        cfg: {},
        channel: "telegram",
        accountId: "bot-a",
        peer: { kind: "direct", id },
      });
    const bind = (id: string) =>
      resolveConfiguredBindingRoute({
        cfg: {},
        route: routeFor(id),
        channel: "telegram",
        accountId: "bot-a",
        conversationId: "conversation",
      });

    const first = bind("sender-a");
    const second = bind("sender-b");

    expect(first.boundSessionKey).toBe("agent:codex:acp:binding:telegram:bot-a:conversation");
    expect(first.route.agentId).toBe("codex");
    expect(first.route.mainSessionKey).toBe("agent:codex:main");
    expect(first.route.sessionKey).toBe("agent:codex:telegram:bot-a:direct:sender-a");
    expect(first.route.sessionKey).not.toBe(second.route.sessionKey);
  });

  it.each([
    ["group", "agent:main:discord:channel:room-a"],
    ["topic", "agent:main:discord:channel:room-a:thread:topic-a"],
  ])("keeps the existing arbitrary bound-session behavior for %s routes", (_label, sessionKey) => {
    const baseRoute = resolveAgentRoute({
      cfg: {},
      channel: "discord",
      accountId: "default",
      peer: { kind: "channel", id: "room-a" },
    });
    const resolved = resolveConfiguredBindingRoute({
      cfg: {},
      route: { ...baseRoute, sessionKey },
      channel: "discord",
      accountId: "default",
      conversationId: "room-a",
    });

    expect(resolved.route.sessionKey).toBe("agent:codex:acp:binding:telegram:bot-a:conversation");
  });
});
