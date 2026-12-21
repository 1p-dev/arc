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
import { readRoutingProfile, sessionRoutingProfileId } from "../../agents/routing/profiles.js";
import { isChainEntryThinkingLevel, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { curatedRowsForProvider, type EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readHarnessPoolProviders } from "./providers.js";

/** A model as `provider`, the id the endpoint serves it by, the entry's `[level]` when written, and optional `@profileId` payer pin. */
export type HarnessModelCandidate = { provider: string; id: string; thinking?: EffortLevel; profileId?: string };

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
   * The model pinned on the session, when it names one the session can read: it is the only candidate then, and its
   * provider leads `providers`, followed by its profile's, so the session is still served its profile's models.
   */
  pinned?: HarnessModelCandidate;
  /** The models to try, in order; empty when the session has no model of Arc's choosing. */
  models: HarnessModelCandidate[];
  /** Their providers in order; with no models, the harness's rule's or its family's (`readHarnessPoolProviders`). */
  providers: string[];
};

export type SessionProfileReads = {
  /** A profile's chain entries; undefined when there is no such profile. */
  profileModels: (id: string, cfg: PlayerOneConfig | undefined) => string[] | undefined;
  /** What the harness's rule resolves to when its profile names no chain (`resolveHarnessRoute`). */
  ruleModel: (harness: string, cfg: PlayerOneConfig | undefined) => HarnessModelCandidate | string | undefined;
  poolProviders: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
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
  ruleModel: (harness, cfg) => routedModelCandidate(resolveHarnessRoute(harness, cfg ? { cfg } : undefined)),
  poolProviders: readHarnessPoolProviders,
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
 * A bare pin (`opus`, `claude-sonnet-5-5`) is read in the harness's pool's first provider: a row's id there, or its name
 * in a harness's vocabulary.
 */
function barePin(pin: string, providers: readonly string[]): HarnessModelCandidate | undefined {
  const provider = providers[0];
  const row = provider
    ? curatedRowsForProvider(provider).find(
        (candidate) => candidate.id === pin || Object.values(candidate.harnessNames ?? {}).includes(pin),
      )
    : undefined;
  return provider && row ? { provider, id: row.id } : undefined;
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
    /** The profile its agent names; none for its harness's built-in one. */
    profile?: string | null;
  },
  reads: SessionProfileReads = defaultReads,
): HarnessSessionCandidates {
  const { harness, cfg } = params;
  const profile = sessionRoutingProfileId(harness, params.profile ?? null);
  const builtIn =
    profile !== undefined && profile === sessionRoutingProfileId(harness, null) ? { builtIn: true as const } : {};
  const chain = profile ? (reads.profileModels(profile, cfg) ?? []) : [];
  let models = chain.flatMap((entry) => chainEntryCandidate(entry) ?? []);
  if (models.length === 0) {
    // A built-in profile whose rule picks some other way: the router's answer for it.
    const ruled = reads.ruleModel(harness, cfg);
    const candidate = typeof ruled === "string" ? chainEntryCandidate(ruled) : ruled;
    models = candidate ? [candidate] : [];
  }
  const fallbackProviders = () => reads.poolProviders(harness, cfg);
  const pin = params.pinned?.trim();
  if (pin) {
    const pinned = pin.includes("/")
      ? chainEntryCandidate(pin)
      : barePin(pin, models.length > 0 ? uniqueProviders(models) : fallbackProviders());
    if (pinned) {
      return {
        ...(profile ? { profile } : {}),
        ...builtIn,
        pinned,
        models: [pinned],
        providers: [...new Set([pinned.provider, ...uniqueProviders(models)])],
      };
    }
  }
  return {
    ...(profile ? { profile } : {}),
    ...builtIn,
    models,
    providers: models.length > 0 ? uniqueProviders(models) : fallbackProviders(),
  };
}
