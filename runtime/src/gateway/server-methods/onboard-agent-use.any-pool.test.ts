import { describe, expect, it, vi } from "vitest";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";

// Which Accounts rows carry "Let my agents use it": every sign-in a harness's sessions can reach through some pool,
// whatever pool holds it. A harness's own list leaves out another pool's sign-ins (D-1214), yet a session in that
// pool's project still walks them, and the pool still checks the switch there (`pool.ts`), so their rows keep it.

const asked = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("../harness-pool/list-store.js", () => ({
  readHarnessPoolList: (params: Record<string, unknown>) => {
    asked.push(params);
    return params.anyPool === true && params.harness === "claude" ? [{ profileId: "anthropic:g1" }] : [];
  },
}));

const { defaultOnboardAgentUseDeps, withAgentUse } = await import("./onboard-agent-use.js");

const store = {
  version: 1,
  profiles: { "anthropic:g1": { type: "oauth", provider: "anthropic", access: "t", refresh: "r", expires: 0 } },
} as unknown as AuthProfileStore;

describe("the rows that carry the agent-use switch", () => {
  it("include a sign-in another pool holds, read across every pool", () => {
    const deps = { ...defaultOnboardAgentUseDeps({}), store: () => store };
    const status: OnboardStatus = {
      hasCredentials: true,
      sources: [],
      providers: [{ id: "anthropic:g1", provider: "anthropic", source: "profile", providerSwitchedOff: false }],
    };

    const shown = withAgentUse(status, deps);

    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((params) => params.anyPool === true)).toBe(true);
    expect(shown.providers[0]).toHaveProperty("agentUse");
  });
});
