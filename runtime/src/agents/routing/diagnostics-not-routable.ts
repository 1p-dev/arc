/**
 * The write-time refusal for a chain that lists a model the operator keeps out
 * of automatic use (routable model lists plan, phase 3; canon/model-routability.ts).
 *
 * A fallback is an automatic choice, and so is every row of the default chain
 * and of an Auto pick's list, so none of them takes a model from the Not
 * routable list: it would never be picked there, and a chain that says it
 * would is a chain that lies. The first model of a rule's chain, and of a
 * routing profile's (a named list, which a harness agent runs on), is a choice
 * on purpose and stays allowed. The gate is the existing non-regressive one
 * (`newRoutingDiagnosticErrors`): it refuses what a write introduces, never a
 * table that already holds one, so an operator who moves a model down is never
 * locked out of repairing the chains that still name it.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingDiagnostic, RoutingListRef } from "../../config/types.model-routing.js";
import { canonicalModelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";

/** The entries of a chain the router would treat as automatic picks, as keys; `firstOnPurpose` spares the first. */
function automaticEntries(table: ModelRoutingConfig, use: RoutingListRef, firstOnPurpose: boolean): string[] {
  let entries: string[] = [];
  let autoPick = false;
  if ("auto" in use) {
    entries = use.models ?? [];
    autoPick = true;
  } else if ("models" in use) {
    entries = use.models;
  } else if ("list" in use) {
    entries = table.lists?.[use.list]?.models ?? [];
  }
  const automatic = firstOnPurpose && !autoPick ? entries.slice(1) : entries;
  return automatic.map((entry) =>
    canonicalModelKey(splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model),
  );
}

function refusal(label: string, key: string, where: string, rule?: { id: string; index: number }): RoutingDiagnostic {
  return {
    severity: "error",
    code: "model_not_routable_in_chain",
    message: `${label} lists ${key} ${where}, but ${key} is switched off for chat on Routing & Models → Chat & Rules, so it would never be picked there. Switch it on under Also used automatically first, or leave it out.`,
    ...(rule ? { ruleId: rule.id, ruleIndex: rule.index } : {}),
  };
}

export function notRoutableChainDiagnostics(
  table: ModelRoutingConfig,
  notRoutableModels: ReadonlySet<string>,
): RoutingDiagnostic[] {
  if (notRoutableModels.size === 0) {
    return [];
  }
  const found: RoutingDiagnostic[] = [];
  if (table.default) {
    const where = "auto" in table.default ? "among the models Auto may choose" : "in the default chain";
    for (const key of new Set(automaticEntries(table, table.default, false))) {
      if (notRoutableModels.has(key)) {
        found.push(refusal("Default route", key, where));
      }
    }
  }
  for (const [index, rule] of (table.rules ?? []).entries()) {
    const where = "auto" in rule.use ? "among the models Auto may choose" : "as a fallback";
    for (const key of new Set(automaticEntries(table, rule.use, true))) {
      if (notRoutableModels.has(key)) {
        found.push(refusal(`Rule "${rule.id}"`, key, where, { id: rule.id, index }));
      }
    }
  }
  // A named list is a routing profile too (`profiles.ts`): a harness agent runs on it whether or not any rule names it,
  // and its later models are fallbacks it moves to by itself (review of lane W, finding 1). One the default or a rule
  // uses was read through it above, at least as strictly, so it is not said twice.
  const readAbove = new Set(
    [table.default, ...(table.rules ?? []).map((rule) => rule.use)].flatMap((use) =>
      use && "list" in use ? [use.list] : [],
    ),
  );
  for (const [id, list] of Object.entries(table.lists ?? {})) {
    if (readAbove.has(id)) {
      continue;
    }
    for (const key of new Set(automaticEntries(table, { list: id }, true))) {
      if (notRoutableModels.has(key)) {
        found.push(refusal(`Routing profile "${list.label?.trim() || id}"`, key, "as a fallback"));
      }
    }
  }
  return found;
}
