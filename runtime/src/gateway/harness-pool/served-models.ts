/**
 * The models a harness routed through Arc's endpoint can be told to use: the ones the endpoint serves, by the ids it
 * serves them by, which of them is the session's model, and which surface the harness is pointed at for it.
 *
 * Roll 120 on mai (2026-11-17): a routed Claude Code was asked for its alias `opus`, which it does not offer behind a
 * gateway, so it ran its own default (`claude-opus-4-8`), which the endpoint does not serve, and every turn failed with
 * a 404. A harness behind the endpoint must be handed ids the endpoint serves, so it never names one it does not. This
 * reads them from the endpoint's own model list (`listProtocolProxyModels`, what `/models` answers), for the providers
 * of the session's routing profile (`session-profile.ts`), with each row's names in the harnesses' own vocabularies from
 * the catalogue (`harnessNames`). What a harness does with them is its own settings (`agents/harnesses/<id>.ts`).
 *
 * The session's model is its pin, else the first of its profile's models that the endpoint serves and that an account
 * in its harness's list can serve now, else the first the endpoint serves (its accounts are all at a limit, and the pool
 * answers with the reset): the profile is fallen along at the session's start. A harness whose own surface does not
 * serve that model is pointed at its wire's translating surface (Claude Code on a GPT model: `/proxy/anthropic-any`);
 * one whose wire has none (Gemini CLI) is not routed onto it.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolvePayerAffinityProfilesForSet } from "../../agents/auth-profiles/payer-affinity.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessRunsOnPlan, routableHarnessRef } from "../../agents/harness-model.js";
import { requireProtocolProxyModelSource } from "../../agents/protocol-proxy-model-source.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { resolveEffectiveEffortSpec } from "../../agents/providers/delegated-effort.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { HarnessEndpointModel, HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { surfaceForModel } from "../protocol-proxy-endpoints.js";
import {
  type HarnessPoolScope,
  readEffectiveHarnessListedAccounts,
  resolveEffectiveHarnessPool,
  resolveHarnessScopeForSession,
} from "./effective-pool.js";
import { pluginFamilyReader } from "./list-store.js";
import { type HarnessFamilyReader, type HarnessListedAccount } from "./list.js";
import { harnessListServes } from "./plan-account.js";
import { readHarnessPoolProviders } from "./providers.js";
import {
  type HarnessModelCandidate,
  type HarnessSessionCandidates,
  readHarnessSessionCandidates,
} from "./session-profile.js";

const log = createSubsystemLogger("gateway/harness-pool");

/**
 * Whether a harness brings a provider of its own for a session with no pin: the pinned model's when it names one
 * (`provider/model`), else the harness's pool's first (its rule's, else its family's). Undefined for a harness with
 * neither (OpenCode with no model and no rule), which a harness agent's making asks a model for (`default-model.ts`).
 */
export function harnessSessionProvider(
  harness: string,
  cfg: PlayerOneConfig | undefined,
  pinned: string | undefined,
  readProviders: (harness: string, cfg: PlayerOneConfig | undefined) => string[] = readHarnessPoolProviders,
): string | undefined {
  const pin = pinned?.trim();
  const slash = pin?.indexOf("/") ?? -1;
  return pin && slash > 0 ? normalizeProviderId(pin.slice(0, slash)) : readProviders(harness, cfg)[0];
}

/** A model's sizes as the endpoint serves it, when it states them: a harness given its models' sizes is told these. */
function sizesOf(model: { contextWindow?: number; maxTokens?: number } | undefined): {
  contextWindow?: number;
  maxTokens?: number;
} {
  const positive = (value: number | undefined) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const contextWindow = positive(model?.contextWindow);
  const maxTokens = positive(model?.maxTokens); // secret-scan-ok: a model's output limit, not a credential
  return { ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) };
}

/** A served model's effort as its effective catalogue row gives it (direct, delegated, or configured anthropic-messages). */
function effortOf(
  provider: string,
  model: ListedModel["model"],
  cfg: PlayerOneConfig | undefined,
): { effort?: { levels: string[]; default: string } } {
  const spec = resolveEffectiveEffortSpec({
    provider,
    modelId: model.id,
    ...(model.api ? { api: model.api } : {}),
    ...(model.canonicalRef ? { canonicalRef: model.canonicalRef } : {}),
    ...(cfg !== undefined ? { cfg } : {}),
  });
  return spec ? { effort: { levels: [...spec.levels], default: spec.default } } : {};
}

/** A row the endpoint lists, as its model source gives it. */
type ListedModel = {
  model: {
    provider: string;
    id: string;
    api?: string;
    canonicalRef?: string;
    contextWindow?: number;
    maxTokens?: number;
  };
};

type PoolLookup = {
  ready: (provider: string) => boolean;
};

/**
 * Lazy reader of the harness's pool standing. Accounts that cannot be read are no
 * reason to move along the profile: the session starts on the first model, as before profiles.
 */
function createPoolLookup(params: {
  harness: string;
  cfg: PlayerOneConfig | undefined;
  poolScope?: HarnessPoolScope;
  store?: AuthProfileStore;
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  familyHarnessesOf?: HarnessFamilyReader;
}): PoolLookup {
  let state:
    | {
        store: AuthProfileStore;
        list: HarnessListedAccount[];
        familyHarnessesOf: HarnessFamilyReader;
        now: number;
      }
    | null
    | undefined;
  const standingCache = new Map<string, "ready" | "resting" | "none">();
  const load = () => {
    if (state !== undefined) {
      return state;
    }
    try {
      const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
      const familyHarnessesOf = params.familyHarnessesOf ?? pluginFamilyReader(params.cfg);
      const list = params.readList
        ? params.readList(params.harness, store, params.cfg)
        : readEffectiveHarnessListedAccounts({
            harness: params.harness,
            ...(params.poolScope ? { scope: params.poolScope } : {}),
            store,
            ...(params.cfg ? { cfg: params.cfg } : {}),
            familyHarnessesOf,
          });
      state = { store, list, familyHarnessesOf, now: Date.now() };
      return state;
    } catch (error) {
      log.warn(`evt=harness-profile-standing-unread harness=${params.harness} error=${String(error)}`);
      state = null;
      return null;
    }
  };
  const standing = (provider: string): "ready" | "resting" | "none" => {
    const cached = standingCache.get(provider);
    if (cached) {
      return cached;
    }
    const loaded = load();
    if (!loaded) {
      return "none";
    }
    try {
      const result = harnessListServes({
        harness: params.harness,
        provider,
        list: loaded.list,
        store: loaded.store,
        cfg: params.cfg,
        now: loaded.now,
        familyHarnessesOf: loaded.familyHarnessesOf,
      });
      standingCache.set(provider, result);
      return result;
    } catch (error) {
      log.warn(`evt=harness-profile-standing-unread harness=${params.harness} error=${String(error)}`);
      return "none";
    }
  };
  return {
    ready: (provider) => standing(provider) === "ready",
  };
}

/**
 * The endpoint's models for the session, and its own model when the endpoint serves it. `main` is undefined when the
 * session has no model of Arc's choosing or the endpoint does not serve any it may start on: the caller then does not
 * route a new session, which would otherwise run on a model nobody can serve. Throws when the model list or the
 * routing store cannot be read.
 */
export async function readHarnessEndpointModels(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  /** The model pinned on the session itself (its runtime options' `model`), which wins over its profile. */
  pinned?: string;
  /** The routing profile its agent names; none for its harness's built-in one. */
  profile?: string | null;
  /** Session key or explicit pool scope (`session -> project -> agent -> harness`, T-1210). */
  sessionKey?: string;
  poolScope?: HarnessPoolScope;
  /** The endpoint's model list (`listProtocolProxyModels`); the registered source by default. */
  listServed?: (cfg?: PlayerOneConfig) => Promise<ListedModel[]>;
  /** The session's candidates (`session-profile.ts`); read from the routing store by default. */
  readCandidates?: (params: {
    harness: string;
    cfg?: PlayerOneConfig;
    pinned?: string;
    profile?: string | null;
  }) => HarnessSessionCandidates;
  /** Whether the harness's list can serve a provider now; read from its accounts by default. */
  ready?: (provider: string) => boolean;
  /** Optional auth store / pool list overrides for tests. */
  store?: AuthProfileStore;
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  familyHarnessesOf?: HarnessFamilyReader;
}): Promise<HarnessEndpointModels> {
  const candidates = (params.readCandidates ?? readHarnessSessionCandidates)({
    harness: params.harness,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    ...(params.pinned ? { pinned: params.pinned } : {}),
    ...(params.profile ? { profile: params.profile } : {}),
  });
  const profile = candidates.profile ? { profile: candidates.profile } : {};
  if (candidates.providers.length === 0) {
    return { served: [], ...profile };
  }
  const listed = await (params.listServed ?? requireProtocolProxyModelSource())(params.cfg);
  const poolScope =
    params.poolScope ??
    (params.sessionKey ? resolveHarnessScopeForSession({ sessionKey: params.sessionKey }) : undefined);
  const pool = createPoolLookup({
    harness: params.harness,
    cfg: params.cfg,
    ...(poolScope ? { poolScope } : {}),
    ...(params.store ? { store: params.store } : {}),
    ...(params.readList ? { readList: params.readList } : {}),
    ...(params.familyHarnessesOf ? { familyHarnessesOf: params.familyHarnessesOf } : {}),
  });
  // One row per provider and id, the first the endpoint lists (its order is the one `/models` answers in).
  const byKey = new Map<string, ListedModel["model"]>();
  for (const entry of listed) {
    const provider = normalizeProviderId(entry.model.provider);
    const key = `${provider}/${entry.model.id}`;
    if (candidates.providers.includes(provider) && !byKey.has(key)) {
      byKey.set(key, { ...entry.model, provider });
    }
  }
  const several = candidates.providers.length > 1;
  const served: HarnessEndpointModel[] = candidates.providers.flatMap((provider) => {
    const rows = curatedRowsForProvider(provider);
    return [...byKey.values()]
      .filter((model) => model.provider === provider)
      .map((model) => ({
        id: model.id,
        ...(several ? { provider } : {}),
        names: { ...rows.find((row) => row.id === model.id)?.harnessNames },
        ...sizesOf(model),
        ...effortOf(provider, model, params.cfg),
      }));
  });
  const own = harnessDefinitionOf(params.harness)?.endpoint?.surface;
  const onEndpoint = (candidate: HarnessModelCandidate) => byKey.get(`${candidate.provider}/${candidate.id}`);
  const reaches = (candidate: HarnessModelCandidate) => {
    const row = onEndpoint(candidate);
    return row !== undefined && (own === undefined || surfaceForModel(own, row) !== undefined);
  };
  const reachable = candidates.models.filter(reaches);
  const ready = params.ready ?? pool.ready;
  // The pin is the only candidate when there is one; otherwise the profile is fallen along at the start.
  let main = candidates.pinned
    ? reachable[0]
    : (reachable.find((candidate) => ready(candidate.provider)) ?? reachable[0]);
  if (!main && !candidates.pinned && candidates.builtIn && harnessRunsOnPlan(params.harness)) {
    // A harness's own built-in profile is its family's coding rows, which may hold no model its accounts are served: a
    // GitHub Copilot Free account is served GPT-4.1 alone (lane W's live check, 23 Nov 2026). A harness on a plan falls
    // to the first of its family's other rows, in the catalogue's order, that the endpoint serves it (it lists only what
    // each account may use: a model that bills past an allowance only where the account allows it,
    // `agents/providers/github-copilot-models.ts`) and that the one rule lets run by itself, so the default works with
    // no pin. A per-token harness gets no model nobody chose (no silent spend), and a profile someone named holds to its
    // own models.
    const routable = routableHarnessRef();
    const fallen = candidates.providers
      .flatMap((provider) =>
        curatedRowsForProvider(provider)
          .filter((row) => row.manualOnly !== true)
          .map((row) => ({ provider, id: row.id })),
      )
      .filter((candidate) => reaches(candidate) && routable(`${candidate.provider}/${candidate.id}`));
    main = fallen.find((candidate) => ready(candidate.provider)) ?? fallen[0];
  }
  const offWire = candidates.models.find(
    (candidate) => onEndpoint(candidate) !== undefined && !reachable.includes(candidate),
  );
  if (!main) {
    return {
      provider: candidates.models[0]?.provider ?? candidates.providers[0],
      served,
      ...profile,
      ...(offWire ? { offWire: `${offWire.provider}/${offWire.id}` } : {}),
    };
  }
  const row = onEndpoint(main);
  const surface = own && row ? surfaceForModel(own, row) : undefined;
  const chain =
    candidates.pinned || !reachable.includes(main)
      ? []
      : reachable.map((candidate) => `${candidate.provider}/${candidate.id}`);
  const effectivePoolId = (() => {
    try {
      const resolved = resolveEffectiveHarnessPool({
        harness: params.harness,
        ...(poolScope ? { scope: poolScope } : {}),
        ...(params.store ? { store: params.store } : {}),
        ...(params.cfg ? { cfg: params.cfg } : {}),
      });
      return !resolved.unreadable && resolved.source !== "legacy" ? resolved.poolId : undefined;
    } catch {
      return undefined;
    }
  })();
  const profilePins = (() => {
    const out: Record<string, string[]> = {};
    const storeForPins =
      params.store ??
      (() => {
        try {
          return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
        } catch {
          return null;
        }
      })();
    for (const provider of candidates.providers) {
      const relevant = candidates.pinned
        ? candidates.pinned.provider === provider
          ? [candidates.pinned]
          : []
        : reachable.filter((candidate) => candidate.provider === provider);
      if (relevant.length === 0 || relevant.some((candidate) => !candidate.profileId)) {
        continue;
      }
      const allowed = resolvePayerAffinityProfilesForSet({
        store: storeForPins,
        profileIds: relevant.map((candidate) => candidate.profileId!),
        provider,
        ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
        includeSameConnectionSiblings: true,
      });
      if (allowed.length > 0) {
        out[provider] = allowed;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  })();
  return {
    main: main.id,
    provider: main.provider,
    ...(main.thinking ? { thinking: main.thinking } : {}),
    served,
    ...profile,
    ...(profilePins ? { profilePins } : {}),
    ...(surface && surface !== own ? { surface } : {}),
    ...(chain.length > 1 ? { chain } : {}),
  };
}
