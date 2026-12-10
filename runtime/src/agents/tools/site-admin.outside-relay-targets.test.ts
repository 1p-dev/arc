import { describe, expect, it } from "vitest";
import { applyAgentOp, applyConfigOp } from "./site-admin.js";

/**
 * Security invariant for T-1209 (#1160): `outsideRelayTargets` is allowed in the
 * boot-sweep canon (`agent-entry-canon.ts`, so provisioning never strips an
 * operator-configured block), but must NOT be writable through `site_admin`
 * (`update_agent` or `update_config`), so an agent with site_admin access cannot
 * widen its own or another agent's outside-turn relay allowlist.
 */
function configWith(...agents: Record<string, unknown>[]): Record<string, any> {
  return { agents: { default: "main", list: [{ id: "main", default: true }, ...agents] } };
}

describe("site_admin refuses writing outsideRelayTargets", () => {
  it("puts outsideRelayTargets (and dotted paths) in rejected and leaves the agent entry unchanged", () => {
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", {
      outsideRelayTargets: ["agent:main:subagent:a2a-lead"],
      "outsideRelayTargets.0": "agent:main:subagent:a2a-lead",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toEqual([]);
      expect(result.rejected).toEqual(["outsideRelayTargets", "outsideRelayTargets.0"]);
    }
    expect(config.agents.list.find((entry: any) => entry.id === "support").outsideRelayTargets).toBeUndefined();
  });

  it("rejects outsideRelayTargets even alongside an allowed field update", () => {
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", {
      thinkingDefault: "low",
      outsideRelayTargets: ["agent:ops:subagent:a2a-helper"],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toContain("thinkingDefault");
      expect(result.changed).not.toContain("outsideRelayTargets");
      expect(result.rejected).toEqual(["outsideRelayTargets"]);
    }
    const support = config.agents.list.find((entry: any) => entry.id === "support");
    expect(support.thinkingDefault).toBe("low");
    expect(support.outsideRelayTargets).toBeUndefined();
  });

  it("refuses writing agents.defaults.outsideRelayTargets through update_config", () => {
    const config = configWith({ id: "support" });
    const result = applyConfigOp(config, "agents", {
      defaults: { outsideRelayTargets: ["agent:main:subagent:a2a-lead"] },
    });

    expect(result.ok).toBe(false);
    expect(config.agents.defaults).toBeUndefined();
  });
});
