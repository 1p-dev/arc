// providers.retarget (router plan B-7): the pure rewrites that move one
// provider connection's references onto another. Every store's pass (routing,
// config, sessions, cron, harness agents) asks these, so a reference is moved
// the same way wherever it is kept. Nothing here reads or writes a store.
//
// What moves: a provider id (`from`), a model ref (`from/model`, with its
// account suffix and its thinking level), and an account id (`from:label`).
// An account id maps to the target's account of the same label, else to the
// target's one account when it has exactly one, else to nothing: a reference
// that names an account the target cannot match drops the account and keeps
// the provider, so the target's own account order decides.

import { chainEntryDedupeKey, formatChainEntry, splitTrailingThinkingLevel } from "../../../canon/chain-entry.js";
import { splitTrailingAuthProfile } from "../../model-ref-profile.js";
import { normalizeProviderId } from "../../provider-id.js";

export type RetargetIds = {
  from: string;
  to: string;
  /** The target's accounts (`to:label`), as the auth store lists them now. */
  targetProfiles: readonly string[];
  /**
   * Checks only (never a write): accounts that count as `from`'s beyond its own `from:label` ids. A router's synced
   * accounts are stored under the upstream's provider (`anthropic:via:cliproxy:a2`), so the router's disconnect check
   * names them here to count the chats and settings that pin them.
   */
  accounts?: ReadonlySet<string>;
  /**
   * Checks only: count exactly the references that name one of `accounts` (`provider/model@account`, an account id),
   * and nothing that names a provider alone. Removing one account leaves the provider's other accounts serving
   * `provider/model`, so only what is pinned to the account depends on it. `from` is then a placeholder that names
   * no provider.
   */
  accountsOnly?: true;
};

export function sameProvider(a: string, b: string): boolean {
  return normalizeProviderId(a) === normalizeProviderId(b);
}

/** The provider part of `provider/model...`, or undefined for a bare id. */
export function refProvider(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash) : undefined;
}

/** True when `ref` is `from/<something>`. */
export function namesProviderRef(ids: RetargetIds, ref: string): boolean {
  const provider = refProvider(ref.trim());
  if (provider === undefined) {
    return false;
  }
  if (ids.accounts) {
    const account = splitTrailingAuthProfile(splitTrailingThinkingLevel(ref).ref).profile;
    if (account && ids.accounts.has(account)) {
      return true;
    }
  }
  return !ids.accountsOnly && sameProvider(provider, ids.from);
}

function labelOf(profileId: string): string {
  const colon = profileId.indexOf(":");
  return colon >= 0 ? profileId.slice(colon + 1) : "default";
}

/** True when `profileId` is one of `from`'s accounts (`from:label`). */
export function namesProfile(ids: RetargetIds, profileId: string): boolean {
  if (ids.accounts?.has(profileId.trim())) {
    return true;
  }
  if (ids.accountsOnly) {
    return false;
  }
  const colon = profileId.indexOf(":");
  return colon > 0 && sameProvider(profileId.slice(0, colon), ids.from);
}

/**
 * The target account for one of `from`'s accounts: the same label, else the
 * target's only account, else undefined.
 */
export function mapProfileId(ids: RetargetIds, profileId: string): string | undefined {
  const label = labelOf(profileId);
  const same = ids.targetProfiles.find((id) => labelOf(id) === label);
  if (same) {
    return same;
  }
  return ids.targetProfiles.length === 1 ? ids.targetProfiles[0] : undefined;
}

/**
 * `from/model[@account]` as `to/model[@account]`, or undefined when the ref is
 * not `from`'s. The account suffix is kept when the target has it and dropped
 * otherwise. No level handling: see `retargetChainEntry`.
 */
export function retargetModelRef(ids: RetargetIds, ref: string): string | undefined {
  const trimmed = ref.trim();
  if (!namesProviderRef(ids, trimmed)) {
    return undefined;
  }
  const { model, profile } = splitTrailingAuthProfile(trimmed);
  const bare = `${ids.to}/${model.slice(model.indexOf("/") + 1)}`;
  if (!profile) {
    return bare;
  }
  if (profile.includes(":")) {
    const mapped = namesProfile(ids, profile) ? mapProfileId(ids, profile) : profile;
    return mapped ? `${bare}@${mapped}` : bare;
  }
  return ids.targetProfiles.some((id) => labelOf(id) === profile) ? `${bare}@${profile}` : bare;
}

/** A chain entry moved to the target, its level and harness kept; undefined when it is not `from`'s or malformed. */
export function retargetChainEntry(ids: RetargetIds, entry: string): string | undefined {
  const { ref, thinking, harness, invalidThinking, invalidHarness } = splitTrailingThinkingLevel(entry);
  if (invalidThinking !== undefined || invalidHarness !== undefined) {
    // The compiler reports a malformed level or harness; never rewrite around it.
    return undefined;
  }
  const moved = retargetModelRef(ids, ref);
  return moved === undefined ? undefined : formatChainEntry(moved, thinking, harness ?? null);
}

/**
 * The chain with `from`'s entries moved, or undefined when none was. An entry
 * whose target is already in the chain (with the same harness preference) is
 * dropped (the earlier one wins).
 */
export function retargetChain(ids: RetargetIds, models: readonly string[]): string[] | undefined {
  let changed = false;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    const moved = retargetChainEntry(ids, entry);
    const next = moved ?? entry;
    const key = chainEntryDedupeKey(next);
    if (moved !== undefined) {
      changed = true;
      if (seen.has(key)) {
        continue;
      }
    }
    seen.add(key);
    out.push(next);
  }
  return changed ? out : undefined;
}

/** A provider order with `from` in the target's place (dropped when the target is already listed), or undefined. */
export function retargetProviderOrder(ids: RetargetIds, order: readonly string[]): string[] | undefined {
  if (!order.some((id) => sameProvider(id, ids.from))) {
    return undefined;
  }
  const out: string[] = [];
  for (const id of order) {
    const next = sameProvider(id, ids.from) ? ids.to : id;
    if (!out.some((kept) => sameProvider(kept, next))) {
      out.push(next);
    }
  }
  return out;
}

/** A kind's row key (`provider` or `provider/model`) moved, or undefined when it is not `from`'s. */
export function retargetRowKey(ids: RetargetIds, key: string): string | undefined {
  if (sameProvider(key, ids.from)) {
    return ids.to;
  }
  return retargetModelRef(ids, key);
}

/**
 * A harness pool record (`gateway/harness-pool/list.ts` `HarnessPoolRecord`)
 * with `from`'s accounts moved, or undefined when it names none.
 *
 * - `out` (a family plan account someone took out): every target account goes
 *   out in its place, so the target's account never joins the pool by itself
 *   where the old one had been taken out. This is the money point. With no
 *   target account the old id stays (the plan is blocked until the target has
 *   one), so an account added later is never left free to join by itself.
 * - `accounts` (in the pool): the mapped target account takes the place, with
 *   no `yes`, because a yes is the operator's for one credential and how it
 *   billed then; an account that can bill is then listed as needing their OK.
 *   An entry with no target account is dropped.
 */
export function retargetHarnessPool(ids: RetargetIds, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || ids.targetProfiles.length === 0) {
    return undefined;
  }
  const record = value as { accounts?: unknown; out?: unknown };
  let changed = false;
  const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  // An account taken out of a harness list depends on nothing: removing it leaves the list as the owner set it.
  if (Array.isArray(record.out) && !ids.accountsOnly) {
    const out: unknown[] = [];
    for (const id of record.out) {
      if (typeof id === "string" && namesProfile(ids, id)) {
        changed = true;
        out.push(...ids.targetProfiles);
      } else {
        // One that is no id is kept, so a damaged list still reads as damaged (`harnessPoolRecordOfValue`).
        out.push(id);
      }
    }
    next.out = [...new Set(out)];
  }
  if (Array.isArray(record.accounts)) {
    const accounts: unknown[] = [];
    for (const entry of record.accounts) {
      const profileId = (entry as { profileId?: unknown } | null)?.profileId;
      if (typeof profileId !== "string" || !namesProfile(ids, profileId)) {
        accounts.push(entry);
        continue;
      }
      changed = true;
      const mapped = mapProfileId(ids, profileId);
      if (
        mapped &&
        !accounts.some((kept) => (kept as { profileId?: unknown } | null)?.profileId === mapped) &&
        !record.accounts.some((kept) => (kept as { profileId?: unknown } | null)?.profileId === mapped)
      ) {
        accounts.push({ profileId: mapped });
      }
    }
    next.accounts = accounts;
  }
  return changed ? next : undefined;
}

/**
 * A kind's seed marker (`routing_settings` `kindSeed:<kind>`, `gateway/kind-lists-seed.ts`): the config pick the seed
 * last carried, `|`-joined refs or a provider id. It moves with the config value it records, or the next boot reads
 * the moved config value as a new pick and seeds it again (setting "always" for the image and PDF kinds).
 */
export function retargetKindSeed(ids: RetargetIds, value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  let changed = false;
  const parts = value.split("|").map((part) => {
    const moved = sameProvider(part, ids.from) ? ids.to : retargetModelRef(ids, part);
    if (moved === undefined) {
      return part;
    }
    changed = true;
    return moved;
  });
  return changed ? parts.join("|") : undefined;
}
