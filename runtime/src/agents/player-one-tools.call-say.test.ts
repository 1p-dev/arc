/**
 * `call_say` reaches an agent through the harness tool bridge, and reaches a
 * SANDBOXED agent because the jail floor names it. Both halves are pinned here:
 * the registration keeps the exact name the allowlist carries, and the two
 * lists that gate a jailed caller both hold it.
 */
import { describe, expect, it } from "vitest";
import { createPlayerOneTools } from "./player-one-tools.js";
import { JAIL_FLOOR, isWithinJailCeiling } from "./sandbox/jail-floor.js";
import { SANDBOX_BUILTINS } from "./tools/policy/agent-groups-access.js";

describe("call_say registration", () => {
  it("is registered under the name the allowlists use, never oc_-prefixed", () => {
    const names = createPlayerOneTools({ agentSessionKey: "agent:main:test" }).map((tool) => tool.name);

    expect(names).toContain("call_say");
    expect(names).not.toContain("oc_call_say");
  });

  it("is built for a sandboxed run too, so the invoke path can dispatch it", () => {
    // The gateway's tools/invoke builds the list without the sandboxed flag.
    // If registration were gated on it, a jailed agent would be shown the tool
    // on its turn and get a 404 when it called.
    const sandboxed = createPlayerOneTools({ agentSessionKey: "agent:support:test", sandboxed: true }).map(
      (t) => t.name,
    );
    const plain = createPlayerOneTools({ agentSessionKey: "agent:support:test" }).map((t) => t.name);

    expect(sandboxed).toContain("call_say");
    expect(plain).toContain("call_say");
  });

  it("excludes passthrough and Engram, as phone_line does", () => {
    const passthrough = createPlayerOneTools({ agentSessionKey: "agent:passthrough:test" }).map((tool) => tool.name);
    const engram = createPlayerOneTools({ agentSessionKey: "agent:engram:test" }).map((tool) => tool.name);

    expect(passthrough).not.toContain("call_say");
    expect(engram).not.toContain("call_say");
  });

  it("takes exactly text and end, so nothing about a call is addressable", () => {
    const tool = createPlayerOneTools({ agentSessionKey: "agent:support:test" }).find((t) => t.name === "call_say");
    if (!tool) {
      throw new Error("call_say is not registered for a voice-capable agent");
    }
    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties;

    expect(Object.keys(properties)).toEqual(["text", "end"]);
  });
});

describe("call_say on the sandbox allowlist", () => {
  it("is on the authoritative floor and its invoke-gate mirror", () => {
    expect(SANDBOX_BUILTINS).toContain("call_say");
    expect(JAIL_FLOOR.has("call_say")).toBe(true);
    expect(isWithinJailCeiling("jailbot", "call_say")).toBe(true);
  });

  it("does not carry phone_line in with it", () => {
    // The voice reply is the whole grant. Registering, updating or removing a
    // line, preparing an outbound call, or naming a control action are the
    // owner's, and a jailed agent reaches none of them.
    expect(SANDBOX_BUILTINS).not.toContain("phone_line");
    expect(isWithinJailCeiling("jailbot", "phone_line")).toBe(false);
  });
});
