import { describe, expect, it } from "vitest";
import { SANDBOX_BUILTINS } from "player-one/plugin-sdk/tool-policy";
import { resolveAgentTools } from "../../runtime/src/agents/registry/provision.js";

/**
 * The floor is a constant; what a real agent gets is MATERIALISED from it by
 * `resolveAgentTools`. The other tests pin the constant, which does not prove
 * the two agree -- and every sandbox bug hit today was of exactly that shape:
 * the definition was right and the thing built from it had drifted. The
 * `--name` flag mismatch that broke creation outright lived in the same gap.
 *
 * So assert the materialisation, not just the source of it.
 */
describe("a provisioned sandboxed agent gets exactly the jail floor", () => {
  // "support" is a tool GROUP, not a role -- AgentRole is worker | coordinator
  // | engram | passthrough. It typechecked as nothing because the isSandbox
  // branch returns before any role check and pins the group itself, so this
  // was passing a value the product cannot produce into a parameter this path
  // never reads. Pass a real role; the sandbox pin is what is under test.
  const provision = () => resolveAgentTools("probe-agent", "worker", false, true);

  it("allows the floor and nothing beyond it", () => {
    const jail = provision().sandbox?.tools?.allow ?? [];
    expect(jail.toSorted()).toEqual([...SANDBOX_BUILTINS].toSorted());
  });

  it("cannot write memory", () => {
    const tools = provision();
    expect(tools.sandbox?.tools?.allow ?? []).not.toContain("save_memory");
    // Denied as well as absent, so the intent is legible in the agent's config.
    expect(tools.sandbox?.tools?.deny ?? []).toContain("save_memory");
  });

  it("keeps the known escapes denied", () => {
    const deny = provision().sandbox?.tools?.deny ?? [];
    for (const escape of ["serve_file", "process", "skills_load", "oc_resource_status"]) {
      expect(deny, `${escape} must be denied on a provisioned agent`).toContain(escape);
    }
  });

  it("unions the jail floor into the exclusive top-level allow", () => {
    // runtime INTERSECTS the top-level allow with the jail policy at
    // construction, so a floor name missing from the top level is stripped even
    // though the invoke gate would permit it. That is why `sandbox_search` and
    // friends are unioned up. If this stops holding, jailed agents silently
    // lose their own tools -- the 2026-07 advertisement bug.
    const tools = provision();
    for (const name of SANDBOX_BUILTINS) {
      expect(tools.allow ?? [], `${name} must survive construction`).toContain(name);
    }
  });

  it("gives a NON-sandboxed agent a different, wider surface", () => {
    // Guard the guard: if `isSandbox` stopped being honoured, every assertion
    // above would still pass against whatever both branches returned.
    // Same role as the sandboxed call above, so the only difference between
    // them is `isSandbox`. That is what makes this a guard on the pin rather
    // than on the role.
    const ordinary = resolveAgentTools("probe-agent", "worker", false, false);
    expect(ordinary.sandbox?.tools?.allow ?? []).not.toEqual([...SANDBOX_BUILTINS].toSorted());
  });
});
