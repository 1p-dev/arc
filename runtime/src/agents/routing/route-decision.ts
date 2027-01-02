/**
 * Transparent "What decided this?" route decision metadata (D-1203; plan 02-availability-and-routing.md §2).
 *
 * Shared wire contract with the Chat Model Picker UI (`chat.activity`, `chat.history`, `routing.test`):
 * - `source`: `"session_pin" | "chat_route" | "rule" | "pool_strategy" | "default_list" | "auto" | "account_order"`
 * - `label`: concise human label naming which setting decided the model
 * - `effectiveModel`: exact `{ provider, model, label?, effort? }` that will run on the next turn
 *   (omitted ONLY when set to `Auto` before the first turn).
 */

import type { SessionEntry } from "../../config/sessions/types.js";
import { readModelRule } from "../../sessions/model-initiated-by.js";
import { DEFAULT_ACCOUNT_POOL_NAME } from "./pools-store.js";
import type { ResolvedRoute, RoutedRoute } from "./router.js";

export type RouteDecisionSource =
  | "session_pin"
  | "chat_route"
  | "rule"
  | "pool_strategy"
  | "default_list"
  | "auto"
  | "account_order";

export type RouteDecisionEffectiveModel = {
  provider: string;
  model: string;
  label?: string;
  effort?: string;
};

export type RouteDecision = {
  source: RouteDecisionSource;
  label: string;
  effectiveModel?: RouteDecisionEffectiveModel;
};

export type TemporaryFallbackNotice = {
  active: boolean;
  pinnedModel: string;
  fallbackModel: string;
  reason: string;
  retryAt?: number;
  /** True when the pinned plan model is no longer on this install (`plan_model_gone`). */
  pinGone?: true;
};

export type RepinNotice = {
  oldModel: string;
  newModel: string;
  reason: string;
  at: number;
  /** Only the picked account was cleared: the model is the same on both sides, and `reason` says it all. */
  accountOnly?: true;
  /** The chat keeps the choice it had, on another account: its pin still reads as chosen by whoever chose it. */
  keepsChoice?: true;
};

type RuleDescriptor = {
  id: string;
  when?: ReadonlyArray<{ provider: string }>;
  predicates?: ReadonlyArray<{ provider: string }>;
};

const AGENT_RULE_LABEL = "Agent model rule";

function describeRuleLabel(ruleId: string | undefined, rules: readonly RuleDescriptor[] | undefined): string {
  if (!ruleId) {
    return "Routing rule";
  }
  const rule = rules?.find((candidate) => candidate.id === ruleId);
  const preds = rule?.when ?? rule?.predicates;
  if (preds && preds.length === 1 && preds[0]?.provider === "agent") {
    return AGENT_RULE_LABEL;
  }
  const readable = rule?.id?.trim() || ruleId;
  return `Rule: ${readable}`;
}

/** Build `routeDecision` from a resolved route (for new/unpinned chats and routing.test). */
export function buildRouteDecisionFromRoute(params: {
  route: ResolvedRoute;
  rules?: readonly RuleDescriptor[];
  poolName?: string;
  modelLabel?: string;
  effort?: string;
  /** True when Auto has not yet chosen a model for the session (before first turn). */
  autoPendingFirstTurn?: boolean;
}): RouteDecision | undefined {
  const { route } = params;
  const poolName =
    params.poolName?.trim() ||
    (route.source !== "none" ? route.poolName?.trim() : undefined) ||
    DEFAULT_ACCOUNT_POOL_NAME;

  if (route.source === "none") {
    return undefined;
  }

  const effectiveModel: RouteDecisionEffectiveModel = {
    provider: route.primary.provider,
    model: route.primary.model,
    ...(params.modelLabel ? { label: params.modelLabel } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
  };

  if (route.autoPick) {
    return {
      source: "auto",
      label: `Auto (${poolName})`,
      ...(params.autoPendingFirstTurn ? {} : { effectiveModel }),
    };
  }

  const routed: RoutedRoute = route;
  switch (routed.source) {
    case "session":
      return { source: "chat_route", label: "Chat route", effectiveModel };
    case "rule":
      return {
        source: "rule",
        label: describeRuleLabel(routed.matchedRuleId, params.rules),
        effectiveModel,
      };
    case "pool_strategy":
      return {
        source: "pool_strategy",
        label: `${poolName} strategy`,
        effectiveModel,
      };
    case "default":
      return { source: "default_list", label: "Default model list", effectiveModel };
    case "platform":
      return { source: "account_order", label: `${poolName} order`, effectiveModel };
    case "activation":
      return { source: "chat_route", label: "Active route override", effectiveModel };
    case "need":
    case "capability":
      return { source: "default_list", label: "Default model list", effectiveModel };
  }
}

/** Build `routeDecision` for a session snapshot (`chat.activity` / `chat.history`). */
export function buildSessionRouteDecision(params: {
  entry: SessionEntry | undefined;
  route: ResolvedRoute | undefined;
  rules?: readonly RuleDescriptor[];
  poolName?: string;
  resolveModelLabel?: (provider: string, model: string) => string | undefined;
  effort?: string;
}): RouteDecision | undefined {
  const { entry, route } = params;
  const poolName =
    params.poolName?.trim() ||
    (route && route.source !== "none" ? route.poolName?.trim() : undefined) ||
    DEFAULT_ACCOUNT_POOL_NAME;
  const pinnedModel = entry?.modelOverride?.trim();
  const pinnedProvider = entry?.providerOverride?.trim();

  if (pinnedModel) {
    let provider = pinnedProvider;
    let model = pinnedModel;
    if (!provider) {
      const slash = pinnedModel.indexOf("/");
      if (slash > 0 && slash < pinnedModel.length - 1) {
        provider = pinnedModel.slice(0, slash).trim();
        model = pinnedModel.slice(slash + 1).trim();
      } else if (route && route.source !== "none") {
        provider = route.primary.provider;
      }
    }
    if (provider && model) {
      const atIdx = model.indexOf("@");
      const bareModel = atIdx > 0 ? model.slice(0, atIdx).trim() : model;
      const isSystemRepin =
        Boolean(entry?.repinNotice) &&
        // With only the account cleared, the model is still the one that was picked.
        !entry!.repinNotice!.accountOnly &&
        entry!.repinNotice!.keepsChoice !== true &&
        entry!.repinNotice!.newModel.trim().toLowerCase() === `${provider}/${bareModel}`.toLowerCase();
      if (!isSystemRepin) {
        const label = params.resolveModelLabel?.(provider, model);
        const effectiveModel: RouteDecisionEffectiveModel = {
          provider,
          model,
          ...(label ? { label } : {}),
          ...(params.effort ? { effort: params.effort } : {}),
        };
        if (entry?.modelInitiatedBy === "auto") {
          return { source: "auto", label: `Auto (${poolName})`, effectiveModel };
        }
        if (entry?.modelInitiatedBy === "agent") {
          return { source: "session_pin", label: "Pinned by agent", effectiveModel };
        }
        if (entry?.modelInitiatedBy === "rule") {
          const rule = readModelRule(entry.modelRule);
          const label = rule
            ? describeRuleLabel(rule.ruleId, [{ id: rule.ruleId, when: rule.when }])
            : AGENT_RULE_LABEL;
          return { source: "rule", label, effectiveModel };
        }
        return { source: "session_pin", label: "Pinned by you", effectiveModel };
      }
      if (!route || route.source === "none") {
        const label = params.resolveModelLabel?.(provider, bareModel);
        return {
          source: "default_list",
          label: "Default model list",
          effectiveModel: {
            provider,
            model: bareModel,
            ...(label ? { label } : {}),
            ...(params.effort ? { effort: params.effort } : {}),
          },
        };
      }
    }
  }

  // Explicit Auto requested on a new chat before its first turn chooses a model.
  if (entry?.autoModelPending === true && !entry.autoModelChoice) {
    return { source: "auto", label: `Auto (${poolName})` };
  }

  if (!route || route.source === "none") {
    return undefined;
  }

  const autoPendingFirstTurn = Boolean(route.autoPick && !entry?.autoModelChoice);
  const modelLabel = params.resolveModelLabel?.(route.primary.provider, route.primary.model);
  if (route.routeDecision) {
    const base = route.routeDecision;
    if (base.source === "auto" && autoPendingFirstTurn) {
      return { source: "auto", label: base.label };
    }
    return {
      source: base.source,
      label: base.label,
      effectiveModel: {
        provider: route.primary.provider,
        model: route.primary.model,
        ...(modelLabel
          ? { label: modelLabel }
          : base.effectiveModel?.label
            ? { label: base.effectiveModel.label }
            : {}),
        ...(params.effort
          ? { effort: params.effort }
          : base.effectiveModel?.effort
            ? { effort: base.effectiveModel.effort }
            : {}),
      },
    };
  }
  return buildRouteDecisionFromRoute({
    route,
    rules: params.rules,
    poolName,
    modelLabel,
    effort: params.effort,
    autoPendingFirstTurn,
  });
}

/** Resolve the wire `temporaryFallback` object from a session entry. */
export function resolveSessionTemporaryFallback(entry: SessionEntry | undefined): TemporaryFallbackNotice | undefined {
  if (!entry) {
    return undefined;
  }
  if (entry.temporaryFallback?.active) {
    return entry.temporaryFallback;
  }
  if (
    entry.fallbackNoticeSelectedModel &&
    entry.fallbackNoticeActiveModel &&
    entry.fallbackNoticeSelectedModel !== entry.fallbackNoticeActiveModel
  ) {
    return {
      active: true,
      pinnedModel: entry.fallbackNoticeSelectedModel,
      fallbackModel: entry.fallbackNoticeActiveModel,
      reason: entry.fallbackNoticeReason ?? "temporary_fallback",
    };
  }
  return undefined;
}
