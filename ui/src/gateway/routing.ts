import { useCallback, useContext, useMemo } from "react";
import {
  parsePoolContext,
  type ActivePoolInfo,
  type ActivePoolSource,
  type ProjectPoolPolicy,
} from "@/gateway/poolContext";
import { GatewayContext } from "@/gateway/store";
import { askedAccountsParam, type CoveredAccount } from "@/lib/coveredAccounts";
import { findAgentRule } from "./routingDisplay";
export {
  catalogueRouteLabel,
  findAgentRule,
  listRefModels,
  resolveAgentDisplayModel,
} from "./routingDisplay";

// Model Router client API. Routing data lives in the runtime's SQLite store
// (not 1p.json), so reads/writes go through the routing.* RPCs -- no
// config.patch, no runtime restart, changes apply on the next message.

export type RoutingPredicate = {
  provider: string;
  op?: "eq" | "in" | "matches";
  value: string | string[];
};

/**
 * A route's target, as the runtime's routing store holds it
 * (runtime/src/config/types.model-routing.ts). `{ role }` and `{ need }` name no
 * model: the runtime resolves them against the catalogue (a role's graded rows;
 * a need's pick among the connected providers, on every call).
 */
export type RoutingListRef =
  | { list: string }
  | { models: string[] }
  | { role: string; provider?: string }
  | { need: "fast" | "cheap" }
  /** Auto pick: a chat this route serves asks the decision model for its model
   *  once (runtime agents/auto-model); listed models narrow the choice. */
  | { auto: true; models?: string[] };

export type RoutingRule = {
  id: string;
  enabled?: boolean;
  when: RoutingPredicate[];
  role?: string;
  use: RoutingListRef;
  /** A harness rule's choice at an account's limit (runtime `RoutingOnLimit`): `fallover` (default) or `wait`. */
  onLimit?: "fallover" | "wait";
};

export type RoutingTable = {
  lists?: Record<string, { label?: string; models: string[] }>;
  rules?: RoutingRule[];
  default?: RoutingListRef;
  /** Provider priority for the implicit default (no chains configured). */
  providerOrder?: string[];
  /** The operator's own guidance for Auto, read with every Auto pick. */
  autoNote?: string;
  migratedFrom?: string;
};

export type RoutingDiagnostic = {
  severity: "error" | "warning";
  code: string;
  message: string;
  ruleId?: string;
  ruleIndex?: number;
  predicateIndex?: number;
  relatedRuleId?: string;
  relatedRuleIndex?: number;
};

/** A configured chain entry the router's compiler skipped (see runtime router.ts). */
export type RouteDroppedModel = {
  ref: string;
  reason:
    | "unparseable"
    | "not_in_catalog"
    | "flagged_unavailable"
    | "operator_ignored"
    | "provider_not_connected"
    | "provider_disabled"
    | "account_not_routable"
    | "model_not_routable"
    | "account_removed"
    | "router_name"
    | "not_used_in_arc";
};

export type RouteDecisionSource =
  | "session_pin"
  | "chat_route"
  | "rule"
  | "pool_strategy"
  | "default_list"
  | "auto"
  | "account_order";

export type RouteDecision = {
  source: RouteDecisionSource;
  label: string;
  effectiveModel?: {
    provider: string;
    model: string;
    label?: string;
    effort?: string;
  };
};

export type RoutePassedOverEntry = {
  ref: string;
  reason: RouteDroppedModel["reason"] | string;
  why?: string;
};

export type SimulatedActivePoolInfo = ActivePoolInfo & {
  /** Present on an operator-simulated pool outside the project's allowed pools (routing.test). */
  needsConfirmation?: true;
  /** Runtime confirmation sentence paired with `needsConfirmation`. */
  confirmationNote?: string;
  /** Runtime note that a simulated picked pool checks project permissions again when applied to a real chat. */
  simulationNote?: string;
};

export type ResolvedRoute = {
  /** Absent when the route has no model: no provider is connected (runtime NoRoute, source "none"). */
  primary?: { provider: string; model: string };
  fallbacks: string[];
  role?: string;
  /** Which tier decided (runtime RoutedRoute.source). `need`: a background job's pick by need (cheap or fast). */
  source: "activation" | "session" | "rule" | "pool_strategy" | "need" | "capability" | "default" | "platform" | "none";
  matchedRuleId?: string;
  /** Active account pool id, human name, and why it is in force (from runtime routing.test). */
  poolId?: string;
  poolName?: string;
  poolSource?: ActivePoolSource;
  /** False when the active pool id no longer exists (fail-closed, never quietly Default Pool). */
  poolExists?: boolean;
  /** True when routing refused the active pool (unknown, unreadable, disabled, or empty fenced pool). */
  poolRefused?: boolean;
  /** True when the pool store was unreadable on a fenced install. */
  poolStoreUnavailableFenced?: boolean;
  /** Structured active-pool report from routing.test (`describeRoutingTestPools`). */
  activePool?: SimulatedActivePoolInfo | null;
  /** Project pool policy from routing.test (`describeRoutingTestPools`). */
  projectPoolPolicy?: ProjectPoolPolicy | null;
  /** Configured entries the winning chain lost at compile time (absent when none). */
  dropped?: RouteDroppedModel[];
  /** Human-described entries skipped during route resolution (from routing.test). */
  passedOver?: RoutePassedOverEntry[];
  /** Transparent "What decided this?" decision metadata (from routing.test). */
  routeDecision?: RouteDecision;
  /** Short chosen-by descriptor from routing.test. */
  chosenBy?: { kind: string; label?: string } | null;
  /** Why no model could resolve when `source === "none"`. */
  reason?: string;
  /**
   * The thinking level each chain entry carries (`provider/model[level]`, see
   * lib/chainEntry.ts), keyed by `provider/model`; absent when no entry carries
   * one. `fallbacks` stays the plain list of keys.
   */
  thinking?: Record<string, string>;
  /**
   * Simulation only: the effective thinking level of each chain entry, primary
   * first, resolved by the same ladder the runner uses with no chat-level
   * input. A chat's own level would win over every row.
   */
  effort?: RouteEffortEntry[];
  /** The rule or default serving this context is an Auto pick (runtime RoutedRoute.autoPick). */
  autoPick?: { models: string[]; ruleId?: string };
};

/** One chain entry's effective thinking level, as the simulator reports it. */
export type RouteEffortEntry = {
  model: string;
  level: string;
  /** Which tier of the ladder answered: entry, agent-default, model-default, global-default, catalogue. */
  source: string;
  ruleId?: string;
  /** The level the entry asked for, when the model clamped it. */
  requested?: string;
};

/**
 * A built-in default rule (the runtime's routing/needs.ts), as routing.get
 * answers it: a background job, the surface or scope it arrives with, the need
 * it runs on, and the operator rule that covers it, if one does. Read-only: an
 * operator overrides one with a rule of their own.
 */
export type DefaultRoutingRule = {
  id: string;
  job: string;
  need: "cheap" | "fast";
  surface?: string;
  scope?: string;
  overriddenBy?: string;
};

/** A routing_unavailable flag row: a model the router skips wherever it appears. */
export type RoutingUnavailableModel = {
  modelKey: string;
  reason: "not_in_catalog" | "model_not_found" | "operator_ignored";
};

export type RoutingPredicateProviderInfo = {
  id: string;
  label: string;
  description: string;
  options?: string;
  values?: readonly string[];
};

export type RoutingProvidersInfo = {
  providers: RoutingPredicateProviderInfo[];
  roles: readonly string[];
};

/** A model's own switch for a kind: "always" (allowed) or "never" (blocked); null is no switch. */
export type ModelSwitch = "always" | "never";

export type RoutingTestContext = {
  agentId?: string;
  sessionId?: string;
  surface?: string;
  voiceMode?: boolean;
  taskKind?: string;
  jobId?: string;
  flowId?: string;
  messageChannel?: string;
  /** Run scope (session-key segment / caller-declared): auto-title, test, aa, ... */
  scope?: string;
  /** Active account pool id (D-1203). */
  poolId?: string;
  /** Active project id for project-scoped rules. */
  projectId?: string;
};

function errMessage(error: unknown, fallback: string): string {
  return (error as { message?: string } | undefined)?.message ?? fallback;
}

function diagnosticsFrom(value: unknown): RoutingDiagnostic[] {
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const details =
    record.details && typeof record.details === "object"
      ? (record.details as Record<string, unknown>)
      : undefined;
  const diagnostics = record.diagnostics ?? details?.diagnostics;
  return Array.isArray(diagnostics) ? (diagnostics as RoutingDiagnostic[]) : [];
}

export class RoutingSetError extends Error {
  readonly diagnostics: RoutingDiagnostic[];

  constructor(message: string, diagnostics: RoutingDiagnostic[]) {
    super(message);
    this.name = "RoutingSetError";
    this.diagnostics = diagnostics;
  }
}

export function useRoutingApi() {
  const gw = useContext(GatewayContext);

  const getTable = useCallback(async (): Promise<RoutingTable> => {
    const res = await gw.request("routing.get", {});
    if (!res.ok) throw new Error(errMessage(res.error, "routing.get failed"));
    return ((res.payload as { table?: RoutingTable }).table ?? {}) as RoutingTable;
  }, [gw]);

  // getTable + the unavailable flags, one round trip. Older runtimes omit
  // `unavailable`; treat that as "no flags".
  const getRouting = useCallback(async (): Promise<{
    table: RoutingTable;
    unavailable: RoutingUnavailableModel[];
    diagnostics: RoutingDiagnostic[];
    defaultRules: DefaultRoutingRule[];
    /** The chat models the operator blocked, switch "never" (`provider/model` keys). */
    notRoutableModels: string[];
    /** The chat models the operator allowed one by one, switch "always": used by themselves although their account is kept out. */
    allowedModels: string[];
    /** "Agents can ask to use models outside routing": off unless the operator turned it on. */
    agentsMayAskOutsideRouting: boolean;
  }> => {
    const res = await gw.request("routing.get", {});
    if (!res.ok) throw new Error(errMessage(res.error, "routing.get failed"));
    const payload = res.payload as {
      table?: RoutingTable;
      unavailable?: RoutingUnavailableModel[];
      diagnostics?: RoutingDiagnostic[];
      defaultRules?: DefaultRoutingRule[];
      notRoutableModels?: string[];
      allowedModels?: string[];
      agentsMayAskOutsideRouting?: boolean;
    };
    return {
      table: payload.table ?? {},
      unavailable: payload.unavailable ?? [],
      diagnostics: payload.diagnostics ?? [],
      // Older runtimes send none: the page then lists no default rules.
      defaultRules: payload.defaultRules ?? [],
      notRoutableModels: payload.notRoutableModels ?? [],
      allowedModels: payload.allowedModels ?? [],
      // Off unless the runtime says on: an older runtime has no such switch.
      agentsMayAskOutsideRouting: payload.agentsMayAskOutsideRouting === true,
    };
  }, [gw]);

  /**
   * "Agents can ask to use models outside routing". Only the operator's own
   * connection may turn it on (`operator_only` otherwise); anyone may turn it
   * off. Resolves with the switch as the runtime now has it; throws with the
   * runtime's words when refused.
   */
  const setAgentsMayAsk = useCallback(
    async (on: boolean): Promise<boolean> => {
      const res = await gw.request("routing.agentsMayAsk.set", { on });
      if (!res.ok) throw new Error(errMessage(res.error, "routing.agentsMayAsk.set failed"));
      return (res.payload as { agentsMayAskOutsideRouting?: boolean } | undefined)?.agentsMayAskOutsideRouting === true;
    },
    [gw],
  );

  const setTable = useCallback(
    async (table: RoutingTable): Promise<{ diagnostics: RoutingDiagnostic[] }> => {
      const res = await gw.request("routing.set", { table });
      if (!res.ok) {
        const payloadDiagnostics = diagnosticsFrom(res.payload);
        const diagnostics =
          payloadDiagnostics.length > 0 ? payloadDiagnostics : diagnosticsFrom(res.error);
        throw new RoutingSetError(errMessage(res.error, "routing.set failed"), diagnostics);
      }
      return { diagnostics: diagnosticsFrom(res.payload) };
    },
    [gw],
  );

  const setModelIgnored = useCallback(
    async (modelKey: string, ignored: boolean): Promise<void> => {
      const res = await gw.request("routing.model.setIgnored", { modelKey, ignored });
      if (!res.ok) {
        throw new Error(errMessage(res.error, "routing.model.setIgnored failed"));
      }
    },
    [gw],
  );

  /**
   * A model's one switch for a kind (the routing experience, section 05):
   * "always" lets Player One use it by itself although its account is kept
   * out, "never" keeps it for when it is picked, and null takes the switch
   * away so it follows its account again. Touches no chain and no order. `asked`: the accounts the question was about.
   */
  const setModelSwitch = useCallback(
    async (
      modelKey: string,
      modelSwitch: ModelSwitch | null,
      kind: string = "chat",
      asked?: readonly CoveredAccount[],
    ): Promise<void> => {
      const res = await gw.request("routing.model.setSwitch", {
        kind,
        modelKey,
        switch: modelSwitch,
        ...askedAccountsParam(asked),
      });
      if (!res.ok) {
        throw new Error(errMessage(res.error, "routing.model.setSwitch failed"));
      }
    },
    [gw],
  );

  const test = useCallback(
    async (context: RoutingTestContext): Promise<ResolvedRoute> => {
      const res = await gw.request("routing.test", { context });
      if (!res.ok) throw new Error(errMessage(res.error, "routing.test failed"));
      const payload = res.payload as {
        route: ResolvedRoute;
        effort?: RouteEffortEntry[];
        routeDecision?: RouteDecision;
        chosenBy?: { kind: string; label?: string } | null;
        passedOver?: RoutePassedOverEntry[];
        reason?: string;
        activePool?: {
          storeUnavailableFenced?: boolean;
          needsConfirmation?: boolean;
          confirmationNote?: string;
          simulationNote?: string;
        };
      };
      const poolContext = parsePoolContext(payload);
      const confirmationNote =
        typeof payload.activePool?.confirmationNote === "string" && payload.activePool.confirmationNote.trim()
          ? payload.activePool.confirmationNote.trim()
          : undefined;
      const simulationNote =
        typeof payload.activePool?.simulationNote === "string" && payload.activePool.simulationNote.trim()
          ? payload.activePool.simulationNote.trim()
          : undefined;
      const activePool: SimulatedActivePoolInfo | null = poolContext.activePool
        ? {
            ...poolContext.activePool,
            ...(payload.activePool?.needsConfirmation === true ? { needsConfirmation: true as const } : {}),
            ...(confirmationNote ? { confirmationNote } : {}),
            ...(simulationNote ? { simulationNote } : {}),
          }
        : null;
      const storeUnavailableFenced =
        payload.route?.poolStoreUnavailableFenced === true ||
        payload.activePool?.storeUnavailableFenced === true;
      return {
        ...payload.route,
        ...(activePool ? { activePool } : {}),
        ...(poolContext.projectPoolPolicy ? { projectPoolPolicy: poolContext.projectPoolPolicy } : {}),
        ...(activePool && !payload.route?.poolSource
          ? { poolSource: activePool.source }
          : {}),
        ...(activePool && payload.route?.poolExists === undefined
          ? { poolExists: activePool.exists }
          : {}),
        ...(storeUnavailableFenced ? { poolStoreUnavailableFenced: true } : {}),
        ...(payload.effort ? { effort: payload.effort } : {}),
        ...(payload.routeDecision ? { routeDecision: payload.routeDecision } : {}),
        ...(payload.chosenBy !== undefined ? { chosenBy: payload.chosenBy } : {}),
        ...(payload.passedOver ? { passedOver: payload.passedOver } : {}),
        ...(payload.reason ? { reason: payload.reason } : {}),
      };
    },
    [gw],
  );

  const providers = useCallback(async (): Promise<RoutingProvidersInfo> => {
    const res = await gw.request("routing.providers", {});
    if (!res.ok) throw new Error(errMessage(res.error, "routing.providers failed"));
    return res.payload as RoutingProvidersInfo;
  }, [gw]);

  const getSessionRoute = useCallback(
    async (sessionKey: string): Promise<RoutingListRef | null> => {
      const res = await gw.request("routing.session.get", { sessionKey });
      if (!res.ok) throw new Error(errMessage(res.error, "routing.session.get failed"));
      return ((res.payload as { use?: RoutingListRef | null }).use ?? null) as RoutingListRef | null;
    },
    [gw],
  );

  const setSessionRoute = useCallback(
    async (sessionKey: string, use: RoutingListRef | null): Promise<void> => {
      const res = await gw.request("routing.session.set", { sessionKey, use });
      if (!res.ok) throw new Error(errMessage(res.error, "routing.session.set failed"));
    },
    [gw],
  );

  // Stable identity: consumers hang load effects off this object, so a fresh
  // object per render would refire those effects every render (visible as a
  // flickering page stuck in a load loop).
  return useMemo(
    () => ({
      getTable,
      getRouting,
      setTable,
      setModelIgnored,
      setModelSwitch,
      setAgentsMayAsk,
      test,
      providers,
      getSessionRoute,
      setSessionRoute,
    }),
    [
      getTable,
      getRouting,
      setTable,
      setModelIgnored,
      setModelSwitch,
      setAgentsMayAsk,
      test,
      providers,
      getSessionRoute,
      setSessionRoute,
    ],
  );
}

// ── Table helpers (pure) ────────────────────────────────────────────────────

/** Stable rule id for the rule that scopes an agent's models. */
export function agentRuleId(agentId: string): string {
  return `agent-${agentId}`;
}

/**
 * Upsert (or remove, when `models` is empty) the per-agent rule in a table.
 * Returns a NEW table; agent rules are appended after existing rules so
 * more-specific operator rules keep winning first-match.
 */
export function withAgentRule(
  table: RoutingTable,
  agentId: string,
  models: string[],
  options: { auto?: boolean } = {},
): RoutingTable {
  const rules = [...(table.rules ?? [])];
  const existing = findAgentRule(table, agentId);
  const idx = existing ? rules.indexOf(existing) : -1;
  // An Auto pick with no models still routes; a plain empty chain clears the rule.
  if (models.length === 0 && !options.auto) {
    if (idx >= 0) rules.splice(idx, 1);
    return { ...table, rules };
  }
  const rule: RoutingRule = {
    id: existing?.id ?? agentRuleId(agentId),
    enabled: existing?.enabled,
    when: [{ provider: "agent", value: agentId }],
    role: existing?.role,
    use: options.auto ? autoPickRef(models) : { models },
  };
  if (idx >= 0) rules[idx] = rule;
  else rules.push(rule);
  return { ...table, rules };
}

/** Replace the default chain (empty list clears it). */
/** Whether a route is an Auto pick. */
export function isAutoPick(use: RoutingListRef | undefined): use is { auto: true; models?: string[] } {
  return use !== undefined && "auto" in use;
}

/** An Auto pick narrowed to `models`, or among every eligible model when there are none. */
export function autoPickRef(models: string[]): RoutingListRef {
  return models.length > 0 ? { auto: true, models } : { auto: true };
}

/** Turn a route of models into an Auto pick, or back, keeping its models. */
export function withAutoPick(models: string[], on: boolean): RoutingListRef {
  return on ? autoPickRef(models) : { models };
}

/** Set the operator's note for Auto; an empty note clears it. */
export function withAutoNote(table: RoutingTable, note: string): RoutingTable {
  if (note.length > 0) return { ...table, autoNote: note };
  const { autoNote: _drop, ...rest } = table;
  return rest;
}

/** Make the default an Auto pick, keeping its models, or turn it back into a plain chain (none clears it). */
export function withDefaultAutoPick(table: RoutingTable, on: boolean): RoutingTable {
  const models = table.default && "auto" in table.default ? (table.default.models ?? []) : listDefaultModels(table);
  if (on) return { ...table, default: autoPickRef(models) };
  if (models.length === 0) {
    const { default: _drop, ...rest } = table;
    return rest;
  }
  return { ...table, default: { models } };
}

function listDefaultModels(table: RoutingTable): string[] {
  const use = table.default;
  if (!use) return [];
  if ("models" in use) return use.models;
  if ("list" in use) return table.lists?.[use.list]?.models ?? [];
  return [];
}

export function withDefaultChain(table: RoutingTable, models: string[]): RoutingTable {
  // An Auto pick default keeps being one: its models only narrow it.
  if (isAutoPick(table.default)) {
    return { ...table, default: autoPickRef(models) };
  }
  if (models.length === 0) {
    const { default: _drop, ...rest } = table;
    return rest;
  }
  // Keep using the `main` named list when the default already points at one;
  // otherwise write the chain inline.
  if (table.default && "list" in table.default) {
    const listId = table.default.list;
    return {
      ...table,
      lists: {
        ...table.lists,
        [listId]: { ...(table.lists?.[listId] ?? {}), models },
      },
    };
  }
  return { ...table, default: { models } };
}
