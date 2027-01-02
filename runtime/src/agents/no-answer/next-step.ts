/**
 * The next step the no-answer card offers: a model an account of this chat's own pool can serve now. Each is judged by
 * the one availability verdict, so the card never names an account the chat's next turn would refuse.
 */

import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import { isPlayerOnePlanProvider } from "../../canon/player-one-plans.js";
import { blendedPricePerMillion } from "../../catalog/catalogue-format.js";
import {
  curatedBareModelCandidates,
  curatedProviderAccount,
  curatedProviderBilling,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
  recommendedModelForProvider,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { storedProfileBill } from "../auth-profiles/may-bill.js";
import { billingPhraseOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import type { KeyThatCouldServe } from "../model-fallback-routable.js";
import { modelKey } from "../model-key.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { accountDeclinesModel } from "../providers/model-declined-by-accounts.js";
import { readAccountPool } from "../routing/pools-store.js";
import { nearestOfferedModel } from "../routing/router.js";
import { readUnavailableModelKeys } from "../routing/store.js";
import { accountNameForStep, providerNames } from "./accounts.js";
import type { NoAnswerBill, NoAnswerWay } from "./types.js";

/** What the card may lead with. Each is one decision, kept here so that it is changed in one place. */
export const NEXT_STEP_RULES = {
  /** A plan already on for chat may lead, also where nobody says whether usage past it bills. */
  planThatMayBill: true,
  /** When the asked model's provider has nothing left, another provider's model may lead. */
  anotherProvider: true,
} as const;

type ModelRef = { provider: string; model: string };

export type NextStepParams = {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore;
  poolId: string;
  asked: ModelRef;
  /** Models this turn asked already, as `provider/model`. */
  tried: ReadonlySet<string>;
  /** Whether a model can carry the turn: its images, its tools, its length. */
  carries: (ref: ModelRef) => boolean;
  /** Keys kept out of automatic use that could answer now. */
  keys: readonly KeyThatCouldServe[];
  context?: AvailabilityContext;
  now: number;
};

export function modelName(ref: ModelRef): string {
  if (isPlayerOnePlanProvider(ref.provider)) {
    return providerNames(ref.provider).product;
  }
  const findRow = (provider: string, id: string) =>
    curatedRowsForProvider(provider).find((row) => row.id === id || row.otherIds?.includes(id));
  const direct = findRow(ref.provider, ref.model);
  if (direct) {
    return direct.name;
  }
  const slash = ref.model.lastIndexOf("/");
  const bare = slash >= 0 ? ref.model.slice(slash + 1) : ref.model;
  if (slash > 0) {
    const prefix = ref.model.slice(0, slash);
    const prefixed = findRow(prefix, bare);
    if (prefixed && curatedProviderAccount(prefix)?.plan !== "always") {
      return prefixed.name;
    }
  }
  const makerNames = new Set<string>();
  for (const candidate of curatedBareModelCandidates(bare)) {
    if (curatedProviderAccount(candidate.provider)?.plan === "always") {
      continue;
    }
    const match = curatedRowsForProvider(candidate.provider).find((row) => row.id === candidate.id);
    if (match && !match.inheritsFrom) {
      makerNames.add(match.name);
    }
  }
  return makerNames.size === 1 ? [...makerNames][0] : ref.model;
}

export function billOf(store: AuthProfileStore, ref: ModelRef, profileId: string): NoAnswerBill {
  const bill = storedProfileBill(store, profileId, ref.model, ref.provider);
  return bill === "may_bill" && curatedProviderBilling(ref.provider)?.overage === "per-token" ? "plan_credits" : bill;
}

function wayOf(store: AuthProfileStore, ref: ModelRef, profileId: string): NoAnswerWay {
  return {
    ref: modelKey(ref.provider, ref.model),
    name: modelName(ref),
    account: accountNameForStep(store, profileId),
    profileId,
    provider: providerNames(ref.provider).provider,
    bill: billOf(store, ref, profileId),
    billing: billingPhraseOfStoredProfile(store, profileId, ref.model, ref.provider),
  };
}

type ReadyParams = Pick<NextStepParams, "store" | "poolId" | "context" | "now">;

/** The pool's accounts that can serve the model now by themselves, in the order the chat's turns ask them. */
function readyAccounts(params: ReadyParams, ref: ModelRef): string[] {
  const { store, poolId, now, context } = params;
  const verdict = evaluateAvailability(
    { kind: "chat", modelRef: ref, poolId, caller: "automatic", now, ...(context ? { context } : {}) },
    { store },
  );
  return verdict.automatic
    ? verdict.readyProfiles.filter(
        (profileId) => !accountDeclinesModel({ store, provider: ref.provider, modelId: ref.model, profileId }),
      )
    : [];
}

type Wanted = (way: NoAnswerWay) => boolean;

/** The first ready account on this model whose way passes. The step is held to that account (`profileId`). */
function readyWay(params: NextStepParams, ref: ModelRef, wanted: Wanted): NoAnswerWay | undefined {
  if (params.tried.has(modelKey(ref.provider, ref.model)) || !params.carries(ref)) {
    return undefined;
  }
  return readyAccounts(params, ref)
    .map((profileId) => wayOf(params.store, ref, profileId))
    .find(wanted);
}

/** Whether this account is the one a turn would ask first. A model picked in a channel isn't held to an account. */
export function answersFirst(params: ReadyParams, way: NoAnswerWay): boolean {
  const slash = way.ref.indexOf("/");
  const ref = { provider: way.ref.slice(0, slash), model: way.ref.slice(slash + 1) };
  return readyAccounts(params, ref)[0] === way.profileId;
}

/** The asked model once more: on the account that failed, or on the one the chat's next turn would ask. */
export function resolveAgain(params: NextStepParams, failed: string | undefined): NoAnswerWay | undefined {
  return failed && params.store.profiles[failed]
    ? wayOf(params.store, params.asked, failed)
    : readyWay({ ...params, tried: new Set() }, params.asked, () => true);
}

const mayLead: Wanted = (way) =>
  way.bill !== "bills" && (way.bill === "cannot_bill" || NEXT_STEP_RULES.planThatMayBill);

const billsForUse: Wanted = (way) => way.bill === "bills";

/**
 * A provider's models a chat may be moved to without the person naming one, the recommended one first. Never one the
 * provider has said it doesn't have.
 */
function chatModels(provider: string): string[] {
  const unavailable = readUnavailableModelKeys();
  const recommended = recommendedModelForProvider(provider);
  const rows = curatedRowsForProvider(provider)
    .filter((row) => row.capabilities?.chat !== "unsupported" && row.manualOnly !== true)
    .map((row) => row.id)
    .filter((id) => !isCuratedChatUnsupported(provider, id));
  return [...new Set([...(recommended ? [recommended] : []), ...rows])].filter(
    (id) => !unavailable.has(modelKey(provider, id)),
  );
}

function rowPrice(ref: ModelRef): number | undefined {
  const cost = curatedRowsForProvider(ref.provider).find((row) => row.id === ref.model)?.cost;
  return cost && blendedPricePerMillion(cost);
}

/**
 * A model's list price. A plan's row says 0, so it goes by what the same model costs where it is sold per use: the
 * least of them for the model asked for, so that nothing dearer passes, and the most for one offered in its place.
 */
function listPrice(ref: ModelRef, pick: (...prices: number[]) => number): number | undefined {
  const own = rowPrice(ref);
  if (own) {
    return own;
  }
  const sold = curatedBareModelCandidates(ref.model).flatMap(({ provider, id }) => {
    const price = rowPrice({ provider, model: id });
    return price ? [price] : [];
  });
  return sold.length > 0 ? pick(...sold) : undefined;
}

/** Whether a way that bills may stand in for the asked model: the same model, or one that lists no higher. */
export function costsNoMore(asked: ModelRef, ref: ModelRef): boolean {
  if (ref.model === asked.model) {
    return true;
  }
  const limit = listPrice(asked, Math.min);
  const price = listPrice(ref, Math.max);
  return limit !== undefined && price !== undefined && price <= limit;
}

/** The asked provider's nearest model with a way that passes, which never costs more than the asked one. */
function sameProvidersWay(
  params: NextStepParams,
  wanted: Wanted,
  /** Any other of its models, when none is near: only for a way that isn't known to bill. */
  orAny = false,
  mayBe: (ref: ModelRef) => boolean = () => true,
): NoAnswerWay | undefined {
  const { asked, cfg, store, poolId } = params;
  const ways = new Map<string, NoAnswerWay>();
  for (const model of chatModels(asked.provider)) {
    const ref = { provider: asked.provider, model };
    const way = mayBe(ref) ? readyWay(params, ref, wanted) : undefined;
    if (way) {
      ways.set(way.ref, way);
    }
  }
  const nearest =
    ways.size > 0 ? nearestOfferedModel({ cfg, store, poolId, ...asked, only: new Set(ways.keys()) }) : undefined;
  const way = nearest && ways.get(modelKey(nearest.provider, nearest.model));
  return way ?? (orAny ? ways.values().next().value : undefined);
}

/** The pool's other providers, in the order of its accounts. */
function otherProviders(params: NextStepParams): string[] {
  const asked = normalizeProviderIdForAuth(params.asked.provider);
  let order: readonly string[];
  try {
    order = readAccountPool(params.poolId)?.accountOrder ?? [];
  } catch {
    return [];
  }
  const providers = order.flatMap((id) => params.store.profiles[id]?.provider ?? []);
  return [...new Set(providers)].filter((provider) => normalizeProviderIdForAuth(provider) !== asked);
}

function anotherProvidersWay(
  params: NextStepParams,
  wanted: Wanted,
  mayBe: (ref: ModelRef) => boolean = () => true,
): NoAnswerWay | undefined {
  for (const provider of otherProviders(params)) {
    for (const model of chatModels(provider)) {
      const ref = { provider, model };
      const way = mayBe(ref) ? readyWay(params, ref, wanted) : undefined;
      if (way) {
        return way;
      }
    }
  }
  return undefined;
}

export function resolveUse(params: NextStepParams): NoAnswerWay | undefined {
  return (
    sameProvidersWay(params, mayLead, true) ??
    (NEXT_STEP_RULES.anotherProvider ? anotherProvidersWay(params, mayLead) : undefined)
  );
}

/** A key of this pool kept out of automatic use that could answer the asked model now, and bills for it. */
function keptOutKey(params: NextStepParams): NoAnswerWay | undefined {
  for (const key of params.keys) {
    const slash = key.ref.indexOf("/");
    const ref = { provider: key.ref.slice(0, slash), model: key.ref.slice(slash + 1) };
    if (slash < 1 || !params.carries(ref) || !costsNoMore(params.asked, ref)) {
      continue;
    }
    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: ref,
        profileId: key.profileId,
        poolId: params.poolId,
        caller: "operator",
        now: params.now,
        ...(params.context ? { context: params.context } : {}),
      },
      { store: params.store },
    );
    const way = verdict.pickable ? wayOf(params.store, ref, key.profileId) : undefined;
    if (way && billsForUse(way)) {
      return way;
    }
  }
  return undefined;
}

/** The way that bills: the asked model on a key, else one that lists no higher, on an account that is on for chat. */
export function resolvePaid(params: NextStepParams): NoAnswerWay | undefined {
  return (
    keptOutKey(params) ??
    sameProvidersWay(params, billsForUse, false, (ref) => costsNoMore(params.asked, ref)) ??
    anotherProvidersWay(params, billsForUse, (ref) => costsNoMore(params.asked, ref))
  );
}
