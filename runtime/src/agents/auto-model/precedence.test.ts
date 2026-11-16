import { describe, expect, it } from "vitest";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { RoutedRoute } from "../routing/router.js";
import { autoChoiceWords, autoRoutePlan } from "./precedence.js";

/**
 * The order Auto takes (Frank, 2026-11-16): the operator's route for the
 * kind of work a run declares serves it; a chat started on Auto overrides any
 * other route for that chat and is matched to the work routes in its one
 * call; a rule set to Auto pick is resolved in one step and never asks the
 * kind of work.
 */

const table: ModelRoutingConfig = {
  rules: [
    { id: "main-chain", when: [{ provider: "agent", value: "main" }], use: { models: ["openai/gpt-4.1-mini"] } },
    { id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: ["openai/gpt-5.2"] } },
    {
      id: "coder-auto",
      when: [{ provider: "agent", value: "coder" }],
      use: { auto: true, models: ["openai/gpt-5.2"] },
    },
    {
      id: "think-auto",
      when: [{ provider: "scope", value: "reasoning" }],
      use: { auto: true, models: ["openai/gpt-5.2"] },
    },
  ],
};

const ruleRoute = (ruleId: string, extra: Partial<RoutedRoute> = {}): RoutedRoute => ({
  primary: { provider: "openai", model: "gpt-5.2" },
  fallbacks: [],
  source: "rule",
  matchedRuleId: ruleId,
  ...extra,
});
const defaultRoute = (extra: Partial<RoutedRoute> = {}): RoutedRoute => ({
  primary: { provider: "openai", model: "gpt-4.1-mini" },
  fallbacks: [],
  source: "default",
  ...extra,
});

describe("autoRoutePlan, for a chat started on Auto", () => {
  it("lets the operator's route for the kind of work the run declares serve it, asking nothing", () => {
    expect(autoRoutePlan({ route: ruleRoute("code"), startedOnAuto: true, ownScope: "coding", table })).toEqual({
      kind: "route",
      ruleId: "code",
    });
  });

  it("lets the route for the declared kind of work choose among its own models when it is an Auto pick", () => {
    const route = defaultRoute({ autoPick: { models: ["openai/gpt-5.2"], ruleId: "think-auto" } });
    expect(autoRoutePlan({ route, startedOnAuto: true, ownScope: "reasoning", table })).toEqual({
      kind: "pick",
      ruleId: "think-auto",
      narrowTo: ["openai/gpt-5.2"],
    });
  });

  it("overrides the agent's own chain for that chat, and matches the work to the routes", () => {
    expect(autoRoutePlan({ route: ruleRoute("main-chain"), startedOnAuto: true, table })).toEqual({
      kind: "classify",
      narrowTo: [],
    });
    // A run that declares coding but meets the agent's chain first is not served by the coding route.
    expect(autoRoutePlan({ route: ruleRoute("main-chain"), startedOnAuto: true, ownScope: "coding", table }).kind).toBe(
      "classify",
    );
  });

  it("overrides a rule set to Auto pick too: the chat's own pick is Auto itself", () => {
    const route = ruleRoute("coder-auto", { autoPick: { models: ["openai/gpt-5.2"], ruleId: "coder-auto" } });
    expect(autoRoutePlan({ route, startedOnAuto: true, table })).toEqual({ kind: "classify", narrowTo: [] });
  });

  it("keeps the Default order's Auto pick models as the choice", () => {
    const route = defaultRoute({ autoPick: { models: ["openai/gpt-4.1-mini", "openai/gpt-5.2"] } });
    expect(autoRoutePlan({ route, startedOnAuto: true, table })).toEqual({
      kind: "classify",
      narrowTo: ["openai/gpt-4.1-mini", "openai/gpt-5.2"],
    });
  });
});

// Frank (2026-11-16): an agent's Auto start never overrides the operator's rule. Only the operator's own Auto, from
// the picker, is a pick for that chat that overrides the route it showed.
describe("autoRoutePlan, for a chat an agent started on Auto", () => {
  const agentStart = { startedOnAuto: true, startedBy: "agent" as const, table };

  it("lets any rule of the operator's that matches serve it, the agent's own chain included", () => {
    expect(autoRoutePlan({ route: ruleRoute("main-chain"), ...agentStart })).toEqual({
      kind: "rule",
      ruleId: "main-chain",
    });
  });

  it("keeps the route for the kind of work the run declares as before", () => {
    expect(autoRoutePlan({ route: ruleRoute("code"), ...agentStart, ownScope: "coding" })).toEqual({
      kind: "route",
      ruleId: "code",
    });
  });

  it("lets a rule set to Auto pick choose among its own models", () => {
    const route = ruleRoute("coder-auto", { autoPick: { models: ["openai/gpt-5.2"], ruleId: "coder-auto" } });
    expect(autoRoutePlan({ route, ...agentStart })).toEqual({
      kind: "pick",
      ruleId: "coder-auto",
      narrowTo: ["openai/gpt-5.2"],
    });
  });

  it("asks Auto only where no rule matched", () => {
    expect(autoRoutePlan({ route: defaultRoute(), ...agentStart })).toEqual({ kind: "classify", narrowTo: [] });
  });
});

describe("autoRoutePlan, for a chat routed to an Auto pick", () => {
  it("resolves a rule set to Auto pick in one step, among its own models, and never asks the kind of work", () => {
    const route = ruleRoute("coder-auto", { autoPick: { models: ["openai/gpt-5.2"], ruleId: "coder-auto" } });
    expect(autoRoutePlan({ route, startedOnAuto: false, table })).toEqual({
      kind: "pick",
      ruleId: "coder-auto",
      narrowTo: ["openai/gpt-5.2"],
    });
  });

  it("resolves a rule set to Auto pick with no models among every model, once", () => {
    const route = defaultRoute({ autoPick: { models: [], ruleId: "coder-auto" } });
    expect(autoRoutePlan({ route, startedOnAuto: false, table })).toEqual({
      kind: "pick",
      ruleId: "coder-auto",
      narrowTo: [],
    });
  });

  it("treats the Default order set to Auto pick as top-level Auto", () => {
    const route = defaultRoute({ autoPick: { models: ["openai/gpt-5.2"] } });
    expect(autoRoutePlan({ route, startedOnAuto: false, table })).toEqual({
      kind: "classify",
      narrowTo: ["openai/gpt-5.2"],
    });
  });
});

describe("autoChoiceWords", () => {
  it("says what Auto chose for the chat, and by which route", () => {
    expect(autoChoiceWords({ via: "classified", model: "openai/gpt-5.2", route: "coding" })).toBe(
      "Auto chose openai/gpt-5.2 for this chat (route: coding)",
    );
    expect(autoChoiceWords({ via: "auto", model: "anthropic/claude-opus-5-5" })).toBe(
      "Auto chose anthropic/claude-opus-5-5 for this chat",
    );
  });

  it("says nothing for a chat Auto has not decided for", () => {
    expect(autoChoiceWords(undefined)).toBeUndefined();
    expect(autoChoiceWords({ via: "auto" })).toBeUndefined();
  });
});
