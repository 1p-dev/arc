import { describe, expect, it } from "vitest";
import type { AvailabilityVerdict } from "../../canon/availability-verdict.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveKindOrder } from "./kind-resolver.js";
import {
  buildRouteDecisionFromRoute,
  buildSessionRouteDecision,
  resolveSessionTemporaryFallback,
} from "./route-decision.js";
import type { RoutedRoute } from "./router.js";

function route(overrides: Partial<RoutedRoute>): RoutedRoute {
  return {
    primary: { provider: "anthropic", model: "claude-opus-5-5" },
    fallbacks: [],
    source: "default",
    ...overrides,
  };
}

describe("routeDecision wire contract", () => {
  it("reports effectiveModel and label on new chats for default list, rules, pool strategy, and pool account order", () => {
    expect(
      buildRouteDecisionFromRoute({
        route: route({ source: "default" }),
        modelLabel: "Claude Opus 5.5",
        effort: "high",
      }),
    ).toEqual({
      source: "default_list",
      label: "Default model list",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        effort: "high",
      },
    });

    expect(
      buildRouteDecisionFromRoute({
        route: route({ source: "pool_strategy", poolId: "studio", poolName: "Studio Pool" }),
      }),
    ).toEqual({
      source: "pool_strategy",
      label: "Studio Pool strategy",
      effectiveModel: { provider: "anthropic", model: "claude-opus-5-5" },
    });

    expect(
      buildRouteDecisionFromRoute({
        route: route({ source: "platform", poolId: "default", poolName: "Default Pool" }),
      }),
    ).toEqual({
      source: "account_order",
      label: "Default Pool order",
      effectiveModel: { provider: "anthropic", model: "claude-opus-5-5" },
    });

    expect(
      buildRouteDecisionFromRoute({
        route: route({ source: "rule", matchedRuleId: "lead-chats" }),
        rules: [{ id: "lead-chats", when: [{ provider: "surface" }] }],
      }),
    ).toEqual({
      source: "rule",
      label: "Rule: lead-chats",
      effectiveModel: { provider: "anthropic", model: "claude-opus-5-5" },
    });
  });

  it("omits effectiveModel ONLY when Auto has not yet chosen before the first turn", () => {
    const autoRoute = route({
      source: "default",
      autoPick: { models: [] },
      poolName: "Studio Pool",
    });
    const beforeFirstTurn = buildSessionRouteDecision({
      entry: undefined,
      route: autoRoute,
    });
    expect(beforeFirstTurn).toEqual({
      source: "auto",
      label: "Auto (Studio Pool)",
    });
    expect(beforeFirstTurn?.effectiveModel).toBeUndefined();

    const afterFirstTurn = buildSessionRouteDecision({
      entry: {
        sessionId: "s1",
        updatedAt: 1,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        modelInitiatedBy: "auto",
      } as SessionEntry,
      route: autoRoute,
    });
    expect(afterFirstTurn).toEqual({
      source: "auto",
      label: "Auto (Studio Pool)",
      effectiveModel: { provider: "anthropic", model: "claude-opus-5-5" },
    });
  });

  it("reports session_pin for operator and agent pins and resolves temporaryFallback", () => {
    const decision = buildSessionRouteDecision({
      entry: {
        sessionId: "s2",
        updatedAt: 1,
        providerOverride: "openai",
        modelOverride: "gpt-6-sol",
      } as SessionEntry,
      route: route({ source: "default" }),
      resolveModelLabel: () => "GPT-6 Sol",
      effort: "medium",
    });
    expect(decision).toEqual({
      source: "session_pin",
      label: "Pinned by you",
      effectiveModel: {
        provider: "openai",
        model: "gpt-6-sol",
        label: "GPT-6 Sol",
        effort: "medium",
      },
    });

    const tf = resolveSessionTemporaryFallback({
      sessionId: "s2",
      updatedAt: 1,
      temporaryFallback: {
        active: true,
        pinnedModel: "anthropic/claude-opus-5-5",
        fallbackModel: "openai-codex/gpt-6-sol",
        reason: "cooldown_account_model",
        retryAt: 123456,
      },
    } as SessionEntry);
    expect(tf).toEqual({
      active: true,
      pinnedModel: "anthropic/claude-opus-5-5",
      fallbackModel: "openai-codex/gpt-6-sol",
      reason: "cooldown_account_model",
      retryAt: 123456,
    });
  });

  it("names the rule, not the person, for a model a harness start took from a routing entry", () => {
    const decide = (extra: Partial<SessionEntry>) =>
      buildSessionRouteDecision({
        entry: {
          sessionId: "s3",
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-5-6",
          modelInitiatedBy: "rule",
          ...extra,
        } as SessionEntry,
        route: route({ source: "default" }),
      });
    const effectiveModel = { provider: "anthropic", model: "claude-sonnet-5-6" };
    expect(decide({ modelRule: { ruleId: "coding", when: [{ provider: "scope", value: "coding" }] } })).toEqual({
      source: "rule",
      label: "Rule: coding",
      effectiveModel,
    });
    expect(decide({})).toEqual({ source: "rule", label: "Agent model rule", effectiveModel });
    expect(decide({ modelRule: { ruleId: "x" } as never })).toMatchObject({ label: "Agent model rule" });
  });

  it("still labels the model as picked when only the chat's account was cleared", () => {
    const decision = buildSessionRouteDecision({
      entry: {
        sessionId: "s-account-only",
        updatedAt: 1,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        repinNotice: {
          oldModel: "anthropic/claude-opus-5-5",
          newModel: "anthropic/claude-opus-5-5",
          reason: "The picked account can't be used",
          at: 1,
          accountOnly: true,
        },
      } as SessionEntry,
      route: route({}),
    });
    expect(decision).toMatchObject({ source: "session_pin", label: "Pinned by you" });
  });

  it("does not label a system repin onto the route default as an operator session_pin", () => {
    const decision = buildSessionRouteDecision({
      entry: {
        sessionId: "s3",
        updatedAt: 1,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        repinNotice: {
          oldModel: "anthropic/claude-fable-5-2",
          newModel: "anthropic/claude-opus-5-5",
          reason: "Not in pool",
          at: 1,
        },
      } as SessionEntry,
      route: route({
        source: "rule",
        matchedRuleId: "agent-manager",
        routeDecision: {
          source: "rule",
          label: "Agent model rule",
          effectiveModel: { provider: "anthropic", model: "claude-opus-5-5", label: "Claude Opus 5.5" },
        },
      }),
      resolveModelLabel: () => "Claude Opus 5.5",
      effort: "high",
    });
    expect(decision).toEqual({
      source: "rule",
      label: "Agent model rule",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        effort: "high",
      },
    });
  });
});

describe("kind-resolver pool accountOrder and availability verdicts", () => {
  it("derives provider tie-break order from active pool accountOrder and drops rows disabled by availability verdict", () => {
    const disabledInPool: AvailabilityVerdict = {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "disabled_capability_for_pool",
      explanation: "Image generation is disabled in Studio Pool.",
      readyProfiles: [],
      accounts: [],
    };
    const order = resolveKindOrder({
      kind: "image-generation",
      rows: [
        { key: "openai/gpt-image-2", provider: "openai", tier: 0 },
        { key: "google/imagen-4", provider: "google", tier: 0 },
      ],
      stored: { routable: [], notRoutable: [] },
      facts: {
        providerOrder: ["openai", "google"],
        // Active pool puts google first (via adapter or direct) ahead of openai.
        poolAccountOrder: ["google:via:cliproxy:g1", "openai:default"],
        availability: (row) => (row.provider === "openai" ? disabledInPool : undefined),
      },
    });

    expect(order.candidates.map((row) => row.key)).toEqual(["google/imagen-4"]);
    expect(order.passedOver).toContainEqual(
      expect.objectContaining({
        row: expect.objectContaining({ key: "openai/gpt-image-2" }),
        drop: "provider_unavailable",
        detail: "Image generation is disabled in Studio Pool.",
      }),
    );
  });
});
