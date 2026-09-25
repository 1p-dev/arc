/**
 * A route by need (`{ need: "fast" | "cheap" }`) names no model: the runtime
 * answers it from the catalogue and the connected providers on every call. The
 * UI therefore lists no models for it, as for a capability route, and never
 * reads it as an empty chain it could show or write back.
 */
import { describe, expect, it } from "vitest";
import type { RoutingTable } from "@/gateway/routing";
import { catalogueRouteLabel, listRefModels, resolveAgentDisplayModel } from "@/gateway/routingDisplay";

const table: RoutingTable = {
  rules: [{ id: "agent-rule", when: [{ provider: "agent", value: "worker-1" }], use: { need: "fast" } }],
  default: { need: "cheap" },
};

describe("a route by need in the UI", () => {
  it("lists no models, as a capability route does", () => {
    expect(listRefModels(table, { need: "fast" })).toEqual([]);
    expect(listRefModels(table, table.default)).toEqual([]);
  });

  it("gives an agent routed by need no display model to guess", () => {
    expect(resolveAgentDisplayModel(table, "worker-1")).toBeUndefined();
  });
});

describe("naming a route that names no model", () => {
  it("names a pick by need and a role, so the rules list does not show them as empty", () => {
    expect(catalogueRouteLabel({ need: "cheap" })).toBe("Cheap pick");
    expect(catalogueRouteLabel({ need: "fast" })).toBe("Fast pick");
    expect(catalogueRouteLabel({ role: "coding" })).toBe("Role: coding");
    expect(catalogueRouteLabel({ role: "coding", provider: "fixture-provider" })).toBe("Role: coding on fixture-provider");
  });

  it("names nothing for a chain of models or a named list", () => {
    expect(catalogueRouteLabel({ models: [] })).toBeUndefined();
    expect(catalogueRouteLabel({ list: "main" })).toBeUndefined();
    expect(catalogueRouteLabel(undefined)).toBeUndefined();
  });
});
