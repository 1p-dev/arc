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
  if ("auto" in use) return use.models ?? [];
  if ("models" in use) return use.models;
  // Capability and need routes resolve against the catalogue on the server.
  if ("role" in use || "need" in use) return [];
  return table.lists?.[use.list]?.models ?? [];
}

/**
 * How to name a route that names no model: a pick by need ("Cheap pick") or a
 * capability role ("Role: coding"). The runtime answers both from the catalogue
 * and the connected providers, so they list no models here, yet they route:
 * undefined for a route of models or a named list.
 */
export function catalogueRouteLabel(use: RoutingListRef | undefined): string | undefined {
  if (!use) return undefined;
  if ("auto" in use) return use.models && use.models.length > 0 ? undefined : "Auto pick";
  if ("need" in use) return use.need === "fast" ? "Fast pick" : "Cheap pick";
  if ("role" in use) return `Role: ${use.role}${use.provider ? ` on ${use.provider}` : ""}`;
  return undefined;
}

/**
 * Spell a routing-list entry for display.
 *
 * A qualified entry (`provider/model`) is shown as written. So is a bare one
 * (no `provider/`): the runtime no longer reads a bare id against a default
 * provider written in code. The router resolves it through the model
 * catalogue, to the one model that answers to it, and drops it when several
 * do. The UI cannot see that catalogue reading, so it shows the entry as the
 * operator wrote it rather than guess a provider (#573 was the UI guessing).
 * Surfaces that write chains refuse a bare id that names no single model, so
 * new entries arrive qualified.
 */
export function qualifyRoutingModel(entry: string): string {
  return entry.trim();
}

/** First explicit model shown for an agent, falling back to the table default,
 *  spelled as the router will dispatch it. */
export function resolveAgentDisplayModel(
  table: RoutingTable,
  agentId: string,
): string | undefined {
  const agentRule = findAgentRule(table, agentId);
  if (agentRule?.enabled !== false) {
    const agentModel = listRefModels(table, agentRule?.use)[0];
    if (agentModel) return qualifyRoutingModel(agentModel);
  }
  const fallback = listRefModels(table, table.default)[0];
  return fallback ? qualifyRoutingModel(fallback) : undefined;
}
