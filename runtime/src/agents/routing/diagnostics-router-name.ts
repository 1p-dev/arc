/**
 * The write-time refusal for a chain that names a model on a router's own name while the router answers through its
 * synced accounts (`router-name-entries.ts`): the entry would be skipped on every turn.
 *
 * It reads the default and the rules, and a named list through the one that uses it. What a coding harness may start on
 * is left alone, since a harness has an account list of its own: a rule for a harness, a rule's entry that names one
 * (`[harness=claude]`) and the plain entries beside it, and a list nothing here uses. No harness starts on the default.
 */

import { CHAIN_ENTRY_NATIVE_HARNESS, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { HARNESS_IDS } from "../../canon/harnesses/index.js";
import type { ModelRoutingConfig, RoutingDiagnostic, RoutingRule } from "../../config/types.model-routing.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { listRefModels } from "./list-ref.js";
import { compilePredicate, matchesPredicate } from "./providers.js";
import type { RouterNameCheck } from "./router-name-entries.js";

/** The `provider/model` refs of these entries that are written on a router's own name, each once. */
function routerNameRefs(entries: readonly string[], isRouterName: RouterNameCheck): string[] {
  const refs = entries.map((entry) => splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model);
  return [...new Set(refs)].filter((ref) => {
    const slash = ref.indexOf("/");
    return slash > 0 && isRouterName(ref.slice(0, slash));
  });
}

/** Whether a rule's `scope` condition takes in a coding harness, however it is written. */
function isForHarness(rule: RoutingRule): boolean {
  return rule.when.some((predicate) => {
    if (predicate.provider !== "scope") {
      return false;
    }
    const { compiled } = compilePredicate(predicate);
    return HARNESS_IDS.some((id) => matchesPredicate(compiled, { scope: harnessRoutingScope(id) }));
  });
}

/**
 * The entries of a rule that only Arc's own turns run on. Once one entry names a harness, a harness agent the rule
 * matches starts on the plain ones too (`readStartCandidateEntries`), so only those written for Arc itself are left.
 */
function entriesForArcAlone(entries: readonly string[]): string[] {
  const harnessOf = (entry: string) => splitTrailingThinkingLevel(entry).harness;
  const namesHarness = entries.some((entry) => harnessOf(entry) !== undefined);
  return entries.filter((entry) => !namesHarness || harnessOf(entry) === CHAIN_ENTRY_NATIVE_HARNESS);
}

function refusal(label: string, ref: string, rule?: { id: string; index: number }): RoutingDiagnostic {
  return {
    severity: "error",
    code: "router_name_in_chain",
    message: `${label} lists ${ref}, which names the router and not one of its accounts, so it would be skipped. Choose the model on one of the router's accounts instead.`,
    ...(rule ? { ruleId: rule.id, ruleIndex: rule.index } : {}),
  };
}

export function routerNameDiagnostics(table: ModelRoutingConfig, isRouterName: RouterNameCheck): RoutingDiagnostic[] {
  const found = routerNameRefs(listRefModels(table, table.default), isRouterName).map((ref) =>
    refusal("Default route", ref),
  );
  for (const [index, rule] of (table.rules ?? []).entries()) {
    if (!isForHarness(rule)) {
      const entries = entriesForArcAlone(listRefModels(table, rule.use));
      found.push(
        ...routerNameRefs(entries, isRouterName).map((ref) =>
          refusal(`Rule "${rule.id}"`, ref, { id: rule.id, index }),
        ),
      );
    }
  }
  return found;
}
