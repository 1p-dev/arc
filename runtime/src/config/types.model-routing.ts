/**
 * Model Router data shapes.
 *
 * Declarative, ordered, first-match-wins rules mapping a routing context
 * (agent, surface, voice, task, flow, channel, ...) to an ordered model chain
 * (primary + fallbacks). Replaces the legacy `agents.defaults.model` /
 * `agents.list[].model` resolution; those config keys remain parseable but
 * unread.
 *
 * Routing data does NOT live in 1p.json -- rules, lists, per-chat
 * routes, activations, and availability flags are rows in the runtime-owned
 * SQLite routing store (`src/agents/routing/store.ts`). These types describe
 * the row payloads and the RPC/tool write boundary; resolution lives in
 * `src/agents/routing/router.ts`.
 */

/** Comparison applied between a predicate provider's context value and `value`. */
export type RoutingPredicateOp = "eq" | "in" | "matches";

/**
 * One predicate on a rule. `provider` names a row in the predicate-provider
 * table (`src/agents/routing/providers.ts`), e.g. "agent", "surface", "voice".
 * Predicates on a rule are AND-chained.
 */
export type RoutingPredicate = {
  provider: string;
  /** Default: "eq". "in" matches any of value[]; "matches" is a regex test. */
  op?: RoutingPredicateOp;
  value: string | string[];
};

/**
 * Reference to a named list, an inline ordered chain, or a capability role.
 * `{ role }` resolves at compile time to the catalogue's models graded for that
 * role (flagship-first) — model-agnostic, so a capability route never pins
 * model ids and follows the catalogue as it changes.
 *
 * `provider` narrows that role to one provider class while keeping the models
 * catalogue-graded: a lane that must run on one harness (a codex coding lane,
 * say) could otherwise only be written as a hardcoded id list, which is the
 * rot the role form exists to avoid. Filtering happens after the grading, so
 * the order is the catalogue's. A provider with no graded model for the role
 * leaves the ref with no usable models, reported and ignored exactly as an
 * empty role is.
 *
 * `{ need }` asks for what a job with that need gets (the catalogue's needs,
 * `MODEL_NEEDS` in catalog/curated-models.ts): the operator's own pick for it
 * (`agents.defaults.modelPicks`), then the catalogue's ranking of the connected
 * providers' graded rows, each at the effort a pick runs it at. It names no
 * model, so "telephony gets the fast model" follows the catalogue and the
 * accounts as they change. It is resolved for every call, because it depends
 * on which providers are connected, which the compiled table does not track.
 *
 * `{ auto: true }` is Auto pick: a chat this route serves has its model and
 * effort chosen by the decision model from its first prompt, once, and pinned
 * as Auto's choice (agents/auto-model). Listed `models` narrow the choice to
 * them and are routing's own answer until then, and whenever Auto keeps it;
 * with none, routing's own answer is what the context gets without this ref.
 * It applies to chats, never to a job by need, an activation or a per-chat
 * route, and only while a decision model is connected.
 */
export type RoutingListRef =
  | { list: string }
  | { models: string[] }
  | { role: string; provider?: string }
  | { need: RoutingNeed }
  | { auto: true; models?: string[] };

/** The needs a `{ need }` ref can name: the catalogue ranks these two (`default` is the route's own answer). */
export type RoutingNeed = "fast" | "cheap";

/**
 * Named, reusable ordered model chain (index 0 = primary).
 *
 * Every entry, here and in an inline `{ models }` ref, a per-chat route or an
 * activation, is `provider/model[@profile][ [level][,harness=<id>] ]`
 * (canon/chain-entry.ts): an optional account, then an optional trailing
 * bracket carrying a thinking level and/or a harness preference (`arc` or a
 * canonical harness id; absent means Auto) that belong to THAT entry and
 * follow it through edits and fallback. No thinking token means the defaults
 * ladder decides (canon/thinking-precedence.ts). The router strips the bracket
 * before it parses the ref and carries thinking on `ResolvedRoute.thinking`.
 */
export type RoutingList = {
  label?: string;
  models: string[];
  /**
   * What a coding harness on this list does at an account's limit, when the list is its routing profile
   * (`agents/routing/profiles.ts`). Absent reads as `fallover`.
   */
  onLimit?: RoutingOnLimit;
};

/**
 * What a coding harness's routing does when the account it is on reaches its usage limit (the rule on scope
 * `harness:<name>`, read per request by the model endpoint through the harness's own key): `fallover` moves to the
 * next account of the provider, and `wait` stays on the account and answers the limit with its reset, so the session
 * waits for it. Providers differ ("for anthropic we might have 'fallback or wait on 5hr limit'", Frank, 2026-11-17),
 * hence an option on each harness's rule and not one switch. With `fallover`, a pool whose every account is resting
 * waits as `wait` does.
 */
export const ROUTING_ON_LIMIT = ["fallover", "wait"] as const;
export type RoutingOnLimit = (typeof ROUTING_ON_LIMIT)[number];
/** Frank: a harness "tries to stick to one account, but when it ends, it routes to the next". */
export const DEFAULT_ON_LIMIT: RoutingOnLimit = "fallover";

export function isRoutingOnLimit(value: unknown): value is RoutingOnLimit {
  return typeof value === "string" && (ROUTING_ON_LIMIT as readonly string[]).includes(value);
}

export type RoutingRule = {
  /** Stable id (referenced by events, UI, prune operations). */
  id: string;
  /** Default: true. Disabled rules are kept but never match. */
  enabled?: boolean;
  /** AND-chained predicates; empty/missing matches nothing (use `default` for catch-all). */
  when: RoutingPredicate[];
  /** Role this route serves (validated against the role registry); inferred from predicates when absent. */
  role?: string;
  use: RoutingListRef;
  /** On a rule for scope `harness:<name>`: what the harness does at an account's limit. Absent reads as `fallover`. */
  onLimit?: RoutingOnLimit;
};

/** The longest operator note for Auto the routing table keeps. */
export const AUTO_NOTE_MAX_CHARS = 500;

export type ModelRoutingConfig = {
  /** Reusable ordered chains, keyed by list id. */
  lists?: Record<string, RoutingList>;
  /** Ordered, first-match-wins. */
  rules?: RoutingRule[];
  /** Catch-all chain when no rule matches (the migrated legacy chain). */
  default?: RoutingListRef;
  /**
   * Provider priority for the implicit default (no catch-all configured):
   * providers are tried in this order, each contributing its flagship.
   * Providers not listed follow after (safelisted subscription providers
   * first). Operator-draggable in Admin → Accounts.
   */
  providerOrder?: string[];
  /**
   * The operator's own guidance for Auto, in their words ("Prefer Claude",
   * "keep code on Opus"): read by the decision model with every Auto choice
   * and recommendation, above the rest of what it is shown (agents/auto-model).
   * At most AUTO_NOTE_MAX_CHARS.
   */
  autoNote?: string;
  /**
   * The model (`provider/model`) the operator took from Arc's own offer to move their default to it. While it is the
   * default's first entry, its provider's next model answers when the connection refuses it, as for the recommended
   * model of an install with no saved default. An entry they wrote themselves is their choice and stays. Cleared as soon
   * as the first entry is another model (`defaultStillFromOffer`).
   */
  defaultFromOffer?: string;
  /**
   * The entries naming an account that an agent wrote, by place (`list:<id>`, `rule:<id>`, `default`), kept by the
   * table's write gate and never taken from what a caller hands in (`agents/routing/agent-named-entries.ts`).
   */
  agentNamed?: Record<string, string[]>;
  /** Set by the boot migration for debuggability (e.g. "agents.defaults.model@<date>"). */
  migratedFrom?: string;
};

export type RoutingDiagnosticSeverity = "error" | "warning";

export type RoutingDiagnosticCode =
  | "duplicate_rule_id"
  | "empty_rule"
  | "unknown_predicate_provider"
  | "empty_predicate_value"
  | "invalid_predicate_shape"
  | "invalid_predicate_pattern"
  | "impossible_predicate_value"
  | "conflicting_predicates"
  | "unknown_list"
  | "unknown_role"
  | "empty_model_chain"
  | "invalid_chain_entry"
  | "model_not_routable_in_chain"
  | "router_name_in_chain"
  | "shadowed_rule"
  | "flowdown_stages_collapsed";

/**
 * A deterministic routing-table finding returned by routing.get/set.
 * Errors make a proposed routing.set unsafe to persist. Warnings describe
 * legal first-match behavior that may not be what the operator intended.
 */
export type RoutingDiagnostic = {
  severity: RoutingDiagnosticSeverity;
  code: RoutingDiagnosticCode;
  message: string;
  ruleId?: string;
  ruleIndex?: number;
  predicateIndex?: number;
  /** Earlier rule responsible for a first-match warning. */
  relatedRuleId?: string;
  relatedRuleIndex?: number;
};

/**
 * Session-scoped route override (per-chat). A `routing_sessions` row in the
 * routing store, point-queried by session key -- NOT a rule -- so thousands
 * of chats never bloat the compiled rule table or memory. Deleted with the
 * session.
 */
export type SessionRoutingOverride = RoutingListRef;
