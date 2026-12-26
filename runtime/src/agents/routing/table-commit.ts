/**
 * The one gate every write of the whole routing table passes (`routing.set`, and the routing profile calls): the table
 * is validated, its new semantic errors are refused, and it is written with the migration stamp kept and the change
 * announced. The gate is non-regressive: it refuses the errors this write would introduce, not every error the table
 * happens to carry, since an absolute gate deadlocks a table that is already invalid (the offending rules cannot be
 * repaired one at a time) and makes unrelated edits collateral. A store that cannot be read yields an empty baseline,
 * which falls back to the strict gate.
 */

import type { ModelRoutingConfig, RoutingDiagnostic } from "../../config/types.model-routing.js";
import { ModelRoutingSchema } from "../../config/zod-schema.model-routing.js";
import { agentNamedAccountRefusal } from "../auth-profiles/agent-named-account.js";
import { settleAgentNamedEntries } from "./agent-named-entries.js";
import { diagnoseRoutingTable, newRoutingDiagnosticErrors } from "./diagnostics.js";
import { emitRouteEvent } from "./events.js";
import { readRouterNameCheck } from "./router-name-entries.js";
import { readNotRoutableModelKeys, readRoutingTable, writeRoutingTable } from "./store.js";

export type RoutingTableCommit =
  | { ok: true; diagnostics: RoutingDiagnostic[] }
  | { ok: false; reason: "invalid"; message: string }
  /** An agent's write names an account only a person may pick. */
  | { ok: false; reason: "agent-named-account"; message: string }
  | { ok: false; reason: "introduces-errors"; diagnostics: RoutingDiagnostic[]; introduced: RoutingDiagnostic[] };

/**
 * Throws only when the store cannot be written. `defaultFromOffer` is for the write that takes Arc's offer, and only it:
 * a table that comes with the field is a page or a tool handing back what it read. `byOperator` says the write is the
 * operator's own; left out, it is an agent's (`agent-named-entries.ts`).
 */
export function commitRoutingTable(
  raw: unknown,
  opts: { defaultFromOffer?: string; byOperator?: boolean } = {},
): RoutingTableCommit {
  const parsed = ModelRoutingSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "invalid", message: parsed.error.message };
  }
  // A fallback is an automatic choice, so the write refuses a model the operator keeps out of automatic use.
  const notRoutableModels = readNotRoutableModelKeys();
  const isRouterName = readRouterNameCheck();
  const diagnostics = diagnoseRoutingTable(parsed.data, notRoutableModels, isRouterName);
  let existing: ModelRoutingConfig | undefined;
  let baseline: RoutingDiagnostic[] = [];
  try {
    existing = readRoutingTable();
    baseline = diagnoseRoutingTable(existing, notRoutableModels, isRouterName);
  } catch {
    existing = undefined;
    baseline = [];
  }
  const introduced = newRoutingDiagnosticErrors(diagnostics, baseline);
  if (introduced.length > 0) {
    return { ok: false, reason: "introduces-errors", diagnostics, introduced };
  }
  const named = settleAgentNamedEntries({
    before: existing,
    after: parsed.data,
    byOperator: opts.byOperator === true,
    refusal: agentNamedAccountRefusal,
  });
  if (!named.ok) {
    return { ok: false, reason: "agent-named-account", message: `${named.message} Nothing was written.` };
  }
  // Preserve the migration stamp, and where the default came from while its first entry is the same (the store drops it
  // otherwise); the table replace is otherwise total.
  writeRoutingTable({
    ...parsed.data,
    defaultFromOffer: opts.defaultFromOffer ?? existing?.defaultFromOffer,
    agentNamed: named.agentNamed,
    migratedFrom: existing?.migratedFrom,
  });
  // Live UI surfaces (composer default label, catch-all summary cards) re-resolve: a provider re-order changes the
  // implicit default without any config.changed signal.
  emitRouteEvent({ type: "route.table_updated" });
  return { ok: true, diagnostics };
}
