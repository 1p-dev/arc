import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { partitionBindingsForDeletedAgent } from "../../easyclaw/src/config/bindings.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8");

/**
 * The defect this guards is not "the filter is wrong" -- the CLI's filter was
 * always right. It is that the OTHER delete path never called it.
 *
 * `agent_delete` describes itself as "the ONLY sanctioned delete path -- never
 * edit openclaw.json by hand", and until 2026-08-19 its teardown's sole config
 * write was `list.splice(entryIndex, 1)` on `agents.list`. Bindings and delivery
 * pins survived, and an agent recreated under the same id inherited them. Every
 * unit test of the filter passed throughout, because none of them crossed the
 * seam. So this test asserts the WIRING.
 */
describe("both delete paths share one binding rule", () => {
  it("the plugin teardown calls the shared partition", () => {
    // Moved into the gateway in plugin-migration chunk 13. The guard follows
    // the code, and reads it from disk -- so the path is load-bearing: point it
    // at a file that no longer exists and this passes for the wrong reason.
    const core = read("easyclaw/src/agents/registry/delete.ts");
    expect(
      core.includes("partitionBindingsForDeletedAgent"),
      "the teardown must clear bindings through the shared rule, not its own filter",
    ).toBe(true);
    // Imported, not copied. A local reimplementation would pass the line above
    // while reintroducing the divergence. Gateway code imports the module
    // directly now rather than through the config-runtime seam.
    expect(core).toMatch(/from "\.\.\/\.\.\/config\/bindings\.js"/);
    expect(core).toContain("fresh.bindings =");
  });

  it("the CLI prune calls the same shared partition", () => {
    const cli = read("easyclaw/src/commands/agents.config.ts");
    expect(cli).toContain("partitionBindingsForDeletedAgent");
    // The old inline filter must be gone, or the two can drift again.
    expect(cli).not.toContain("isDeliveryBinding(binding)");
  });

  it("is exported through the SDK seam the plugin can reach", () => {
    const sdk = read("easyclaw/src/plugin-sdk/config-runtime.ts");
    expect(sdk).toContain("partitionBindingsForDeletedAgent");
    const dts = read("plugin/src/types/openclaw-plugin-sdk.d.ts");
    expect(dts).toContain("partitionBindingsForDeletedAgent");
  });

  it("the tool's preview names real routes instead of the string 'binding'", () => {
    const tool = read("easyclaw/src/agents/tools/agent-delete-tool.ts");
    expect(tool).toContain("partitionBindingsForDeletedAgent");
    // The old shape read b.channel / b.scope against {agentId, match:{...}},
    // so every field was undefined and it printed the literal fallback.
    expect(tool).not.toContain("b?.scope?.kind");
    expect(tool).toContain("delivery_pins_removed");
  });

  it("counts the kinds separately so a total cannot hide one", () => {
    const cli = read("easyclaw/src/commands/agents.config.ts");
    expect(cli).toContain("removedPins");
    // Not derived from a length difference, which is what merged them before.
    expect(cli).not.toContain("bindings.length - filteredBindings.length");
  });

  it("and the rule itself still does the right thing", () => {
    // Wiring plus behaviour, so a green suite means the seam AND the logic.
    const result = partitionBindingsForDeletedAgent(
      [
        { type: "route", agentId: "doomed", match: { channel: "telegram" } },
        { type: "delivery", sessionKey: "agent:doomed:main", destination: { channel: "telegram", to: "1" } },
        { type: "delivery", sessionKey: "agent:other:main", destination: { channel: "telegram", to: "2" } },
      ] as never,
      "doomed",
    );
    expect(result.removedRoutes).toHaveLength(1);
    expect(result.removedPins).toHaveLength(1);
    expect(result.kept).toHaveLength(1);
  });
});
