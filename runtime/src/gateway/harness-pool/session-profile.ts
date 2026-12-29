/**
 * The models a harness session may start on, in the order it tries them, read once at its start from its routing
 * profile (`agents/routing/profiles.ts`): the model pinned on the session alone when it has one (a harness agent's own
 * default, a chat's pick), else its profile's chain, else what the harness's rule resolves to (a rule that picks by
 * role, need or Auto), else nothing. The route decision (`plan-account.ts`) and the served models (`served-models.ts`)
 * read these same candidates, so the provider that decides whether Arc can route the session is one it is served from.
 *
 * Nothing here names an account: a profile chooses models, and the accounts that serve them stay the harness's own list.
 */

import { type HarnessRoute, resolveHarnessRoute } from "../../agents/harness-model.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { accountNamingRef } from "../../agents/routing/agent-named-entries.js";
import { readRoutingProfile, sessionRoutingProfileId } from "../../agents/routing/profiles.js";
import { isChainEntryThinkingLevel, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { curatedRowsForProvider, curatedSuccessor, type EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { chainEntryRefReader, readHarnessPoolProviders } from "./providers.js";

/** A model as `provider`, the id the endpoint serves it by, the entry's `[level]` when written, and optional `@profileId` payer pin. */
export type HarnessModelCandidate = {
  provider: string;
  id: string;
  thinking?: EffortLevel;
  profileId?: string;
  /** No person named `profileId`: it still holds the session to that account, but is no pick of one kept for a pick. */
  notByPerson?: true;
};

/** The accounts a person named with these models. */
export function personNamedAccounts(models: readonly HarnessModelCandidate[]): string[] {
  return [...new Set(models.flatMap((model) => (model.profileId && !model.notByPerson ? [model.profileId] : [])))];
}

export type HarnessSessionCandidates = {
  /** The profile the session reads, when its harness has one (every harness Arc knows does). */
  profile?: string;
  /**
   * The profile is its harness's own built-in one, which follows Arc's catalogue or its rule: when none of its models
   * is served, the session falls to the first model its harness's accounts are served (`served-models.ts`). A profile
   * someone named holds to its own models.
   */
  builtIn?: true;
  /**
   * Its models are Arc's catalogue's (`RoutingProfile.followsCatalogue`), not a rule's or anyone's list: only then does
   * a session pass over a row that took its provider's default until an account is known to offer it
   * (`served-models.ts`).
   */
  followsCatalogue?: true;
  /**
   * The model pinned on the session, when it names one the session can read: it is the only candidate then, and its
   * provider leads `providers`, followed by its profile's, so the session is still served its profile's models.
   */
  pinned?: HarnessModelCandidate;
  /** Every entry of the profile is written for another harness, so this one has none to start on. */
  onlyForOtherHarnesses?: true;
  /** The pin as written when it named a tier (`opus`) rather than a model: the tier, not a model, is what was asked for. */
  pinnedName?: string;
  /** The models to try, in order; empty when the session has no model of Arc's choosing. */
  models: HarnessModelCandidate[];
  /** Their providers in order; with no models, the harness's rule's or its family's (`readHarnessPoolProviders`). */
  providers: string[];
};

export type SessionProfileReads = {
  /** A profile's chain entries; undefined when there is no such profile. */
  profileModels: (id: string, cfg: PlayerOneConfig | undefined) => string[] | undefined;
  /** The profile's entries naming an account that an agent wrote: its chain's, or those of the list its rule uses. */
  agentNamed?: (id: string, cfg: PlayerOneConfig | undefined) => string[] | undefined;
  /** What the harness's rule resolves to when its profile names no chain (`resolveHarnessRoute`). */
  ruleModel: (harness: string, cfg: PlayerOneConfig | undefined) => HarnessModelCandidate | string | undefined;
  poolProviders: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
  /** Whether a profile's models are the catalogue's (its own list, or a rule that picks by role, need or Auto); absent reads as no. */
  followsCatalogue?: (id: string, cfg: PlayerOneConfig | undefined) => boolean;
};

function routedModelCandidate(
  routed: Pick<HarnessRoute, "model" | "thinking" | "profileId"> | undefined,
): HarnessModelCandidate | undefined {
  if (!routed) {
    return undefined;
  }
  const ref = routed.model.trim();
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) {
    return undefined;
  }
  const profileId = routed.profileId?.trim() || undefined;
  const rawThinking = typeof routed.thinking === "string" ? routed.thinking.trim().toLowerCase() : undefined;
  const thinking = rawThinking && isChainEntryThinkingLevel(rawThinking) ? rawThinking : undefined;
  return {
    provider: normalizeProviderId(ref.slice(0, slash)),
    id: ref.slice(slash + 1),
    ...(thinking ? { thinking } : {}),
    ...(profileId ? { profileId } : {}),
  };
}

const defaultReads: SessionProfileReads = {
  profileModels: (id, cfg) => readRoutingProfile(id, cfg ? { cfg } : {})?.models,
  agentNamed: (id, cfg) => readRoutingProfile(id, cfg ? { cfg } : {})?.agentNamed,
  ruleModel: (harness, cfg) => routedModelCandidate(resolveHarnessRoute(harness, cfg ? { cfg } : undefined)),
  poolProviders: readHarnessPoolProviders,
  followsCatalogue: (id, cfg) => {
    const read = readRoutingProfile(id, cfg ? { cfg } : {});
    const use = read?.ruleUse;
    // A rule that names no model of its own: a role, a need, or Auto over the catalogue. A saved list is someone's.
    const picksFromCatalogue =
      use !== undefined && ("role" in use || "need" in use || ("auto" in use && !use.models?.length));
    return read?.followsCatalogue === true || picksFromCatalogue;
  },
};

/** A chain entry (`provider/model[@account][ [level] ]`) as a candidate; undefined for one that names no provider. */
export function chainEntryCandidate(entry: string): HarnessModelCandidate | undefined {
  const parsed = splitTrailingThinkingLevel(entry);
  if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined) {
    return undefined;
  }
  const { model: rawRef, profile } = splitTrailingAuthProfile(parsed.ref);
  const ref = rawRef.trim();
  const profileId = profile?.trim() || undefined;
  const slash = ref.indexOf("/");
  return slash > 0 && slash < ref.length - 1
    ? {
        provider: normalizeProviderId(ref.slice(0, slash)),
        id: ref.slice(slash + 1),
        ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
        ...(profileId ? { profileId } : {}),
      }
    : undefined;
}

/**
 * An entry that names an account and no provider, read as the router reads it. One the router can't read is kept on its
 * account's own provider: left out, the session would go on to an entry on another account.
 */
function bareEntryWithAccount(entry: string, cfg: PlayerOneConfig | undefined): HarnessModelCandidate | undefined {
  const parsed = splitTrailingThinkingLevel(entry);
  if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined) {
    return undefined;
  }
  const { model, profile } = splitTrailingAuthProfile(parsed.ref);
  const profileId = profile?.trim();
  if (!profileId) {
    return undefined;
  }
  const read = chainEntryRefReader(cfg)(entry);
  return {
    provider: read?.provider ?? normalizeProviderId(profileId.split(":")[0] ?? profileId),
    id: read?.model ?? model.trim(),
    ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
    profileId,
  };
}

/** Whether an entry is written for another harness (`[harness=...]`): a session of this one doesn't run it. */
export function isForAnotherHarness(entry: string, harness: string): boolean {
  const written = splitTrailingThinkingLevel(entry).harness;
  return written !== undefined && written !== harness.trim().toLowerCase();
}

function withCurrentModel(candidate: HarnessModelCandidate): HarnessModelCandidate {
  const successor = curatedSuccessor(candidate.provider, candidate.id);
  return successor ? { ...candidate, id: successor } : candidate;
}

/**
 * A bare pin (`opus`, `claude-sonnet-5-5`) is read in the harness's pool's first provider: a row's id there, or its name
 * in a harness's vocabulary.
 */
function barePin(pin: string, providers: readonly string[]): HarnessModelCandidate | undefined {
  const provider = providers[0];
  if (!provider) {
    return undefined;
  }
  const target = curatedSuccessor(provider, pin) ?? pin;
  const row = curatedRowsForProvider(provider).find(
    (candidate) => candidate.id === target || Object.values(candidate.harnessNames ?? {}).includes(target),
  );
  return row ? { provider, id: row.id } : undefined;
}

function uniqueProviders(models: readonly HarnessModelCandidate[]): string[] {
  const providers: string[] = [];
  for (const model of models) {
    if (!providers.includes(model.provider)) {
      providers.push(model.provider);
    }
  }
  return providers;
}

/** Throws when the routing table cannot be read; the caller decides what that means. */
export function readHarnessSessionCandidates(
  params: {
    harness: string;
    cfg?: PlayerOneConfig;
    /** The model pinned on the session itself. */
    pinned?: string;
    /** No person named the account in `pinned` (`agents/agent-harness/model-account-source.ts`). */
    pinnedNotByPerson?: boolean;
    /** The profile its agent names; none for its harness's built-in one. */
    profile?: string | null;
    /** True when an agent (rather than the operator) attached `profile`. */
    profileNotByPerson?: boolean;
  },
  reads: SessionProfileReads = defaultReads,
): HarnessSessionCandidates {
  const { harness, cfg } = params;
  const profile = sessionRoutingProfileId(harness, params.profile ?? null);
  const builtIn =
    profile !== undefined && profile === sessionRoutingProfileId(harness, null) ? { builtIn: true as const } : {};
  const chain = profile ? (reads.profileModels(profile, cfg) ?? []) : [];
  const agents = new Set(profile && chain.length > 0 ? reads.agentNamed?.(profile, cfg) : undefined);
  let models = chain.flatMap((entry): HarnessModelCandidate[] => {
    const candidate = isForAnotherHarness(entry, harness)
      ? undefined
      : (chainEntryCandidate(entry) ?? bareEntryWithAccount(entry, cfg));
    const ref = accountNamingRef(entry)?.ref;
    return candidate
      ? [ref && (params.profileNotByPerson || agents.has(ref)) ? { ...candidate, notByPerson: true } : candidate]
      : [];
  });
  // Entries all written for another harness leave this one none: the rule's own answer would be one of them.
  const onlyForOthers = models.length === 0 && chain.some((entry) => isForAnotherHarness(entry, harness));
  if (models.length === 0 && !onlyForOthers) {
    // A built-in profile whose rule picks some other way: the router's answer for it.
    const ruled = reads.ruleModel(harness, cfg);
    const candidate = typeof ruled === "string" ? chainEntryCandidate(ruled) : ruled;
    const ruleProfile = sessionRoutingProfileId(harness, null);
    const byAgent =
      candidate?.profileId !== undefined &&
      ruleProfile !== undefined &&
      (reads.agentNamed?.(ruleProfile, cfg) ?? []).some((ref) => {
        const named = chainEntryCandidate(ref);
        return (
          named?.provider === candidate.provider && named.id === candidate.id && named.profileId === candidate.profileId
        );
      });
    models = candidate ? [byAgent ? { ...candidate, notByPerson: true } : candidate] : [];
  }
  const fallbackProviders = () => reads.poolProviders(harness, cfg);
  const pin = params.pinned?.trim();
  if (pin) {
    const read = pin.includes("/")
      ? chainEntryCandidate(pin)
      : barePin(pin, models.length > 0 ? uniqueProviders(models) : fallbackProviders());
    if (read) {
      const current = withCurrentModel(read);
      const pinned: HarnessModelCandidate =
        current.profileId && params.pinnedNotByPerson ? { ...current, notByPerson: true } : current;
      const byName = !pin.includes("/") && pinned.id !== pin && curatedSuccessor(read.provider, pin) === undefined;
      return {
        ...(profile ? { profile } : {}),
        ...builtIn,
        pinned,
        ...(byName ? { pinnedName: pin } : {}),
        models: [pinned],
        providers: [...new Set([pinned.provider, ...uniqueProviders(models)])],
      };
    }
  }
  const followsCatalogue =
    profile && models.length > 0 && reads.followsCatalogue?.(profile, cfg) ? { followsCatalogue: true as const } : {};
  return {
    ...(profile ? { profile } : {}),
    ...builtIn,
    ...(onlyForOthers ? { onlyForOtherHarnesses: true as const } : {}),
    ...followsCatalogue,
    models,
    providers: models.length > 0 ? uniqueProviders(models) : fallbackProviders(),
  };
}
