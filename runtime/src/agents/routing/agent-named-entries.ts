/**
 * Which entries of the routing table that name an account (`provider/model@account`) an agent wrote. An account used
 * only when picked is used when a person picks it, so an entry a person wrote may use it and an agent's may not. The
 * table's one write gate (`table-commit.ts`) asks this on every write: it refuses an agent's new entry that names such
 * an account, or a route it points at a list that does, and it keeps which entries are an agent's, since an account can
 * become one used only when picked later. Pure.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingListRef, RoutingRule } from "../../config/types.model-routing.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { listRefModels } from "./list-ref.js";

/** An entry that names an account as `provider/model@account`, its level and harness off; undefined for any other. */
export function accountNamingRef(entry: string): { ref: string; account: string } | undefined {
  const { model, profile } = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref);
  return profile ? { ref: `${model}@${profile}`, account: profile } : undefined;
}

/** A rule's conditions as one text, the same however their fields are ordered and whether `eq` is written or not. */
function conditionsOf(when: RoutingRule["when"]): string {
  return JSON.stringify(when.map(({ provider, op, value }) => [provider, op ?? "eq", value]));
}

type Place = {
  /** Every entry it runs, a list it points at included. */
  runs: string[];
  /** Where the entries it runs are written: here, or the list it points at. */
  source: string;
  /** What it applies to: a rule an agent gives other conditions is a new use of its entries. */
  scope: string;
  /** A rule that is off runs nothing. */
  off: boolean;
};

function placesOf(table: ModelRoutingConfig): Map<string, Place> {
  const places = new Map<string, Place>();
  const placeOf = (key: string, use: RoutingListRef | undefined) => ({
    runs: listRefModels(table, use),
    source: use && "list" in use ? `list:${use.list}` : key,
    scope: "",
    off: false,
  });
  for (const [id, list] of Object.entries(table.lists ?? {})) {
    places.set(`list:${id}`, placeOf(`list:${id}`, { models: list.models }));
  }
  for (const rule of table.rules ?? []) {
    const key = `rule:${rule.id}`;
    places.set(key, { ...placeOf(key, rule.use), scope: conditionsOf(rule.when), off: rule.enabled === false });
  }
  places.set("default", placeOf("default", table.default));
  return places;
}

const refsOf = (entries: readonly string[]) => entries.flatMap((entry) => accountNamingRef(entry) ?? []);

/** The account of the first of `entries` that an agent may not name and that `known` does not hold already, refused. */
export function newAccountNameRefusal(
  entries: readonly string[],
  known: readonly string[],
  refusal: (account: string) => string | undefined,
): string | undefined {
  const had = new Set(refsOf(known).map((named) => named.ref));
  for (const { ref, account } of refsOf(entries)) {
    const message = had.has(ref) ? undefined : refusal(account);
    if (message) {
      return message;
    }
  }
  return undefined;
}

/** What a rule or the default runs now, for a write that keeps its conditions; none for one that is off or changes them. */
export function entriesRunNow(
  table: ModelRoutingConfig,
  place: { rule: (rule: RoutingRule) => boolean; when: RoutingRule["when"] } | "default",
): string[] {
  if (place === "default") {
    return listRefModels(table, table.default);
  }
  const rule = (table.rules ?? []).find(place.rule);
  return rule && rule.enabled !== false && conditionsOf(rule.when) === conditionsOf(place.when)
    ? listRefModels(table, rule.use)
    : [];
}

export type AgentNamedEntries = Record<string, string[]>;

export function settleAgentNamedEntries(params: {
  before: ModelRoutingConfig | undefined;
  after: ModelRoutingConfig;
  byOperator: boolean;
  /** Why an agent may not name an account (`auth-profiles/agent-named-account.ts`). */
  refusal: (account: string) => string | undefined;
}): { ok: true; agentNamed?: AgentNamedEntries } | { ok: false; message: string } {
  const before = placesOf(params.before ?? {});
  const marked = params.before?.agentNamed ?? {};
  const agentNamed: AgentNamedEntries = {};
  for (const [key, place] of placesOf(params.after)) {
    const was = before.get(key);
    const sameUse = was !== undefined && was.scope === place.scope;
    if (!params.byOperator && !place.off) {
      const message = newAccountNameRefusal(place.runs, sameUse && !was.off ? was.runs : [], params.refusal);
      if (message) {
        return { ok: false, message };
      }
    }
    // An entry kept in its place stays whose it was, moved out of the list the place pointed at included.
    // Re-enabling a disabled rule or changing a rule's conditions by an agent starts a new use of its entries.
    const kept = was && (params.byOperator || (sameUse && !(was.off && !place.off))) ? was : undefined;
    const had = new Set(refsOf(kept?.runs ?? []).map((named) => named.ref));
    const agents = refsOf(place.runs)
      .map((named) => named.ref)
      .filter((ref) =>
        kept && had.has(ref)
          ? marked[key]?.includes(ref) === true || marked[kept.source]?.includes(ref) === true
          : !params.byOperator,
      );
    if (agents.length > 0) {
      agentNamed[key] = [...new Set(agents)];
    }
  }
  return { ok: true, ...(Object.keys(agentNamed).length > 0 ? { agentNamed } : {}) };
}
