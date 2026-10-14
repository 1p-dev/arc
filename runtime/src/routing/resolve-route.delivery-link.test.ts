import { afterEach, describe, expect, test } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentRoute, setLegacyDirectResumeProbe } from "./resolve-route.js";

const CANONICAL_KEY = "agent:main:telegram:bot-a:direct:555000123";

function cfgWithLink(overrides: Record<string, unknown> = {}): PlayerOneConfig {
  return {
    bindings: [
      {
        type: "delivery",
        sessionKey: "agent:main:main",
        destination: { channel: "telegram", accountId: "bot-a", to: "555000123" },
        ...overrides,
      },
    ],
  } as unknown as PlayerOneConfig;
}

function resolveTelegramDm(cfg: PlayerOneConfig, peerId = "555000123") {
  return resolveAgentRoute({
    cfg,
    channel: "telegram",
    accountId: "bot-a",
    peer: { kind: "direct", id: peerId },
  });
}

afterEach(() => {
  setLegacyDirectResumeProbe(null);
});

describe("delivery binding as the inbound channel-to-session link", () => {
  test("an identified sender's conversation continues in the linked chat", () => {
    const route = resolveTelegramDm(cfgWithLink());

    expect(route.sessionKey).toBe("agent:main:main");
    expect(route.lastRoutePolicy).toBe("main");
  });

  test("any other sender still gets their own per-sender chat", () => {
    const route = resolveTelegramDm(cfgWithLink(), "customer-42");

    expect(route.sessionKey).toBe("agent:main:telegram:bot-a:direct:customer-42");
  });

  test("the link must match the account exactly", () => {
    const route = resolveAgentRoute({
      cfg: cfgWithLink(),
      channel: "telegram",
      accountId: "bot-b",
      peer: { kind: "direct", id: "555000123" },
    });

    expect(route.sessionKey).toBe("agent:main:telegram:bot-b:direct:555000123");
  });

  test("a link naming another agent's session cannot capture this route", () => {
    const route = resolveTelegramDm(cfgWithLink({ sessionKey: "agent:other:main" }));

    expect(route.sessionKey).toBe(CANONICAL_KEY);
  });

  test("two links naming different sessions for one peer resolve to neither", () => {
    const cfg = {
      bindings: [
        {
          type: "delivery",
          sessionKey: "agent:main:main",
          destination: { channel: "telegram", accountId: "bot-a", to: "555000123" },
        },
        {
          type: "delivery",
          sessionKey: "agent:main:other-chat",
          destination: { channel: "telegram", accountId: "bot-a", to: "555000123" },
        },
      ],
    } as unknown as PlayerOneConfig;

    expect(resolveTelegramDm(cfg).sessionKey).toBe(CANONICAL_KEY);
  });

  test("group peers are never captured by a delivery link", () => {
    const route = resolveAgentRoute({
      cfg: cfgWithLink({ destination: { channel: "telegram", accountId: "bot-a", to: "g-1" } }),
      channel: "telegram",
      accountId: "bot-a",
      peer: { kind: "group", id: "g-1" },
    });

    expect(route.sessionKey).toBe("agent:main:telegram:group:g-1");
  });
});

describe("legacy direct-message resume probe", () => {
  test("is off by default: no probe, canonical keys only", () => {
    expect(resolveTelegramDm({}).sessionKey).toBe(CANONICAL_KEY);
  });

  test("resumes the session the probe vouches for", () => {
    setLegacyDirectResumeProbe(() => "agent:main:main");

    const route = resolveTelegramDm({});

    expect(route.sessionKey).toBe("agent:main:main");
    expect(route.lastRoutePolicy).toBe("main");
  });

  test("an explicit delivery link outranks the probe", () => {
    setLegacyDirectResumeProbe(() => "agent:main:probe-answer");

    expect(resolveTelegramDm(cfgWithLink()).sessionKey).toBe("agent:main:main");
  });

  test("a probe answer for another agent is refused", () => {
    setLegacyDirectResumeProbe(() => "agent:other:main");

    expect(resolveTelegramDm({}).sessionKey).toBe(CANONICAL_KEY);
  });

  test("a throwing probe falls back to the canonical key", () => {
    setLegacyDirectResumeProbe(() => {
      throw new Error("store unavailable");
    });

    expect(resolveTelegramDm({}).sessionKey).toBe(CANONICAL_KEY);
  });

  test("blank senders never reach the probe", () => {
    let calls = 0;
    setLegacyDirectResumeProbe(() => {
      calls += 1;
      return "agent:main:main";
    });

    const route = resolveAgentRoute({
      cfg: {},
      channel: "telegram",
      accountId: "bot-a",
      peer: { kind: "direct", id: "" },
    });

    expect(calls).toBe(0);
    expect(route.sessionKey).toContain(":direct:unidentified-");
  });
});

describe("an unverified peer", () => {
  const cfg = {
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
  const route = (peerId: string) =>
    resolveAgentRoute({ cfg, channel: "email", accountId: "inbox", peer: { kind: "direct", id: peerId } });

  test("reaches the agent the claimed address is bound to, in a session of its own", () => {
    expect(route("owner@example.com")).toMatchObject({ agentId: "assistant", sessionKey: "agent:assistant:main" });
    const unverified = route("unverified:owner@example.com");
    expect(unverified.agentId).toBe("assistant");
    expect(unverified.sessionKey).toBe("agent:assistant:email:inbox:direct:unverified:owner@example.com");
    expect(unverified.matchedBy).toBe("binding.peer.parent");
  });
});
