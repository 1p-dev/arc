/**
 * `remote_send` is built for a SANDBOXED agent and for nobody else, under the
 * name the jail floor carries. Which of that agent's turns are offered it is
 * the turn's tool list (`tools/policy/open-turn-tools.test.ts` for the
 * decision, `a2a/conversation/hosted-turn.test.ts` for which chat is which).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const principal = vi.hoisted(() => ({ jailed: new Set<string>() }));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: (agentId: string | null | undefined) => principal.jailed.has(agentId ?? ""),
}));

import { createPlayerOneTools } from "./player-one-tools.js";
import { JAIL_FLOOR, isWithinJailCeiling } from "./sandbox/jail-floor.js";
import { SANDBOX_BUILTINS } from "./tools/policy/agent-groups-access.js";

afterEach(() => {
  principal.jailed.clear();
});

const names = (sessionKey: string, options: { sandboxed?: boolean } = {}) =>
  createPlayerOneTools({ agentSessionKey: sessionKey, ...options }).map((tool) => tool.name);

describe("remote_send registration", () => {
  it("is built for a jailed agent, unprefixed, whether or not the run says sandboxed", () => {
    principal.jailed.add("shopbot");
    // The gateway's tools/invoke builds without the sandboxed flag, so the
    // gate is the agent's own registration, as for call_say.
    expect(names("agent:shopbot:a2a:0123456789abcdef", { sandboxed: true })).toContain("remote_send");
    expect(names("agent:shopbot:a2a:0123456789abcdef")).toContain("remote_send");
    expect(names("agent:shopbot:main")).not.toContain("oc_remote_send");
  });

  it("is never built for an ordinary agent, which sends with teammate", () => {
    principal.jailed.add("shopbot");
    const ordinary = names("agent:advisor:a2a:0123456789abcdef");
    expect(ordinary).not.toContain("remote_send");
    expect(ordinary).not.toContain("oc_remote_send");
    expect(ordinary).toContain("teammate");
  });
});

// `teammate_send`, the send-only form a coding agent holds in teammate's
// place, is built beside it for every run, as teammate is; which agent keeps
// it is its tool policy's to say (`tools/teammate-send-tool.ts`).
describe("teammate_send registration", () => {
  it("is built beside teammate under its own unprefixed name", () => {
    const ordinary = names("agent:coder:main");
    expect(ordinary).toContain("teammate");
    expect(ordinary).toContain("teammate_send");
    expect(ordinary).not.toContain("oc_teammate_send");
    expect(ordinary.filter((name) => name === "teammate_send")).toHaveLength(1);
  });

  it("is not on the jail floor, any more than teammate is", () => {
    expect(SANDBOX_BUILTINS).not.toContain("teammate_send");
    expect(JAIL_FLOOR.has("teammate_send")).toBe(false);
  });
});

describe("remote_send on the sandbox allowlist", () => {
  it("is on the authoritative floor and its invoke-gate mirror", () => {
    expect(SANDBOX_BUILTINS).toContain("remote_send");
    expect(JAIL_FLOOR.has("remote_send")).toBe(true);
    expect(isWithinJailCeiling("jailbot", "remote_send")).toBe(true);
  });

  it("does not carry teammate in with it", () => {
    expect(SANDBOX_BUILTINS).not.toContain("teammate");
    expect(JAIL_FLOOR.has("teammate")).toBe(false);
  });
});
