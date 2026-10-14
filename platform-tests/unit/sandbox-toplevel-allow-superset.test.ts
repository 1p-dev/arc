import { describe, expect, it } from "vitest";

import { resolveAgentTools } from "../../runtime/src/agents/registry/provision.js";

// Player One's construction pipeline INTERSECTS the top-level tools.allow
// (agentPolicy step) with the jail policy (sandbox step). If the jail floor
// is not a subset of the top-level allow, jail-only builtins (sandbox_search,
// sandbox_skills_load) are stripped at construction even though the invoke
// gate permits them -- the model never sees them. resolveAgentTools must
// keep the two lists consistent for sandboxed agents.

describe("resolveAgentTools (sandboxed)", () => {
  it("top-level allow is a superset of the jail allow", () => {
    const resolved = resolveAgentTools("jailbot", "worker", false, true);
    const topAllow = new Set(resolved.allow ?? []);
    for (const name of resolved.sandbox?.tools?.allow ?? []) {
      expect(topAllow.has(name), `jail-allowed '${name}' missing from top-level allow`).toBe(true);
    }
  });

  it("includes the jail-only builtins in the top-level allow", () => {
    const resolved = resolveAgentTools("jailbot", "worker", false, true);
    expect(resolved.allow).toContain("sandbox_search");
    expect(resolved.allow).toContain("sandbox_skills_load");
    // serve_file stays jail-denied even though the support group allows it.
    expect(resolved.sandbox?.tools?.deny).toContain("serve_file");
  });
});
