/**
 * The one entry-point resolver, pinned as the pure function it is.
 *
 * Every entry point -- a chat turn, the agent RPC, a scheduled run, a spawned
 * child -- resolves exec elevation through `resolveOwnerExecElevation`, from an
 * owner read off the SESSION (never off how the message arrived). These pin the
 * owner ladder and the pure function together: the same config, agent and owner
 * always give the same answer, and the answer is availability, not a request.
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  resolveAgentElevatedDefault,
  resolveOwnerExecElevation,
  resolveSessionOwnerIdentity,
} from "./exec-elevation-owner.js";

const WILDCARD_CONFIG = {
  agents: { list: [{ id: "main", default: true }] },
  tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"], telegram: ["12345"] } } },
} as unknown as PlayerOneConfig;

describe("resolveSessionOwnerIdentity -- the owner is read from the session", () => {
  it("prefers a createdBy channel identity over the session key", () => {
    const owner = resolveSessionOwnerIdentity({
      sessionKey: "agent:main:dashboard:abc",
      createdBy: { provider: "Telegram", senderId: "12345", accountId: "acct-1" },
    });
    expect(owner).toMatchObject({ provider: "telegram", source: "createdBy" });
    expect(owner?.ctx).toMatchObject({ SenderId: "12345", AccountId: "acct-1" });
  });

  it("reads a channel DM peer, with and without an account segment", () => {
    expect(resolveSessionOwnerIdentity({ sessionKey: "agent:main:telegram:acct-1:direct:12345" })).toMatchObject({
      provider: "telegram",
      source: "sessionKey",
      ctx: { SenderId: "12345", AccountId: "acct-1" },
    });
    expect(resolveSessionOwnerIdentity({ sessionKey: "agent:main:whatsapp:direct:+15551234567" })).toMatchObject({
      provider: "whatsapp",
      source: "sessionKey",
      ctx: { SenderId: "+15551234567", SenderE164: "+15551234567" },
    });
  });

  it("strips a thread suffix before reading the peer", () => {
    expect(resolveSessionOwnerIdentity({ sessionKey: "agent:main:telegram:direct:12345:thread:99" })).toMatchObject({
      provider: "telegram",
      source: "sessionKey",
      ctx: { SenderId: "12345" },
    });
  });

  it("reads a dashboard or main session key as a sender-less webchat identity", () => {
    for (const sessionKey of ["agent:main:dashboard:07cdf482", "agent:main:main"]) {
      const owner = resolveSessionOwnerIdentity({ sessionKey });
      expect(owner).toMatchObject({ provider: "webchat", source: "dashboard" });
      // Sender-less: the empty context is what makes only a `*` entry admit it.
      expect(owner?.ctx).toEqual({});
    }
  });

  it("returns no owner for a subagent, a room or an empty key", () => {
    expect(resolveSessionOwnerIdentity({ sessionKey: "agent:main:subagent:worker-1" })).toBeUndefined();
    expect(resolveSessionOwnerIdentity({ sessionKey: "agent:main:telegram:group:room-1" })).toBeUndefined();
    expect(resolveSessionOwnerIdentity({ sessionKey: "" })).toBeUndefined();
    expect(resolveSessionOwnerIdentity({})).toBeUndefined();
  });

  it("reads a stamped operator owner, and a flow run's session, as the operator", () => {
    // [BEHAVIOUR, operator ruling 2026-09-11] The stamp a job carries once the
    // operator was assumed for it, and the sessions a flow run works in: the
    // operator's automation, sender-less like a dashboard chat.
    expect(resolveSessionOwnerIdentity({ createdBy: { provider: "webchat", senderId: "operator" } })).toEqual({
      provider: "webchat",
      ctx: {},
      source: "operator",
    });
    for (const sessionKey of ["flow-run:8f3c", "flow-healing:8f3c", "flow-build:attempt-1"]) {
      expect(resolveSessionOwnerIdentity({ sessionKey })).toMatchObject({ provider: "webchat", source: "operator" });
    }
  });
});

describe("resolveOwnerExecElevation -- one pure function of config, agent and owner", () => {
  const ownerFor = (sessionKey: string) => resolveSessionOwnerIdentity({ sessionKey });

  it("carries an allowed owner's level, defaulting to on, as availability", () => {
    const result = resolveOwnerExecElevation({
      cfg: WILDCARD_CONFIG,
      agentId: "main",
      owner: ownerFor("agent:main:dashboard:abc"),
    });
    expect(result.defaults).toEqual({ enabled: true, allowed: true, defaultLevel: "on" });
    expect(result.decision).toBe("on (owner webchat, dashboard)");
  });

  it("applies the level ladder: directive over session over agent default over on", () => {
    const owner = ownerFor("agent:main:telegram:direct:12345");
    expect(
      resolveOwnerExecElevation({ cfg: WILDCARD_CONFIG, agentId: "main", owner, agentElevatedDefault: "full" }).defaults
        ?.defaultLevel,
    ).toBe("full");
    expect(
      resolveOwnerExecElevation({
        cfg: WILDCARD_CONFIG,
        agentId: "main",
        owner,
        agentElevatedDefault: "full",
        sessionElevatedLevel: "ask",
      }).defaults?.defaultLevel,
    ).toBe("ask");
    expect(
      resolveOwnerExecElevation({
        cfg: WILDCARD_CONFIG,
        agentId: "main",
        owner,
        agentElevatedDefault: "full",
        sessionElevatedLevel: "ask",
        directiveLevel: "on",
      }).defaults?.defaultLevel,
    ).toBe("on");
  });

  it("still returns defaults for a refused owner, so an attended run gets the config-naming refusal", () => {
    const result = resolveOwnerExecElevation({
      cfg: WILDCARD_CONFIG,
      agentId: "main",
      owner: ownerFor("agent:main:telegram:direct:99999"),
    });
    expect(result.defaults).toEqual({ enabled: true, allowed: false, defaultLevel: "off" });
    expect(result.decision).toContain("off (owner telegram refused:");
  });

  it("resolves nothing, and says so, when there is no owner", () => {
    const result = resolveOwnerExecElevation({ cfg: WILDCARD_CONFIG, agentId: "main", owner: undefined });
    expect(result.defaults).toBeUndefined();
    expect(result.decision).toBe("unresolved (no owner identity)");
  });

  it("reports the disabled gate when elevation is switched off", () => {
    const disabled = {
      agents: { list: [{ id: "main", default: true }] },
      tools: { elevated: { enabled: false, allowFrom: { webchat: ["*"] } } },
    } as unknown as PlayerOneConfig;
    const result = resolveOwnerExecElevation({
      cfg: disabled,
      agentId: "main",
      owner: resolveSessionOwnerIdentity({ sessionKey: "agent:main:dashboard:abc" }),
    });
    expect(result.defaults).toEqual({ enabled: false, allowed: false, defaultLevel: "off" });
    expect(result.decision).toContain("refused: enabled");
  });

  it("is pure: the same inputs give the same answer", () => {
    const args = {
      cfg: WILDCARD_CONFIG,
      agentId: "main",
      owner: ownerFor("agent:main:dashboard:abc"),
    } as const;
    expect(resolveOwnerExecElevation({ ...args })).toEqual(resolveOwnerExecElevation({ ...args }));
  });
});

describe("resolveAgentElevatedDefault", () => {
  it("prefers a per-agent override, then the shared default, then nothing", () => {
    const cfg = {
      agents: { list: [{ id: "main", default: true, elevatedDefault: "full" }], defaults: { elevatedDefault: "ask" } },
    } as unknown as PlayerOneConfig;
    expect(resolveAgentElevatedDefault(cfg, "main")).toBe("full");

    const defaultsOnly = {
      agents: { list: [{ id: "main", default: true }], defaults: { elevatedDefault: "ask" } },
    } as unknown as PlayerOneConfig;
    expect(resolveAgentElevatedDefault(defaultsOnly, "main")).toBe("ask");

    const none = { agents: { list: [{ id: "main", default: true }] } } as unknown as PlayerOneConfig;
    expect(resolveAgentElevatedDefault(none, "main")).toBeUndefined();
  });
});

describe("resolveOwnerExecElevation -- the operator falls open where nobody was ever named", () => {
  // [BEHAVIOUR, operator ruling 2026-09-11] mai's shape: `tools.elevated` never
  // written, so no allow-list for any channel. A job the platform runs on the
  // operator's behalf resolved nothing there, and since 0.3.205 every
  // allowlist miss was refused with "nobody to ask".
  const UNWRITTEN_CONFIG = {
    agents: { list: [{ id: "main", default: true }] },
  } as unknown as PlayerOneConfig;
  const NAMED_CLIENT_CONFIG = {
    agents: { list: [{ id: "main", default: true }] },
    tools: { elevated: { enabled: true, allowFrom: { webchat: ["client:abc"] } } },
  } as unknown as PlayerOneConfig;
  const operator = resolveSessionOwnerIdentity({ createdBy: { provider: "webchat", senderId: "operator" } });
  const dashboard = resolveSessionOwnerIdentity({ sessionKey: "agent:main:dashboard:abc" });

  it("admits the assumed operator at full, and a dashboard chat at on, saying why", () => {
    const assumed = resolveOwnerExecElevation({ cfg: UNWRITTEN_CONFIG, agentId: "main", owner: operator });
    expect(assumed.defaults).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(assumed.decision).toBe("full (owner webchat, operator; no allowFrom.webchat written, operator assumed)");

    // An attended dashboard chat keeps asking: availability, not a request.
    const chat = resolveOwnerExecElevation({ cfg: UNWRITTEN_CONFIG, agentId: "main", owner: dashboard });
    expect(chat.defaults).toEqual({ enabled: true, allowed: true, defaultLevel: "on" });
    expect(chat.decision).toBe("on (owner webchat, dashboard; no allowFrom.webchat written, operator assumed)");
  });

  it("still refuses where an allow-list is written without a wildcard, and never opens a person", () => {
    const hardened = resolveOwnerExecElevation({ cfg: NAMED_CLIENT_CONFIG, agentId: "main", owner: operator });
    expect(hardened.defaults).toEqual({ enabled: true, allowed: false, defaultLevel: "off" });
    expect(hardened.decision).toContain("off (owner webchat refused: allowFrom)");

    // A person on a channel with no list written for that channel is refused
    // as before: the fail-open is for the operator's own identity only.
    const person = resolveOwnerExecElevation({
      cfg: UNWRITTEN_CONFIG,
      agentId: "main",
      owner: resolveSessionOwnerIdentity({ sessionKey: "agent:main:telegram:direct:12345" }),
    });
    expect(person.defaults).toEqual({ enabled: true, allowed: false, defaultLevel: "off" });
  });

  it("does not open past a switched-off gate", () => {
    const off = resolveOwnerExecElevation({
      cfg: { ...UNWRITTEN_CONFIG, tools: { elevated: { enabled: false } } } as unknown as PlayerOneConfig,
      agentId: "main",
      owner: operator,
    });
    expect(off.defaults?.allowed).toBe(false);
    expect(off.decision).toContain("refused: enabled");
  });
});
