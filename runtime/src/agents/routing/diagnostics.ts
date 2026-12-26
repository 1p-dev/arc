import { describeChainEntryError } from "../../canon/chain-entry.js";
import type {
  ModelRoutingConfig,
  RoutingDiagnostic,
  RoutingListRef,
  RoutingPredicate,
  RoutingRule,
} from "../../config/types.model-routing.js";
import { notRoutableChainDiagnostics } from "./diagnostics-not-routable.js";
import { routerNameDiagnostics } from "./diagnostics-router-name.js";
import { compilePredicate, matchesPredicate, ROUTING_PREDICATE_PROVIDERS } from "./providers.js";
import type { RoutingContext } from "./providers.js";
import { isKnownRole, MODEL_ROLES } from "./roles.js";
import type { RouterNameCheck } from "./router-name-entries.js";

const FLOWDOWN_PLANNER_CONTEXT: RoutingContext = {
  agentId: "flowdown-compiler",
  taskKind: "job",
  scope: "reasoning",
};

const FLOWDOWN_COMPILER_CONTEXT: RoutingContext = {
  agentId: "flowdown-compiler",
  taskKind: "job",
  scope: "coding",
};

function valuesOf(predicate: RoutingPredicate): string[] {
  return (Array.isArray(predicate.value) ? predicate.value : [predicate.value]).map((value) => value.trim());
}

function normalizeValue(value: string): string {
  return value.trim().toLowerCase();
}

function validateRole(params: {
  role: string;
  label: string;
  rule?: RoutingRule;
  ruleIndex?: number;
}): RoutingDiagnostic[] {
  if (isKnownRole(params.role)) {
    return [];
  }
  return [
    {
      severity: "error",
      code: "unknown_role",
      message: `${params.label} uses unknown model role "${params.role}". Valid roles: ${MODEL_ROLES.join(", ")}. Roles name a model CAPABILITY -- they are not condition values (a surface, task or scope value such as "voice" or "job" belongs in \`when\`, not in \`role\`).`,
      ...(params.rule ? { ruleId: params.rule.id, ruleIndex: params.ruleIndex } : {}),
    },
  ];
}

function validateChainEntries(params: {
  models: readonly string[];
  label: string;
  rule?: RoutingRule;
  ruleIndex?: number;
}): RoutingDiagnostic[] {
  const base = params.rule ? { ruleId: params.rule.id, ruleIndex: params.ruleIndex } : {};
  const found: RoutingDiagnostic[] = [];
  for (const entry of params.models) {
    const error = describeChainEntryError(entry);
    if (error !== undefined) {
      found.push({
        severity: "error",
        code: "invalid_chain_entry",
        message: `${params.label}: ${error}`,
        ...base,
      });
    }
  }
  return found;
}

function validateListRef(params: {
  table: ModelRoutingConfig;
  use: RoutingListRef;
  label: string;
  rule?: RoutingRule;
  ruleIndex?: number;
}): RoutingDiagnostic[] {
  const base = params.rule ? { ruleId: params.rule.id, ruleIndex: params.ruleIndex } : {};
  if ("list" in params.use && !params.table.lists?.[params.use.list]) {
    return [
      {
        severity: "error",
        code: "unknown_list",
        message: `${params.label} uses unknown model list "${params.use.list}". Choose an existing list or an inline model chain.`,
        ...base,
      },
    ];
  }
  if ("role" in params.use) {
    return validateRole({
      role: params.use.role,
      label: params.label,
      rule: params.rule,
      ruleIndex: params.ruleIndex,
    });
  }
  // An Auto pick routes with no models listed: the routing below it serves
  // until the decision model picks (agents/auto-model).
  if ("auto" in params.use) {
    return params.use.models?.length
      ? validateChainEntries({
          models: params.use.models,
          label: params.label,
          rule: params.rule,
          ruleIndex: params.ruleIndex,
        })
      : [];
  }
  if ("models" in params.use) {
    if (params.use.models.length === 0) {
      return [
        {
          severity: "warning",
          code: "empty_model_chain",
          message: `${params.label} has an empty inline model chain and cannot route requests until a model, a role or a need is added.`,
          ...base,
        },
      ];
    }
    return validateChainEntries({
      models: params.use.models,
      label: params.label,
      rule: params.rule,
      ruleIndex: params.ruleIndex,
    });
  }
  return [];
}

function validatePredicate(params: {
  rule: RoutingRule;
  ruleIndex: number;
  predicate: RoutingPredicate;
  predicateIndex: number;
}): RoutingDiagnostic[] {
  const { rule, ruleIndex, predicate, predicateIndex } = params;
  const base = { ruleId: rule.id, ruleIndex, predicateIndex };
  const provider = ROUTING_PREDICATE_PROVIDERS[predicate.provider];
  if (!provider) {
    return [
      {
        severity: "error",
        code: "unknown_predicate_provider",
        message: `Rule "${rule.id}" uses unknown condition "${predicate.provider}". Valid conditions: ${Object.keys(ROUTING_PREDICATE_PROVIDERS).join(", ")}.`,
        ...base,
      },
    ];
  }

  const op = predicate.op ?? "eq";
  const values = valuesOf(predicate);
  if (values.length === 0 || values.some((value) => value.length === 0)) {
    return [
      {
        severity: "error",
        code: "empty_predicate_value",
        message: `Rule "${rule.id}" has an empty ${provider.label.toLowerCase()} value. Enter a value or remove the condition.`,
        ...base,
      },
    ];
  }
  if ((op === "eq" || op === "matches") && values.length !== 1) {
    return [
      {
        severity: "error",
        code: "invalid_predicate_shape",
        message: `Rule "${rule.id}" must use one value with the "${op}" operator. Use "in" for several values.`,
        ...base,
      },
    ];
  }

  if (op === "matches") {
    let pattern: RegExp;
    try {
      pattern = new RegExp(values[0]);
    } catch {
      return [
        {
          severity: "error",
          code: "invalid_predicate_pattern",
          message: `Rule "${rule.id}" has an invalid regular expression for ${provider.label.toLowerCase()}.`,
          ...base,
        },
      ];
    }
    if (provider.finiteValues && !provider.finiteValues.some((value) => pattern.test(value))) {
      return [
        {
          severity: "error",
          code: "impossible_predicate_value",
          message: `Rule "${rule.id}" cannot match any ${provider.label.toLowerCase()} value. Valid values are ${provider.finiteValues.join(", ")}.`,
          ...base,
        },
      ];
    }
    return [];
  }

  if (provider.finiteValues) {
    const valid = new Set(provider.finiteValues.map(normalizeValue));
    const impossible = values.filter((value) => !valid.has(normalizeValue(value)));
    if (impossible.length > 0) {
      const codingRepair =
        predicate.provider === "task" && impossible.some((value) => normalizeValue(value) === "coding")
          ? " Coding is a run scope; change this condition to scope=coding."
          : "";
      return [
        {
          severity: "error",
          code: "impossible_predicate_value",
          message: `Rule "${rule.id}" uses impossible ${provider.label.toLowerCase()} ${
            impossible.length === 1 ? "value" : "values"
          } ${impossible.map((value) => `"${value}"`).join(", ")}. Valid values are ${provider.finiteValues.join(", ")}.${codingRepair}`,
          ...base,
        },
      ];
    }
  }
  return [];
}

function intersect(current: Set<string> | undefined, next: Set<string>): Set<string> {
  if (!current) {
    return new Set(next);
  }
  return new Set([...current].filter((value) => next.has(value)));
}

/** A finite set of values satisfying this rule's constraints for one provider, when provable. */
function finiteCandidates(predicates: RoutingPredicate[], providerId: string): Set<string> | undefined {
  const relevant = predicates.filter((predicate) => predicate.provider === providerId);
  if (relevant.length === 0) {
    return undefined;
  }
  const provider = ROUTING_PREDICATE_PROVIDERS[providerId];
  let candidates = provider?.finiteValues ? new Set(provider.finiteValues.map(normalizeValue)) : undefined;
  for (const predicate of relevant) {
    const op = predicate.op ?? "eq";
    if (op === "eq" || op === "in") {
      candidates = intersect(candidates, new Set(valuesOf(predicate).map(normalizeValue)));
    }
  }
  if (!candidates) {
    return undefined;
  }
  for (const predicate of relevant) {
    if ((predicate.op ?? "eq") !== "matches") {
      continue;
    }
    let regex: RegExp;
    try {
      regex = new RegExp(valuesOf(predicate)[0] ?? "");
    } catch {
      return new Set();
    }
    candidates = new Set([...candidates].filter((value) => regex.test(value)));
  }
  return candidates;
}

function predicateAcceptsValue(predicate: RoutingPredicate, value: string): boolean {
  const normalized = normalizeValue(value);
  const values = valuesOf(predicate).map(normalizeValue);
  switch (predicate.op ?? "eq") {
    case "eq":
      return normalized === values[0];
    case "in":
      return values.includes(normalized);
    case "matches":
      try {
        return new RegExp(valuesOf(predicate)[0] ?? "").test(value);
      } catch {
        return false;
      }
  }
}

function predicateEquivalent(a: RoutingPredicate, b: RoutingPredicate): boolean {
  const aOp = a.op ?? "eq";
  const bOp = b.op ?? "eq";
  if (a.provider !== b.provider || aOp !== bOp) {
    return false;
  }
  if (aOp === "matches") {
    return valuesOf(a)[0] === valuesOf(b)[0];
  }
  const aValues = valuesOf(a).map(normalizeValue).toSorted();
  const bValues = valuesOf(b).map(normalizeValue).toSorted();
  return aValues.length === bValues.length && aValues.every((value, index) => value === bValues[index]);
}

/** True only when every context matching `later` is provably also matched by `earlier`. */
function predicatesSubsume(earlier: RoutingPredicate[], later: RoutingPredicate[]): boolean {
  const earlierProviders = new Set(earlier.map((predicate) => predicate.provider));
  for (const providerId of earlierProviders) {
    const earlierPredicates = earlier.filter((predicate) => predicate.provider === providerId);
    const laterPredicates = later.filter((predicate) => predicate.provider === providerId);
    if (laterPredicates.length === 0) {
      return false;
    }
    const candidates = finiteCandidates(later, providerId);
    if (candidates) {
      if (candidates.size === 0) {
        return false;
      }
      if (
        ![...candidates].every((value) =>
          earlierPredicates.every((predicate) => predicateAcceptsValue(predicate, value)),
        )
      ) {
        return false;
      }
      continue;
    }
    if (
      !earlierPredicates.every((predicate) =>
        laterPredicates.some((candidate) => predicateEquivalent(predicate, candidate)),
      )
    ) {
      return false;
    }
  }
  return true;
}

function hasConfiguredRoute(table: ModelRoutingConfig, use: RoutingListRef): boolean {
  // An Auto pick always routes, with or without listed models.
  if ("auto" in use) {
    return true;
  }
  if ("models" in use) {
    return use.models.length > 0;
  }
  if ("list" in use) {
    return (table.lists?.[use.list]?.models.length ?? 0) > 0;
  }
  // A route by need names no model but always routes: the router answers it
  // for each call from the connected providers (a need nothing connected can
  // serve falls to the next tier, as an empty role does at compile time).
  if ("need" in use) {
    return true;
  }
  return isKnownRole(use.role);
}

function ruleMatches(rule: RoutingRule, context: RoutingContext): boolean {
  return rule.when.every((predicate) => {
    const { compiled, problem } = compilePredicate(predicate);
    return !problem && matchesPredicate(compiled, context);
  });
}

function firstMatchingRule(params: {
  table: ModelRoutingConfig;
  context: RoutingContext;
  invalidRuleIndexes: Set<number>;
}): { rule: RoutingRule; index: number } | undefined {
  for (const [index, rule] of (params.table.rules ?? []).entries()) {
    if (
      rule.enabled === false ||
      params.invalidRuleIndexes.has(index) ||
      rule.when.length === 0 ||
      !hasConfiguredRoute(params.table, rule.use)
    ) {
      continue;
    }
    if (ruleMatches(rule, params.context)) {
      return { rule, index };
    }
  }
  return undefined;
}

/** Pure semantic validation and ordered first-match diagnostics for a routing table. */
export function diagnoseRoutingTable(
  table: ModelRoutingConfig,
  /** The operator's Not routable models (canon/model-routability.ts); absent: none. */
  notRoutableModels: ReadonlySet<string> = new Set(),
  /** Which providers are routers that answer through their accounts only (router-name-entries.ts); absent: none. */
  isRouterName: RouterNameCheck = () => false,
): RoutingDiagnostic[] {
  const diagnostics: RoutingDiagnostic[] = [
    ...notRoutableChainDiagnostics(table, notRoutableModels),
    ...routerNameDiagnostics(table, isRouterName),
  ];
  const rules = table.rules ?? [];
  const seenRuleIds = new Map<string, number>();

  for (const [listId, list] of Object.entries(table.lists ?? {})) {
    if (list.models.length === 0) {
      diagnostics.push({
        severity: "warning",
        code: "empty_model_chain",
        message: `Named model list "${listId}" is empty and cannot route requests until a model is added.`,
      });
      continue;
    }
    diagnostics.push(...validateChainEntries({ models: list.models, label: `Named model list "${listId}"` }));
  }

  if (table.default) {
    diagnostics.push(...validateListRef({ table, use: table.default, label: "Default route" }));
  }

  for (const [ruleIndex, rule] of rules.entries()) {
    const previousIndex = seenRuleIds.get(rule.id);
    if (previousIndex !== undefined) {
      diagnostics.push({
        severity: "error",
        code: "duplicate_rule_id",
        message: `Rule id "${rule.id}" is duplicated. Give each rule a unique id.`,
        ruleId: rule.id,
        ruleIndex,
        relatedRuleId: rule.id,
        relatedRuleIndex: previousIndex,
      });
    } else {
      seenRuleIds.set(rule.id, ruleIndex);
    }
    if (rule.role !== undefined) {
      diagnostics.push(
        ...validateRole({
          role: rule.role,
          label: `Rule "${rule.id}"`,
          rule,
          ruleIndex,
        }),
      );
    }
    if (rule.when.length === 0) {
      diagnostics.push({
        severity: "error",
        code: "empty_rule",
        message: `Rule "${rule.id}" has no conditions and is ignored. Add a condition or use the default route.`,
        ruleId: rule.id,
        ruleIndex,
      });
    }
    diagnostics.push(...validateListRef({ table, use: rule.use, label: `Rule "${rule.id}"`, rule, ruleIndex }));
    for (const [predicateIndex, predicate] of rule.when.entries()) {
      diagnostics.push(...validatePredicate({ rule, ruleIndex, predicate, predicateIndex }));
    }

    const providers = new Set(rule.when.map((predicate) => predicate.provider));
    for (const providerId of providers) {
      const relevant = rule.when.filter((predicate) => predicate.provider === providerId);
      if (relevant.length < 2) {
        continue;
      }
      const candidates = finiteCandidates(rule.when, providerId);
      if (candidates?.size === 0) {
        diagnostics.push({
          severity: "error",
          code: "conflicting_predicates",
          message: `Rule "${rule.id}" has conflicting ${providerId} conditions and can never match.`,
          ruleId: rule.id,
          ruleIndex,
        });
      }
    }
  }

  const invalidRuleIndexes = new Set(
    diagnostics
      .filter((diagnostic) => diagnostic.severity === "error" && diagnostic.ruleIndex !== undefined)
      .map((diagnostic) => diagnostic.ruleIndex as number),
  );

  for (let laterIndex = 0; laterIndex < rules.length; laterIndex += 1) {
    const later = rules[laterIndex];
    if (later.enabled === false || invalidRuleIndexes.has(laterIndex) || !hasConfiguredRoute(table, later.use)) {
      continue;
    }
    for (let earlierIndex = 0; earlierIndex < laterIndex; earlierIndex += 1) {
      const earlier = rules[earlierIndex];
      if (
        earlier.enabled === false ||
        invalidRuleIndexes.has(earlierIndex) ||
        !hasConfiguredRoute(table, earlier.use)
      ) {
        continue;
      }
      if (predicatesSubsume(earlier.when, later.when)) {
        diagnostics.push({
          severity: "warning",
          code: "shadowed_rule",
          message: `Rule "${later.id}" is unreachable because earlier rule "${earlier.id}" matches every context it covers. Move "${later.id}" above "${earlier.id}" or narrow "${earlier.id}".`,
          ruleId: later.id,
          ruleIndex: laterIndex,
          relatedRuleId: earlier.id,
          relatedRuleIndex: earlierIndex,
        });
        break;
      }
    }
  }

  const flowdownMatches = [
    {
      label: "planning",
      match: firstMatchingRule({
        table,
        context: FLOWDOWN_PLANNER_CONTEXT,
        invalidRuleIndexes,
      }),
    },
    {
      label: "compilation",
      match: firstMatchingRule({
        table,
        context: FLOWDOWN_COMPILER_CONTEXT,
        invalidRuleIndexes,
      }),
    },
  ];
  const stagesByRule = new Map<number, { rule: RoutingRule; labels: string[] }>();
  for (const { label, match } of flowdownMatches) {
    if (!match) {
      continue;
    }
    const existing = stagesByRule.get(match.index);
    if (existing) {
      existing.labels.push(label);
    } else {
      stagesByRule.set(match.index, { rule: match.rule, labels: [label] });
    }
  }
  for (const [ruleIndex, { rule, labels }] of stagesByRule) {
    // Planning and compilation share the Flowdown worker identity, so scope
    // is what keeps these two expensive stages independently routable. The
    // coordinator is a separate `coordinator` agent context and is not part of
    // this stage-collapse check.
    if (!labels.includes("planning") || !labels.includes("compilation")) {
      continue;
    }
    const contextList = `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
    diagnostics.push({
      severity: "warning",
      code: "flowdown_stages_collapsed",
      message: `Rule "${rule.id}" catches Flowdown ${contextList}. Use separate scope=reasoning and scope=coding worker rules before any broad task=job rule.`,
      ruleId: rule.id,
      ruleIndex,
    });
  }

  return diagnostics;
}

export function hasRoutingDiagnosticErrors(diagnostics: RoutingDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === "error");
}

/**
 * Identity of a diagnostic, independent of rule ORDER -- `ruleIndex` shifts
 * whenever rules are reordered, so it must not take part. Two errors are "the
 * same problem" when they share a code, the rule they sit on, and their text
 * (which carries the offending value).
 */
function diagnosticKey(diagnostic: RoutingDiagnostic): string {
  return [diagnostic.code, diagnostic.ruleId ?? "", diagnostic.message].join(" ");
}

/**
 * Errors `candidate` introduces that `baseline` did not already carry.
 *
 * The write gate is deliberately NON-REGRESSIVE rather than absolute. An
 * absolute gate means any newly added error-severity diagnostic retroactively
 * freezes every stored table that violates it: the invalid rules cannot be
 * repaired (each single-rule write still leaves the others invalid), and
 * unrelated edits -- the default chain, provider order -- become collateral.
 * That is a deadlock with no escape through the API, which is exactly what
 * `unknown_role` caused on 2026-07-30.
 *
 * Refusing only the errors a write INTRODUCES keeps the useful half of the
 * guard (you can never make the table worse) while always leaving a path to
 * make it better.
 */
export function newRoutingDiagnosticErrors(
  candidate: RoutingDiagnostic[],
  baseline: RoutingDiagnostic[],
): RoutingDiagnostic[] {
  const known = new Set(baseline.filter((diagnostic) => diagnostic.severity === "error").map(diagnosticKey));
  return candidate.filter((diagnostic) => diagnostic.severity === "error" && !known.has(diagnosticKey(diagnostic)));
}
