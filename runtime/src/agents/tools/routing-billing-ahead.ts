/**
 * Which rows that bill per use a chain write would put ahead of the rows in the operator's plan: the routing tool's
 * billing card (`routing.ts`) and the routing profile writes (`routing-profiles.ts`, `agent-harness/update.ts`) ask the
 * same question, so it is answered once.
 */

import { isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { DecidingLevel } from "../../canon/model-routability.js";
import { loadConfig } from "../../config/config.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { parseModelRef } from "../model-selection.js";
import {
  billingRowsPutAhead,
  type ChatRouteTarget,
  chainAt,
  chainRowKey,
  type RoutingTable,
} from "./routing-chain-order.js";

export type BillingRow = {
  provider: string;
  id: string;
  name?: string;
  billing?: string;
  connected?: boolean;
  decidedBy?: DecidingLevel;
};

/**
 * The rows a chain write would put ahead of the rows in the operator's plan, from the runtime's answers: the table
 * as it stands (`routing.get`) and how each row bills (`models.list`, through the canon's `phraseCanBill`). A row
 * in a plan used automatically for chat elsewhere counts, so a route of keys alone on an instance with a plan asks.
 */
export async function billingPutAhead(
  target: ChatRouteTarget,
  models: string[],
  /** The chain the write replaces, when it is no route of the table's (a routing profile's models). */
  replaces?: readonly string[],
): Promise<{ ahead: BillingRow[]; exists: boolean }> {
  const { table, listed } = await withLoopbackGateway(async (client) => {
    const [state, list] = await Promise.all([
      client.request<{ table?: RoutingTable }>("routing.get", {}),
      client.request<{ models?: BillingRow[] }>("models.list", {}),
    ]);
    return { table: state?.table ?? {}, listed: Array.isArray(list?.models) ? list.models : [] };
  });
  const rows = new Map<string, BillingRow>();
  for (const row of listed) {
    if (typeof row?.provider === "string" && typeof row.id === "string") {
      rows.set(modelKey(row.provider, row.id).toLowerCase(), row);
    }
  }
  const canBill = (key: string): boolean | undefined => {
    const billing = rows.get(key)?.billing;
    return isBillingPhrase(billing) ? phraseCanBill(billing) : undefined;
  };
  // Each entry as the router reads it (a provider's alias, a bare id, a level or an account on it), so no spelling of
  // a row that bills passes as one the check does not know.
  const cfg = loadConfig();
  const rowOf = (entry: string): string => {
    const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model;
    const ref = parseModelRef(bare, undefined, cfg);
    return ref ? modelKey(ref.provider, ref.model) : bare;
  };
  const current = replaces ? { chain: [...replaces], exists: true } : chainAt(table, target);
  const before = current.chain.map(rowOf);
  // A route that names no row this instance knows runs on what the router picks by itself, which the instance's
  // plan leads when it has one: a row that bills put there is ahead of that plan.
  const planElsewhere =
    before.every((entry) => canBill(chainRowKey(entry)) === undefined) &&
    listed.some(
      (row) =>
        row.connected === true &&
        isBillingPhrase(row.billing) &&
        !phraseCanBill(row.billing) &&
        (row.decidedBy === "nothing" || row.decidedBy === "allowed"),
    );
  const ahead = billingRowsPutAhead({ before, after: models.map(rowOf), canBill, planElsewhere });
  return { ahead: ahead.flatMap((key) => rows.get(key) ?? []), exists: current.exists };
}
