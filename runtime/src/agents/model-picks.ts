// Picking a model by need, for this instance and its accounts.
//
// A background job that is not the chat itself (Fold's summaries, a chat
// title) asks the Model Router for a need, `fast` or `cheap`, instead of the
// chat's model. The catalogue ranks the rows (`curatedPicksForNeed` in
// catalog/curated-models.ts); this module supplies what only the instance
// knows: which providers are connected and in what order (the router's
// implicit-default order, passed in), which of them are served on a plan
// (`isSubscriptionServed`, the one account-plan predicate), and the
// operator's own choice (`agents.defaults.modelPicks`). The router turns the
// answer into a chain like any other (routing/router.ts, the need tier).

import { formatChainEntry, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { curatedPicksForNeed, type RankedModelNeed } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { isSubscriptionServed } from "./tools/model-billing.js";

/** How many entries a need's chain carries: a primary and two fallbacks, as the implicit default does. */
export const NEED_CHAIN_CAP = 3;

/**
 * How many ranked rows go to the router before it drops the flagged and the
 * unconnected and keeps NEED_CHAIN_CAP: enough that a few flags cannot empty
 * the chain, few enough to compile on every call.
 */
const NEED_ENTRY_CAP = 8;

/**
 * How long a provider's plan answer is reused. `isSubscriptionServed` reads the
 * auth store, and a need is resolved for every Fold summary; an account
 * connected or signed out is seen within this window.
 */
const PLAN_ANSWER_TTL_MS = 10_000;

const planAnswers = new Map<string, { onPlan: boolean; at: number }>();

function servedOnPlan(provider: string, now: number): boolean {
  const cached = planAnswers.get(provider);
  if (cached && now - cached.at < PLAN_ANSWER_TTL_MS) {
    return cached.onPlan;
  }
  const onPlan = isSubscriptionServed(provider);
  planAnswers.set(provider, { onPlan, at: now });
  return onPlan;
}

/** The operator's own pick for a need (`agents.defaults.modelPicks`), as written, or undefined. */
export function configuredModelPick(cfg: EasyConfig | undefined, need: RankedModelNeed): string | undefined {
  const entry = cfg?.agents?.defaults?.modelPicks?.[need];
  const trimmed = typeof entry === "string" ? entry.trim() : "";
  return trimmed || undefined;
}

/**
 * The chain entries for a need, best first, in the chain-entry grammar
 * (`<provider>/<model>[<level>]`), so each carries the effort it runs at. The
 * operator's pick, when set, leads; the catalogue's ranking follows as its
 * fallbacks, so a pick whose provider is not connected (or whose model has
 * gone) falls through to the catalogue's answer when the router compiles the
 * chain. Empty when nothing connected can serve the need.
 */
export function needChainEntries(params: {
  cfg: EasyConfig | undefined;
  need: RankedModelNeed;
  /** The connected providers, in the order the implicit default tries them. */
  orderedProviders: readonly string[];
  now?: number;
}): string[] {
  const now = params.now ?? Date.now();
  const plan = new Set(params.orderedProviders.filter((provider) => servedOnPlan(provider, now)));
  const ranked = curatedPicksForNeed(params.need, { providers: params.orderedProviders, servedOnPlan: plan }).map(
    (pick) => formatChainEntry(`${pick.provider}/${pick.id}`, pick.effort),
  );
  const override = configuredModelPick(params.cfg, params.need);
  if (!override) {
    return ranked.slice(0, NEED_ENTRY_CAP);
  }
  const overrideRef = splitTrailingThinkingLevel(override).ref;
  return [override, ...ranked.filter((entry) => splitTrailingThinkingLevel(entry).ref !== overrideRef)].slice(
    0,
    NEED_ENTRY_CAP,
  );
}

/** @internal -- unit tests only */
export function resetModelPicksForTests(): void {
  planAnswers.clear();
}
