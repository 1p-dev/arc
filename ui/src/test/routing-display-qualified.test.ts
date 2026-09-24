/**
 * #573, the producer half. The agents monitor shows each agent a model taken
 * from the first entry of its routing list. A qualified entry shows as
 * written; a bare one shows as written too, because the runtime reads a bare
 * id through the model catalogue, which the UI cannot see, and no longer
 * against a provider written in code.
 */
import { describe, expect, it } from "vitest";
import { qualifyRoutingModel, resolveAgentDisplayModel } from "@/gateway/routingDisplay";
import type { RoutingTable } from "@/gateway/routing";

function tableWith(agentModels: string[], defaultModels: string[] = []): RoutingTable {
  return {
    rules: [
      {
        id: "agent-rule",
        when: [{ provider: "agent", op: "eq", value: "worker-1" } as never],
        use: { models: agentModels },
      },
    ],
    default: { models: defaultModels },
  };
}

// Entries are fixture names: this is about spelling, not about any model.
describe("resolveAgentDisplayModel shows an entry as the operator wrote it", () => {
  it("shows a bare routing entry bare, guessing no provider", () => {
    expect(resolveAgentDisplayModel(tableWith(["fixture-model"]), "worker-1")).toBe("fixture-model");
  });

  it("passes a provider-qualified entry through untouched", () => {
    expect(resolveAgentDisplayModel(tableWith(["fixture-provider/fixture-model"]), "worker-1")).toBe(
      "fixture-provider/fixture-model",
    );
  });

  it("falls back to the table default when the agent has no rule", () => {
    expect(resolveAgentDisplayModel(tableWith([], ["fixture-default"]), "someone-else")).toBe("fixture-default");
  });

  it("still returns nothing when neither the agent nor the default names a model", () => {
    expect(resolveAgentDisplayModel(tableWith([]), "worker-1")).toBeUndefined();
  });
});

describe("qualifyRoutingModel", () => {
  it("trims, and invents nothing: no provider for a bare id, no repair for a malformed one", () => {
    expect(qualifyRoutingModel("")).toBe("");
    expect(qualifyRoutingModel("   ")).toBe("");
    expect(qualifyRoutingModel(" fixture-model ")).toBe("fixture-model");
    expect(qualifyRoutingModel("fixture-provider/")).toBe("fixture-provider/");
    expect(qualifyRoutingModel("/fixture-model")).toBe("/fixture-model");
  });
});
