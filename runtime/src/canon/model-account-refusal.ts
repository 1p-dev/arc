/**
 * Canon fact: which account refused which model, and until when.
 *
 * A ChatGPT subscription carries different models on different accounts --
 * support is plan-gated and rolled out in phases -- so "can this account serve
 * this model" is a per-account, per-model question that only the provider can
 * answer, and it answers it by refusing the turn (#732). Two readers need the
 * answer and must not disagree about it: the account walk, which skips an
 * account that has already refused rather than knocking on the same door every
 * turn, and the walk's exit, which leaves the model for the next one in the
 * chain once every account has refused.
 *
 * The scope is deliberately the narrowest that is true. Not the profile (the
 * credential is fine and the account's other models still work), not the
 * provider (the tenant's other accounts may well have the model), and not
 * forever: plans change, rollouts finish, so the memo expires and the walk is
 * allowed to find out again.
 *
 * In memory, not on disk: this is a cheap "don't ask again today" note, and a
 * restart costing one refusal per account is a far smaller price than a stored
 * verdict that outlives the plan change that cleared it. The map is held on a
 * global symbol because the plugin loader evaluates this module a second time
 * in its own graph, and two maps would mean two answers.
 *
 * The authority this memo stands in for is the account's real model list, GET
 * /backend-api/codex/models, which is not queried anywhere yet (see the note on
 * the curated Codex rows in catalog/curated-models.ts).
 */

import { resolveGlobalMap } from "../shared/global-singleton.js";

/** 24 hours (issue #732's figure): long enough that a pinned chat stops
 * knocking, short enough that a plan upgrade or a finished rollout is found
 * the next day without anyone clearing anything. */
export const MODEL_ACCOUNT_REFUSAL_TTL_MS = 24 * 60 * 60 * 1000;

export type ModelAccountRefusal = {
  provider: string;
  modelId: string;
  profileId: string;
  /** Defaults to `Date.now()`. */
  now?: number;
};

/** Expiry epoch ms, keyed by profile + provider/model. */
const refusals = resolveGlobalMap<string, number>(Symbol.for("player-one.canon.model-account-refusal.v1"));

/**
 * The memo key. Provider and model are compared case-insensitively because the
 * same pair arrives from the catalogue, a routing entry and a provider reply
 * with three different spellings; the profile id is an exact store key and is
 * only trimmed.
 */
export function modelAccountRefusalKey(params: Omit<ModelAccountRefusal, "now">): string {
  const provider = params.provider.trim().toLowerCase();
  const modelId = params.modelId.trim().toLowerCase();
  return `${params.profileId.trim()}\0${provider}/${modelId}`;
}

/** Note that this account refused this model. Re-noting restarts the window. */
export function noteModelRefusedByAccount(params: ModelAccountRefusal): void {
  if (!params.provider.trim() || !params.modelId.trim() || !params.profileId.trim()) {
    return;
  }
  const now = params.now ?? Date.now();
  const key = modelAccountRefusalKey(params);
  refusals.set(key, now + MODEL_ACCOUNT_REFUSAL_TTL_MS);
  served.delete(key);
}

/**
 * The other half of the same answer: accounts that served a model, so a reader that must not send a model to an
 * account that may not have it (a harness's start on a newly recommended row, `gateway/harness-pool/served-models.ts`)
 * can tell "known to offer it" from "not known". In memory, for the same reason as the refusals: after a restart the
 * first call that succeeds says it again, and a refusal clears it at once. Written where a call of the model succeeded
 * (the embedded run, the endpoint's account walk); nothing makes a call to find out.
 */
const served = resolveGlobalMap<string, true>(Symbol.for("player-one.canon.model-account-served.v1"));

/**
 * Accounts that answered a model with a not-found (a 404, or Anthropic's client-version refusal), until when: read only
 * by what must not send a model to an account that may not have it (`accountKnownToOfferModel`), before any router
 * list, which can carry a model its upstream refuses. Not the refusal memo above, so chat's routing is unchanged. A
 * later success on the account ends it.
 */
const notFound = resolveGlobalMap<string, number>(Symbol.for("player-one.canon.model-account-not-found.v1"));

/** Has this account answered this model with a not-found inside the memo window, with no success since? */
export function isModelNotFoundForAccount(params: ModelAccountRefusal): boolean {
  const key = modelAccountRefusalKey(params);
  const until = notFound.get(key);
  if (until === undefined) {
    return false;
  }
  if (until <= (params.now ?? Date.now())) {
    notFound.delete(key);
    return false;
  }
  return true;
}

/** Note that this account served this model. */
export function noteModelServedByAccount(params: Omit<ModelAccountRefusal, "now">): void {
  if (!params.provider.trim() || !params.modelId.trim() || !params.profileId.trim()) {
    return;
  }
  notFound.delete(modelAccountRefusalKey(params));
  if (!isModelRefusedByAccount(params)) {
    served.set(modelAccountRefusalKey(params), true);
  }
}

/**
 * Forget that this account served this model, when it answers that it does not have it (a model-not-found, or the
 * client-version refusal). Only the note: whether the walk asks the account again is the refusal memo's, unchanged.
 */
export function forgetModelServedByAccount(params: Omit<ModelAccountRefusal, "now">): void {
  served.delete(modelAccountRefusalKey(params));
}

/**
 * The one way to record that an account refused a model, wherever the refusal is handled (a chat turn, the endpoint,
 * a side call): `not_found` (a 404, or Anthropic's client-version refusal) ends what the account is known to serve;
 * `not_on_plan` (`model_unavailable_on_account`) also notes the refusal, so the walk stops asking that account today.
 */
export function recordModelRefusedByAccount(
  params: Omit<ModelAccountRefusal, "now"> & { kind: "not_found" | "not_on_plan"; now?: number },
): void {
  const { kind, ...ref } = params;
  forgetModelServedByAccount(ref);
  notFound.set(modelAccountRefusalKey(ref), (ref.now ?? Date.now()) + MODEL_ACCOUNT_REFUSAL_TTL_MS);
  if (kind === "not_on_plan") {
    noteModelRefusedByAccount(ref);
  }
}

/** Has this account served this model since the process started, with no refusal since? */
export function isModelServedByAccount(params: Omit<ModelAccountRefusal, "now">): boolean {
  return served.has(modelAccountRefusalKey(params));
}

/** Has this account refused this model inside the memo window? */
export function isModelRefusedByAccount(params: ModelAccountRefusal): boolean {
  const key = modelAccountRefusalKey(params);
  const until = refusals.get(key);
  if (until === undefined) {
    return false;
  }
  const now = params.now ?? Date.now();
  if (until <= now) {
    // Forget rather than hide, so a later read at an earlier clock (a test, a
    // corrected system time) cannot resurrect a memo that has run out.
    refusals.delete(key);
    return false;
  }
  return true;
}

/** The accounts, out of these candidates, that have already refused the model. */
export function profilesRefusingModel(params: {
  provider: string;
  modelId: string;
  profileIds: readonly string[];
  now?: number;
}): string[] {
  return params.profileIds.filter((profileId) =>
    isModelRefusedByAccount({
      provider: params.provider,
      modelId: params.modelId,
      profileId,
      ...(params.now !== undefined ? { now: params.now } : {}),
    }),
  );
}

/**
 * Clear every in-memory model-account refusal recorded for one account.
 * Called by explicit operator cooldown clear so a retried account is not
 * silently skipped by a 24-hour refusal memo.
 */
export function clearModelAccountRefusalsForProfile(profileId: string): number {
  const trimmed = profileId.trim();
  if (!trimmed) {
    return 0;
  }
  let removed = 0;
  for (const key of Array.from(refusals.keys())) {
    const sep = key.indexOf("\0");
    if (sep > 0 && key.slice(0, sep) === trimmed) {
      refusals.delete(key);
      removed += 1;
    }
  }
  // A fresh start for the account forgets what it was known to serve, and its not-founds, too.
  for (const map of [served, notFound]) {
    for (const key of Array.from(map.keys())) {
      const sep = key.indexOf("\0");
      if (sep > 0 && key.slice(0, sep) === trimmed) {
        map.delete(key);
      }
    }
  }
  return removed;
}

/** Test-only: drop every memo, the served notes included. */
export function clearModelAccountRefusals(): void {
  refusals.clear();
  served.clear();
  notFound.clear();
}
