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

/**
 * The provider the router assumes for a routing entry with no `provider/`.
 *
 * Mirrors `DEFAULT_PROVIDER` in `easyclaw/src/agents/defaults.ts`, consumed by
 * `resolveModelRefFromString` at `routing/router.ts:407`. Same situation as
 * `modelKey` in `@/lib/modelKey`: the UI cannot import the gateway package, so
 * the rule is duplicated, and the duplication is the thing to watch. If the
 * gateway's default provider changes, this changes with it, or the display
 * names a provider the router never dispatches to.
 *
 * What is NOT mirrored, deliberately: the router also consults a model alias
 * index built from config (`buildModelAliasIndex`), which no RPC exposes to the
 * UI, and normalises provider and model ids. An aliased bare entry therefore
 * displays as `anthropic/<alias>` here while the router dispatches the alias's
 * target. That gap is named rather than guessed at; closing it needs the
 * gateway to emit the compiled chain (filed as the follow-up to #573).
 */
export const ROUTING_DEFAULT_PROVIDER = "anthropic";

/**
 * Spell a routing-list entry the way the router will dispatch it.
 *
 * A bare id is not a key: `models.list` carries the same id under more than
 * one provider with different context windows (#573). The router never runs
 * a bare entry bare -- it supplies the default provider -- but this display
 * path used to hand the raw string on, so the UI then picked a catalogue row
 * by coin-flip for a model the router had already decided the provider of.
 */
export function qualifyRoutingModel(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return trimmed;
  // Anything carrying a slash is either already qualified or malformed
  // (`openai/`, `/model`), and the router rejects the malformed ones as
  // unparseable rather than defaulting them. Pass both through untouched; only
  // a genuinely bare id gets the provider the router would give it.
  if (trimmed.includes("/")) return trimmed;
  return `${ROUTING_DEFAULT_PROVIDER}/${trimmed}`;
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
