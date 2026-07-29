import type {
  RoutingListRef,
  RoutingRule,
  RoutingTable,
} from "./routing";

/** Find the rule that is exactly "agent == <id>" (the per-agent chain). */
export function findAgentRule(
  table: RoutingTable,
  agentId: string,
): RoutingRule | undefined {
  return table.rules?.find(
    (rule) =>
      rule.when.length === 1 &&
      rule.when[0]?.provider === "agent" &&
      rule.when[0]?.op !== "matches" &&
      (Array.isArray(rule.when[0]?.value)
        ? rule.when[0].value[0]
        : rule.when[0]?.value) === agentId,
  );
}

/** Models of a ListRef, resolving named lists against the table. */
export function listRefModels(
  table: RoutingTable,
  use: RoutingListRef | undefined,
): string[] {
  if (!use) return [];
  if ("models" in use) return use.models;
  // Capability routes resolve against catalogue grades on the server.
  if ("role" in use) return [];
  return table.lists?.[use.list]?.models ?? [];
}

/** First explicit model shown for an agent, falling back to the table default. */
export function resolveAgentDisplayModel(
  table: RoutingTable,
  agentId: string,
): string | undefined {
  const agentRule = findAgentRule(table, agentId);
  if (agentRule?.enabled !== false) {
    const agentModel = listRefModels(table, agentRule?.use)[0];
    if (agentModel) return agentModel;
  }
  return listRefModels(table, table.default)[0];
}
