import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutingRule } from "../../config/types.model-routing.js";

// The limit option lives on the routing rule for scope `harness:<name>`, found the way the router finds the harness's
// model: by the rule its resolution matches. The router and the table are doubled; what is pinned is the lookup.

const router = vi.hoisted(() => ({ resolveRoute: vi.fn(), rules: [] as RoutingRule[] }));

vi.mock("../../agents/routing/router.js", () => ({ resolveRoute: router.resolveRoute }));
vi.mock("../../agents/routing/store.js", () => ({ readRoutingTable: () => ({ rules: router.rules }) }));

const scoped = (name: string, onLimit?: "fallover" | "wait"): RoutingRule => ({
  id: `harness-${name}`,
  when: [{ provider: "scope", value: `harness:${name}` }],
  use: { models: ["anthropic/claude-opus-5-5"] },
  ...(onLimit ? { onLimit } : {}),
});

beforeEach(() => {
  router.rules = [];
  router.resolveRoute.mockReset();
  router.resolveRoute.mockImplementation(({ context }: { context: { scope: string } }) => {
    const rule = router.rules.find((candidate) => candidate.when[0]?.value === context.scope);
    return rule ? { source: "rule", matchedRuleId: rule.id, primary: {} } : { source: "default", primary: {} };
  });
});

describe("what a harness's routing does at a limit", () => {
  it("reads the option off the rule for the harness's own scope", async () => {
    router.rules = [scoped("claude", "wait"), scoped("codex", "fallover")];
    const { readHarnessOnLimit } = await import("./limit-option.js");
    expect(readHarnessOnLimit("claude")).toBe("wait");
    expect(readHarnessOnLimit("codex")).toBe("fallover");
    expect(router.resolveRoute).toHaveBeenCalledWith(expect.objectContaining({ context: { scope: "harness:claude" } }));
  });

  it("reads the option off the rule that names the harness's scope when the router passes the rule over", async () => {
    // None of the rule's models can serve just now, so the router resolved a lower tier: the moment a limit is met.
    router.resolveRoute.mockReturnValue({ source: "default", primary: {} });
    router.rules = [{ ...scoped("codex", "wait"), enabled: false }, scoped("claude", "wait")];
    const { readHarnessOnLimit } = await import("./limit-option.js");
    expect(readHarnessOnLimit("claude")).toBe("wait");
    // A rule the operator turned off carries nothing.
    expect(readHarnessOnLimit("codex")).toBe("fallover");
  });

  it("falls over by default: no rule, a rule with no option, no harness, or a store that cannot be read", async () => {
    const { readHarnessOnLimit } = await import("./limit-option.js");
    expect(readHarnessOnLimit("claude")).toBe("fallover");
    router.rules = [scoped("claude")];
    expect(readHarnessOnLimit("claude")).toBe("fallover");
    expect(readHarnessOnLimit(undefined)).toBe("fallover");
    router.resolveRoute.mockImplementation(() => {
      throw new Error("routing store unavailable");
    });
    expect(readHarnessOnLimit("claude")).toBe("fallover");
  });
});
