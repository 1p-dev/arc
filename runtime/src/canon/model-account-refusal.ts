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
  refusals.set(modelAccountRefusalKey(params), now + MODEL_ACCOUNT_REFUSAL_TTL_MS);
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
  return removed;
}

/** Test-only: drop every memo. */
export function clearModelAccountRefusals(): void {
  refusals.clear();
}
