/**
 * A chat route's chain in the routing table, and whether an agent's write puts
 * a row that can bill ahead of the rows in the operator's plan (the routing
 * experience, lane 8a: a write that changes what bills first is a surprise
 * bill, so the operator approves it on the `model-default` card; a write that
 * puts a plan row first stays free).
 *
 * The routing tool writes a chain here and the card's approval writes the same
 * chain the same way (`agents/tools/model-defaults.ts`). How each row bills is
 * the runtime's answer (`models.list`, a kind's lists), asked through the
 * canon's `phraseCanBill`; this module only compares two orders.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { RankedModelNeed } from "../../catalog/curated-models.js";
import type { RoutingOnLimit } from "../../config/types.model-routing.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";

export type ListRef =
  | { list: string }
  | { models: string[] }
  | { role: string; provider?: string }
  | { need: RankedModelNeed }
  | { auto: true; models?: string[] };

export interface RoutingRule {
  id: string;
  enabled?: boolean;
  when: Array<{ provider: string; op?: string; value: string | string[] }>;
  role?: string;
  use: ListRef;
  /** A harness rule's choice at an account's limit (`RoutingOnLimit`): kept through every rewrite of the rule. */
  onLimit?: RoutingOnLimit;
}

export interface RoutingTable {
  lists?: Record<string, { label?: string; models: string[] }>;
  rules?: RoutingRule[];
  default?: ListRef;
  /** Operator provider priority -- leads the implicit default. */
  providerOrder?: string[];
  /** The operator's guidance for Auto, read with every Auto choice. */
  autoNote?: string;
  migratedFrom?: string;
}

/** Where a chat chain is written, as the card carries it: `default`, `agent:<id>` or `rule:<id>`. */
export type ChatRouteTarget = string;

/** The rule that is an agent's own route: one condition, on the agent. */
export function agentRuleIndex(rules: readonly RoutingRule[], agentId: string): number {
  return rules.findIndex(
    (rule) =>
      rule.when.length === 1 &&
      rule.when[0]?.provider === "agent" &&
      (Array.isArray(rule.when[0]?.value) ? rule.when[0].value[0] : rule.when[0]?.value) === agentId,
  );
}

/** The models a route lists in order: its own chain, or a named list's. A need, a role or Auto is no order. */
function modelsOf(table: RoutingTable, use: ListRef | undefined): string[] {
  if (!use) {
    return [];
  }
  if ("models" in use && !("auto" in use)) {
    return use.models;
  }
  if ("list" in use) {
    return table.lists?.[use.list]?.models ?? [];
  }
  return [];
}

/**
 * The chain a target routes on now, and whether the target has a route of its own. An agent or a rule without one
 * runs on the default route, so that is what a new one is compared with.
 */
export function chainAt(table: RoutingTable, target: ChatRouteTarget): { chain: string[]; exists: boolean } {
  const fallback = modelsOf(table, table.default);
  if (target === "default") {
    return { chain: fallback, exists: true };
  }
  const rules = table.rules ?? [];
  const index = target.startsWith("agent:")
    ? agentRuleIndex(rules, target.slice("agent:".length))
    : rules.findIndex((rule) => rule.id === target.slice("rule:".length));
  return index >= 0 ? { chain: modelsOf(table, rules[index]?.use), exists: true } : { chain: fallback, exists: false };
}

/**
 * The table with `use` as the target's route: what the routing tool's set_default and set_agent write, and what an
 * approved chat-route card writes. An empty chain clears the route. A rule's route is written only on a rule that
 * exists: a new rule carries conditions a card does not.
 */
export function withRouteAt(table: RoutingTable, target: ChatRouteTarget, use: ListRef): RoutingTable {
  const clears = "models" in use && !("auto" in use) && use.models.length === 0;
  if (target === "default") {
    if (clears) {
      const { default: _cleared, ...rest } = table;
      return rest;
    }
    if ("models" in use && !("auto" in use) && table.default && "list" in table.default) {
      const id = table.default.list;
      return { ...table, lists: { ...table.lists, [id]: { ...table.lists?.[id], models: use.models } } };
    }
    return { ...table, default: use };
  }
  const rules = [...(table.rules ?? [])];
  if (target.startsWith("agent:")) {
    const agentId = target.slice("agent:".length);
    const index = agentRuleIndex(rules, agentId);
    const existing = index >= 0 ? rules[index] : undefined;
    if (clears) {
      if (existing) {
        rules.splice(index, 1);
      }
      return { ...table, rules };
    }
    const rule: RoutingRule = {
      id: existing?.id ?? `agent-${agentId}`,
      when: [{ provider: "agent", value: agentId }],
      role: existing?.role,
      use,
    };
    if (existing) {
      rules[index] = rule;
    } else {
      rules.push(rule);
    }
    return { ...table, rules };
  }
  const ruleId = target.slice("rule:".length);
  const index = rules.findIndex((rule) => rule.id === ruleId);
  const existing = rules[index];
  if (index < 0 || !existing) {
    throw new Error(`there is no routing rule ${ruleId}`);
  }
  rules[index] = { ...existing, use };
  return { ...table, rules };
}

/** A chain entry as a row: its `provider/model`, without a level or an account, in lower case. */
export function chainRowKey(entry: string): string {
  return splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model.trim().toLowerCase();
}

/**
 * The rows that can bill which a write puts ahead of the rows in a plan: those before the first row that cannot
 * bill in the new order, and not before it in the old one. None when no row of either order, nor any row the
 * instance uses automatically (`planElsewhere`), is in a plan: an instance with keys alone has no plan to bill
 * ahead of. `canBill` is the runtime's answer for a row (its billing phrase through the canon's `phraseCanBill`);
 * a row it does not know (not connected, not in the catalogue) cannot serve and is passed over.
 */
export function billingRowsPutAhead(params: {
  before: readonly string[];
  after: readonly string[];
  canBill: (rowKey: string) => boolean | undefined;
  planElsewhere?: boolean;
}): string[] {
  const lead = (order: readonly string[]) => {
    const rows: string[] = [];
    for (const entry of order) {
      const key = chainRowKey(entry);
      const bills = params.canBill(key);
      if (bills === undefined) {
        continue;
      }
      if (!bills) {
        return { rows, plan: true };
      }
      if (!rows.includes(key)) {
        rows.push(key);
      }
    }
    return { rows, plan: false };
  };
  const before = lead(params.before);
  const after = lead(params.after);
  if (!before.plan && !after.plan && params.planElsewhere !== true) {
    return [];
  }
  return after.rows.filter((key) => !before.rows.includes(key));
}
