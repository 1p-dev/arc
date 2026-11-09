import { describe, expect, it } from "vitest";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { ResolvedRoute, RoutedRoute } from "../routing/router.js";
import { autoWorkRoutes, routedWorkKinds } from "./work-routes.js";

/**
 * Auto offers the decision model the kinds of work the operator routes with
 * an advanced rule on scope, and only those whose route, in the chat's own
 * context, is a rule other than the chat's own.
 */

const table: ModelRoutingConfig = {
  rules: [
    { id: "titles", when: [{ provider: "scope", value: "auto-title" }], use: { need: "cheap" } },
    { id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: ["openai-codex/gpt-6-sol"] } },
    {
      id: "think",
      when: [{ provider: "scope", op: "in", value: ["reasoning", "subagent"] }],
      use: { auto: true, models: ["anthropic/claude-opus-5-5"] },
    },
    { id: "off", enabled: false, when: [{ provider: "scope", value: "translate" }], use: { models: ["x/y"] } },
    { id: "regex", when: [{ provider: "scope", op: "matches", value: "vis.*" }], use: { models: ["x/y"] } },
  ],
};

function ruleRoute(ruleId: string): RoutedRoute {
  return {
    primary: { provider: "openai-codex", model: "gpt-6-sol" },
    fallbacks: [],
    source: "rule",
    matchedRuleId: ruleId,
  };
}

describe("routedWorkKinds", () => {
  it("names the work kinds enabled rules route by scope, and no run kind", () => {
    expect(routedWorkKinds(table)).toEqual(["coding", "reasoning"]);
  });
});

describe("autoWorkRoutes", () => {
  const routeFor = (scope: string): ResolvedRoute =>
    scope === "coding" ? ruleRoute("code") : scope === "reasoning" ? ruleRoute("think") : ruleRoute("x");

  it("offers each routed kind with the rule the router chose for it", () => {
    const routes = autoWorkRoutes({ table, routeFor });
    expect(routes.map((route) => [route.scope, route.ruleId])).toEqual([
      ["coding", "code"],
      ["reasoning", "think"],
    ]);
  });

  it("leaves out a kind whose route is the chat's own rule", () => {
    expect(autoWorkRoutes({ table, ownRuleId: "code", routeFor }).map((route) => route.scope)).toEqual(["reasoning"]);
  });

  it("leaves out a kind the router serves by anything but a rule", () => {
    const routes = autoWorkRoutes({
      table,
      routeFor: (scope) => (scope === "coding" ? { ...ruleRoute("code"), source: "capability" } : ruleRoute("think")),
    });
    expect(routes.map((route) => route.scope)).toEqual(["reasoning"]);
  });

  it("offers nothing to a run that already declares a kind of work, but sets a helper's scope aside", () => {
    expect(autoWorkRoutes({ table, ownScope: "coding", routeFor })).toEqual([]);
    expect(autoWorkRoutes({ table, ownScope: "subagent", routeFor })).toHaveLength(2);
  });
});
