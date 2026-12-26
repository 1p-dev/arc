/**
 * Which entries of one stored chain the one-time clean-up of removed providers may delete
 * (removed-provider-rows-sweep.ts). An entry goes only when the chain means the same without it to everyone who reads
 * it: the router, a coding harness's start, and the removal of accounts.
 *
 * These stay, whatever their provider:
 * - the first entry. Being first has a meaning of its own: a first entry on a removed account stops the chain, and a
 *   first model that is blocked still serves because it was chosen on purpose. Without it the next entry would take
 *   that place, and a chain with one entry would be left empty;
 * - every entry of a chain whose first entry isn't a readable `provider/model`: a harness's start passes over such an
 *   entry, and with no readable one left it takes its models from elsewhere;
 * - every entry of a list that a chat's own route or an activation names: those are not held to connected providers;
 * - every entry an Auto pick is limited to: with none of them left to choose from, Auto chooses among all models;
 * - every entry of a chain that names a harness (`[harness=claude]`): a session's start walks the stored entries
 *   themselves, the plain ones beside it too, and does not ask whether their provider is connected;
 * - an entry on an account with a removal record, and every entry of a provider that has one: account removal reads
 *   the record together with the entry, and cleans that provider's entries by its own rules;
 * - an entry on a router's account: a router may stop listing an account for a while and list it again;
 * - an entry a migration redirect still names, since it may be carried to a live account.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { isVirtualAccountProfileId } from "../../canon/machine-sign-in.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { chainEntryProfile, chainEntryProvider } from "./removed-account-entries.js";
import type { RedirectSources, StoredChain, StoredChainSweepFacts } from "./store.js";

/** The provider part of a profile id: `anthropic:via:router:a1` and `anthropic:default` both give `anthropic`. */
export function profileProvider(profileId: string): string {
  const colon = profileId.indexOf(":");
  return colon > 0 ? normalizeProviderIdForAuth(profileId.slice(0, colon)) : "";
}

function redirectModelKey(ref: string): string {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  return slash <= 0
    ? trimmed.toLowerCase()
    : `${trimmed.slice(0, slash).trim().toLowerCase()}/${trimmed.slice(slash + 1).trim()}`;
}

/** Whether a migration redirect names this entry, by its model ref, its whole ref, or its account. */
function namedByRedirect(entry: string, redirects: RedirectSources): boolean {
  const { ref } = splitTrailingThinkingLevel(entry);
  const { model } = splitTrailingAuthProfile(ref);
  const refs = new Set(redirects.modelRefs.map(redirectModelKey));
  if (refs.has(redirectModelKey(model)) || refs.has(redirectModelKey(ref))) {
    return true;
  }
  const profile = chainEntryProfile(entry);
  return profile !== undefined && redirects.profiles.some((old) => old.trim() === profile);
}

/** Whether every reader takes this entry as a model of a provider. */
function isReadableEntry(entry: unknown): boolean {
  if (typeof entry !== "string") {
    return false;
  }
  const { invalidThinking, invalidHarness } = splitTrailingThinkingLevel(entry);
  return invalidThinking === undefined && invalidHarness === undefined && chainEntryProvider(entry) !== undefined;
}

/** The positions in the chain whose entries may be deleted. `staleProviders` holds `normalizeProviderIdForAuth` ids. */
export function staleEntryPositions(
  { models, auto, usedByChat }: StoredChain,
  staleProviders: ReadonlySet<string>,
  facts: StoredChainSweepFacts,
): Set<number> {
  const positions = new Set<number>();
  const namesHarness = models.some(
    (entry) => typeof entry === "string" && splitTrailingThinkingLevel(entry).harness !== undefined,
  );
  if (auto || usedByChat || namesHarness || !isReadableEntry(models[0])) {
    return positions;
  }
  const recordedProviders = new Set([...facts.removedAccounts].map(profileProvider));
  for (const [index, entry] of models.entries()) {
    const provider = typeof entry === "string" ? chainEntryProvider(entry) : undefined;
    if (index === 0 || provider === undefined) {
      continue;
    }
    const key = normalizeProviderIdForAuth(provider);
    if (!staleProviders.has(key) || recordedProviders.has(key)) {
      continue;
    }
    const profile = chainEntryProfile(entry);
    if (profile !== undefined && (facts.removedAccounts.has(profile) || isVirtualAccountProfileId(profile))) {
      continue;
    }
    if (!namedByRedirect(entry, facts.redirects)) {
      positions.add(index);
    }
  }
  return positions;
}
