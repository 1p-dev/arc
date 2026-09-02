import {
  DEV_FAKE_MODELS,
  devFakeAgentId,
  devFakeModelRef,
  isDevFakeAgentId,
} from "./catalog.js";

export interface DevFakeRoutingRule {
  id: string;
  enabled?: boolean;
  when: Array<{ provider: string; op?: string; value: string | string[] }>;
  role?: string;
  use: { list: string } | { models: string[] };
}

export interface DevFakeRoutingTable {
  rules?: DevFakeRoutingRule[];
  [key: string]: unknown;
}

function exactAgentRuleId(rule: DevFakeRoutingRule): string | undefined {
  if (rule.when.length !== 1 || rule.when[0]?.provider !== "agent") {
    return undefined;
  }
  const raw = rule.when[0].value;
  if (Array.isArray(raw)) {
    return raw.length === 1 ? raw[0] : undefined;
  }
  return raw;
}

function isDevFakeAgentRule(rule: DevFakeRoutingRule): boolean {
  const agentId = exactAgentRuleId(rule);
  return Boolean(agentId && isDevFakeAgentId(agentId));
}

/**
 * Put fixture-owned, exact-agent routes first while preserving every unrelated
 * rule's relative order. Fake agents must never fall through to a paid model.
 */
export function applyDevFakeRoutingMutations(
  table: DevFakeRoutingTable,
  enabled: boolean,
): { table: DevFakeRoutingTable; changed: boolean } {
  const existingRules = Array.isArray(table.rules) ? table.rules : [];
  const unrelatedRules = existingRules.filter((rule) => !isDevFakeAgentRule(rule));
  const desiredRules: DevFakeRoutingRule[] = enabled
    ? DEV_FAKE_MODELS.map((model) => {
        const agentId = devFakeAgentId(model);
        return {
          id: `agent-${agentId}`,
          enabled: true,
          when: [{ provider: "agent", value: agentId }],
          use: { models: [devFakeModelRef(model)] },
        };
      })
    : [];
  const nextRules = [...desiredRules, ...unrelatedRules];

  if (JSON.stringify(existingRules) === JSON.stringify(nextRules)) {
    return { table, changed: false };
  }

  const nextTable: DevFakeRoutingTable = { ...table };
  if (nextRules.length > 0 || Object.hasOwn(table, "rules")) {
    nextTable.rules = nextRules;
  } else {
    delete nextTable.rules;
  }
  return { table: nextTable, changed: true };
}
