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
 *
 * A model that waits for the operator's yes (`model-yes.ts`) is passed over while another can start the session, and
 * named in `waitForYes` so they are asked. When only such models are left the session starts on the first, and its first
 * request asks. An entry that names an account is not passed over for want of a yes: the session starts on it and asks.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolvePayerAffinityProfilesForSet } from "../../agents/auth-profiles/payer-affinity.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessRunsOnPlan, routableHarnessRef } from "../../agents/harness-model.js";
import { requireProtocolProxyModelSource } from "../../agents/protocol-proxy-model-source.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { resolveEffectiveEffortSpec } from "../../agents/providers/delegated-effort.js";
import { accountKnownToOfferModel } from "../../agents/providers/model-declined-by-accounts.js";
import { removedAccountRecordIfSingleStore } from "../../agents/routing/removed-account-refusal.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { blendedPricePerMillion } from "../../catalog/catalogue-format.js";
import { curatedProviderAccount, curatedRowsForProvider } from "../../catalog/curated-models.js";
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
import { accountAtLimit, entryProblemOf } from "./entry-account.js";
import { readHarnessOnLimit } from "./limit-option.js";
import { pluginFamilyReader } from "./list-store.js";
import { type HarnessFamilyReader, type HarnessListedAccount, usableListedAccounts } from "./list.js";
import { accountsWaitingForModelYes } from "./model-yes.js";
import { keptForPick } from "./only-when-picked.js";
import { poolHarnessOfSession } from "./ordinary-agent-pool.js";
import { harnessListServes } from "./plan-account.js";
import { readHarnessPoolProviders } from "./providers.js";
import { samePayerAs } from "./same-payer.js";
import {
  type HarnessModelCandidate,
  type HarnessSessionCandidates,
  personNamedAccounts,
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

/** An entry of the session's profile that names an account. */
type NamedCandidate = HarnessModelCandidate & { profileId: string };

const namesAccount = (candidate: HarnessModelCandidate): candidate is NamedCandidate =>
  candidate.profileId !== undefined;

const refOf = (candidate: HarnessModelCandidate): string => `${candidate.provider}/${candidate.id}`;

/**
 * Whether every account of a harness's list that a session could be placed on for the provider is known to offer a
 * model: it served the model since the process started, with no refusal since (`canon/model-account-refusal.ts`), and
 * no router list it has says otherwise. A router list that carries the model is not enough
 * (`accountKnownToOfferModel`). Every one, because a conversation stays on the account it was placed on, and
 * nothing makes a call to find out. Accounts that need the operator's yes, or are used only when picked, are not places.
 */
export function harnessListOffersModel(
  list: readonly HarnessListedAccount[],
  provider: string,
  modelId: string,
  store: AuthProfileStore | undefined,
): boolean {
  // A person's own chat can be placed on an account agents may not use, so that one counts too.
  const places = list.filter(
    (account) => normalizeProviderId(account.provider) === provider && !account.needsOk && !account.onlyWhenPicked,
  );
  return (
    places.length > 0 &&
    places.every((account) =>
      // A router's list is not about the account: a harness starts on the row only once the account served it.
      accountKnownToOfferModel({ store, provider, modelId, profileId: account.profileId, listsCount: false }),
    )
  );
}

/**
 * The provider's most capable row that costs no more than `limitId`'s, the newer of two equals, among those `accept`
 * lets through: never a row picked for sorting first. Undefined when `limitId` has no known price, or nothing passes.
 */
export function bestAffordableRow(
  provider: string,
  limitId: string,
  accept: (id: string) => boolean,
): string | undefined {
  const rows = curatedRowsForProvider(provider);
  const limitRow = rows.find((row) => row.id === limitId);
  const limit = limitRow?.cost ? blendedPricePerMillion(limitRow.cost) : undefined;
  if (limit === undefined) {
    return undefined;
  }
  let best: (typeof rows)[number] | undefined;
  for (const row of rows) {
    if (
      row.id === limitId ||
      !row.cost ||
      !row.grades ||
      row.manualOnly === true ||
      blendedPricePerMillion(row.cost) > limit ||
      !accept(row.id)
    ) {
      continue;
    }
    const newer = (row.releasedAt ?? "") > (best?.releasedAt ?? "");
    if (!best || row.grades.power > (best.grades?.power ?? 0) || (row.grades.power === best.grades?.power && newer)) {
      best = row;
    }
  }
  return best?.id;
}

type PoolLookup = {
  ready: (provider: string) => boolean;
  /** Of an entry that names no account: every account that could serve its model waits for the operator's yes to it. */
  waits: (candidate: HarnessModelCandidate) => boolean;
  /**
   * How the account an entry names stands for it: `ready` too when it can't be used and another of its router's can serve
   * now. Undefined when the accounts can't be read.
   */
  named: (entry: NamedCandidate) => "ready" | "resting" | "at-limit" | "none" | undefined;
  /** Why the account an entry names can't be used. */
  problem: (entry: NamedCandidate) => string;
  /** Whether another account of the pool can serve that entry's model now, with no yes to wait for. */
  othersReady: (entry: NamedCandidate) => boolean;
  /** Whether that account was removed. */
  removed: (entry: NamedCandidate) => boolean;
  /** `harnessListOffersModel` over the harness's list; accounts that cannot be read know nothing. */
  offers: (provider: string, modelId: string) => boolean;
};

/**
 * Lazy reader of the harness's pool standing. Accounts that cannot be read are no
 * reason to move along the profile: the session starts on the first model, as before profiles.
 */
function createPoolLookup(params: {
  harness: string;
  cfg: PlayerOneConfig | undefined;
  poolScope?: HarnessPoolScope;
  /** `poolHarnessOfSession`. */
  poolHarness?: "arc";
  /** The pool bound to the session, when there is one. */
  poolId?: string;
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
            ...(params.poolHarness ? { poolHarness: params.poolHarness } : {}),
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
    waits: (candidate) => {
      const loaded = namesAccount(candidate) ? null : load();
      if (!loaded) {
        return false;
      }
      const { provider, id } = candidate;
      const usable = usableListedAccounts(loaded.list, provider, loaded.store);
      return (
        usable.length > 0 &&
        accountsWaitingForModelYes(loaded.store, usable, { provider, modelId: id }).length === usable.length
      );
    },
    named: (entry) => {
      const loaded = load();
      if (!loaded) {
        return undefined;
      }
      try {
        const { store, now } = loaded;
        const serves = (profileIds: readonly string[]) =>
          harnessListServes({
            harness: params.harness,
            provider: entry.provider,
            list: loaded.list.filter((account) => profileIds.includes(account.profileId)),
            store,
            cfg: params.cfg,
            now,
            familyHarnessesOf: loaded.familyHarnessesOf,
            named: personNamedAccounts([entry]),
          });
        const own = serves([entry.profileId]);
        if (own !== "none") {
          return accountAtLimit(store, entry.profileId, entry.id, now) ? "at-limit" : own;
        }
        // It can't be used, whatever limit it still carries: only another account of its payer that can serve now does.
        const others = samePayerAs({
          store,
          profileId: entry.profileId,
          provider: entry.provider,
          ...(params.poolId ? { poolId: params.poolId } : {}),
        }).filter((profileId) => profileId !== entry.profileId && !accountAtLimit(store, profileId, entry.id, now));
        return serves(others) === "ready" ? "ready" : "none";
      } catch (error) {
        log.warn(`evt=harness-profile-standing-unread harness=${params.harness} error=${String(error)}`);
        return undefined;
      }
    },
    problem: (entry) => {
      const loaded = load();
      return loaded
        ? entryProblemOf({
            store: loaded.store,
            profileId: entry.profileId,
            listed: loaded.list.filter((account) => !account.needsOk).map((account) => account.profileId),
            modelId: entry.id,
            now: loaded.now,
          }).why
        : "can't be read";
    },
    othersReady: (entry) => {
      const loaded = load();
      if (!loaded) {
        return false;
      }
      try {
        return (
          harnessListServes({
            harness: params.harness,
            provider: entry.provider,
            list: loaded.list.filter(
              ({ profileId }) =>
                profileId !== entry.profileId &&
                !accountAtLimit(loaded.store, profileId, entry.id, loaded.now) &&
                accountsWaitingForModelYes(loaded.store, [profileId], { provider: entry.provider, modelId: entry.id })
                  .length === 0,
            ),
            store: loaded.store,
            cfg: params.cfg,
            now: loaded.now,
            familyHarnessesOf: loaded.familyHarnessesOf,
          }) === "ready"
        );
      } catch (error) {
        log.warn(`evt=harness-profile-standing-unread harness=${params.harness} error=${String(error)}`);
        return false;
      }
    },
    removed: (entry) => {
      const store = load()?.store;
      return (
        store !== undefined &&
        removedAccountRecordIfSingleStore(entry.profileId, (id) => Boolean(store.profiles[id])) !== undefined
      );
    },
    offers: (provider, modelId) => {
      const loaded = load();
      return loaded ? harnessListOffersModel(loaded.list, provider, modelId, loaded.store) : false;
    },
  };
}

type StartChoice = {
  main?: HarnessModelCandidate;
  /** The entries the session may run on, in order. */
  along: HarnessModelCandidate[];
  /** Every entry of the profile, whether the endpoint serves it now or not. */
  entries: readonly HarnessModelCandidate[];
  stoppedAt?: NamedCandidate;
  leftAtLimit?: NamedCandidate;
};

/**
 * The entry a session with no model of its own starts on. One that names no account is passed over when the pool can't
 * serve its provider now, or while its model waits for the operator's yes. One that names an account is passed over only
 * at that account's limit, when no other account of the pool can serve it; where the account can't be used, the start
 * stops there. A later entry whose account was removed is left out, as the start's own decision leaves it out.
 */
function chooseStartEntry(params: {
  models: readonly HarnessModelCandidate[];
  reaches: (candidate: HarnessModelCandidate) => boolean;
  ready: (provider: string) => boolean;
  pool: PoolLookup;
  /** At a limit the session waits for its account. */
  waits: () => boolean;
}): StartChoice {
  const { reaches, ready, pool } = params;
  const models = params.models.filter((entry, index) => index === 0 || !namesAccount(entry) || !pool.removed(entry));
  const unreached = models.findIndex((entry) => namesAccount(entry) && !reaches(entry));
  const along = (unreached < 0 ? models : models.slice(0, unreached)).filter(reaches);
  const heldProviders = new Set<string>();
  let leftAtLimit: NamedCandidate | undefined;
  const startOn = (main: HarnessModelCandidate): StartChoice => ({
    main,
    along,
    entries: params.models,
    ...(leftAtLimit && refOf(leftAtLimit) !== refOf(main) ? { leftAtLimit } : {}),
  });
  // The first that only a yes keeps from starting: started on, so that it asks, where the start would else stop.
  let passedOver: StartChoice | undefined;
  for (const entry of along) {
    if (heldProviders.has(entry.provider)) {
      continue;
    }
    if (!namesAccount(entry)) {
      if (!ready(entry.provider)) {
        continue;
      }
      if (!pool.waits(entry)) {
        return startOn(entry);
      }
      passedOver ??= startOn(entry);
      continue;
    }
    const standing = pool.named(entry);
    if (standing === "none") {
      return passedOver ?? { along, entries: params.models, stoppedAt: entry };
    }
    const rotates = curatedProviderAccount(entry.provider)?.noAccountRotation !== true;
    if (standing !== "at-limit" || params.waits() || (rotates && pool.othersReady(entry))) {
      return startOn(entry);
    }
    if (!rotates) {
      // A limit never moves such a provider's session to another of its accounts.
      heldProviders.add(entry.provider);
    }
    leftAtLimit ??= entry;
  }
  const stopped = models[unreached];
  if (stopped && namesAccount(stopped)) {
    return passedOver ?? { along, entries: params.models, stoppedAt: stopped };
  }
  // Every account is at its limit or waits for a yes: the first entry that needs none answers with the reset, else the
  // first asks.
  const main = along.find((entry) => !pool.waits(entry)) ?? along[0];
  return { along, entries: params.models, ...(main ? { main } : {}) };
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
  /** No person named the account in `pinned` (`agents/agent-harness/model-account-source.ts`). */
  pinnedNotByPerson?: boolean;
  /** The routing profile its agent names; none for its harness's built-in one. */
  profile?: string | null;
  /** True when an agent (rather than the operator) attached `profile`. */
  profileNotByPerson?: boolean;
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
    pinnedNotByPerson?: boolean;
    profile?: string | null;
    profileNotByPerson?: boolean;
  }) => HarnessSessionCandidates;
  /** Whether the harness's list can serve a provider now; read from its accounts by default. */
  ready?: (provider: string) => boolean;
  /** Whether the harness's list is known to offer a model (`harnessListOffersModel`); read from its accounts by default. */
  offers?: (provider: string, modelId: string) => boolean;
  /** Optional auth store / pool list overrides for tests. */
  store?: AuthProfileStore;
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  familyHarnessesOf?: HarnessFamilyReader;
}): Promise<HarnessEndpointModels> {
  let candidates = (params.readCandidates ?? readHarnessSessionCandidates)({
    harness: params.harness,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    ...(params.pinned ? { pinned: params.pinned } : {}),
    ...(params.pinnedNotByPerson ? { pinnedNotByPerson: true } : {}),
    ...(params.profile ? { profile: params.profile } : {}),
    ...(params.profileNotByPerson ? { profileNotByPerson: true } : {}),
  });
  const profile = candidates.profile ? { profile: candidates.profile } : {};
  if (candidates.providers.length === 0) {
    return { served: [], ...profile };
  }
  const listed = await (params.listServed ?? requireProtocolProxyModelSource())(params.cfg);
  const poolScope =
    params.poolScope ??
    (params.sessionKey ? resolveHarnessScopeForSession({ sessionKey: params.sessionKey }) : undefined);
  const lastResort = poolHarnessOfSession(params.sessionKey);
  const effectivePoolId = (() => {
    try {
      const resolved = resolveEffectiveHarnessPool({
        harness: params.harness,
        ...lastResort,
        ...(poolScope ? { scope: poolScope } : {}),
        ...(params.store ? { store: params.store } : {}),
        ...(params.cfg ? { cfg: params.cfg } : {}),
      });
      return !resolved.unreadable && resolved.source !== "legacy" ? resolved.poolId : undefined;
    } catch {
      return undefined;
    }
  })();
  const pool = createPoolLookup({
    ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
    harness: params.harness,
    cfg: params.cfg,
    ...lastResort,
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
  // A row that took its provider's default in this build (`defaultFromTaken`) waits until an account is known to offer
  // it: the default, and the harness names background work and subagents ask for, stay with the rows that held them.
  const offers = params.offers ?? pool.offers;
  const waits = (provider: string, id: string): boolean =>
    curatedRowsForProvider(provider).find((row) => row.id === id)?.defaultFromTaken !== undefined &&
    !offers(provider, id);
  const served: HarnessEndpointModel[] = candidates.providers.flatMap((provider) => {
    const rows = curatedRowsForProvider(provider);
    const namesBack = new Map<string, Record<string, string>>();
    for (const row of rows) {
      // Whether or not the endpoint lists the waiting row: its names belong to the held rows either way.
      if (row.defaultFromTaken?.harnessNames && waits(provider, row.id)) {
        for (const [harness, heldBy] of Object.entries(row.defaultFromTaken.harnessNames)) {
          const name = row.harnessNames?.[harness as keyof typeof row.harnessNames];
          if (heldBy && name) {
            namesBack.set(heldBy, { ...namesBack.get(heldBy), [harness]: name });
          }
        }
      }
    }
    return [...byKey.values()]
      .filter((model) => model.provider === provider)
      .map((model) => {
        const row = rows.find((candidate) => candidate.id === model.id);
        const waiting = waits(provider, model.id);
        const names = waiting ? { ...namesBack.get(model.id) } : { ...row?.harnessNames, ...namesBack.get(model.id) };
        return {
          id: model.id,
          ...(several ? { provider } : {}),
          names,
          ...(waiting ? { waiting: true as const } : {}),
          ...(model.api ? { api: model.api } : {}),
          ...sizesOf(model),
          ...effortOf(provider, model, params.cfg),
        };
      });
  });
  const own = harnessDefinitionOf(params.harness)?.endpoint?.surface;
  const onEndpoint = (candidate: HarnessModelCandidate) => byKey.get(`${candidate.provider}/${candidate.id}`);
  const reaches = (candidate: HarnessModelCandidate) => {
    const row = onEndpoint(candidate);
    return row !== undefined && (own === undefined || surfaceForModel(own, row) !== undefined);
  };
  // A pin that named a tier (`opus`) is the tier: while the row that took it waits, the row that held it answers.
  if (candidates.pinned && candidates.pinnedName && waits(candidates.pinned.provider, candidates.pinned.id)) {
    const { pinned, pinnedName } = candidates;
    const row = curatedRowsForProvider(pinned.provider).find((candidate) => candidate.id === pinned.id);
    const taken = row?.defaultFromTaken;
    const nameKey = Object.entries(row?.harnessNames ?? {}).find(([, value]) => value === pinnedName)?.[0];
    const held =
      (nameKey ? (taken?.harnessNames as Record<string, string> | undefined)?.[nameKey] : undefined) ??
      (row?.alias === pinnedName ? taken?.alias : undefined);
    if (held) {
      const heldPin = { ...pinned, id: held };
      candidates = { ...candidates, pinned: heldPin, models: [heldPin] };
    }
  }
  // Only a profile that follows the catalogue passes over a waiting row: a pin, a rule or a profile someone wrote names
  // the model it means.
  // A waiting row gives way to the row that held its default, where the profile does not already name that one (a rule
  // that picks by role names only the recommended row).
  // The held row stands in only where the operator lets it run by itself; else the provider's most capable row that
  // costs no more, is allowed, served and not waiting.
  const routable = routableHarnessRef();
  const heldFor = (candidate: HarnessModelCandidate): HarnessModelCandidate[] => {
    const { provider } = candidate;
    const usable = (id: string) =>
      routable(`${provider}/${id}`) && !waits(provider, id) && reaches({ ...candidate, id });
    const held = curatedRowsForProvider(provider).find((row) => row.id === candidate.id)?.defaultFromTaken?.recommended;
    const standIn = held && usable(held) ? held : bestAffordableRow(provider, candidate.id, usable);
    const named = candidates.models.some((other) => other.provider === provider && other.id === standIn);
    return standIn && !named ? [{ ...candidate, id: standIn }] : [];
  };
  const passedOver =
    candidates.pinned || !candidates.followsCatalogue
      ? candidates.models
      : candidates.models.flatMap((candidate) =>
          waits(candidate.provider, candidate.id) ? heldFor(candidate) : [candidate],
        );
  // With nothing else to start on, a waiting row is still better than no model.
  const startModels = passedOver.some(reaches) ? passedOver : candidates.models;
  const ready = params.ready ?? pool.ready;
  // The pin is the only candidate when there is one; otherwise the profile is fallen along at the start.
  const start: StartChoice = candidates.pinned
    ? { along: startModels.filter(reaches), entries: [], main: startModels.find(reaches) }
    : chooseStartEntry({
        models: startModels,
        reaches,
        ready,
        pool,
        waits: () => readHarnessOnLimit(params.harness, params.cfg, candidates.profile) === "wait",
      });
  let { main } = start;
  const stopReasonOf = (entry: NamedCandidate) =>
    reaches(entry) ? pool.problem(entry) : "is named for a model Arc's endpoint can't serve here";
  const entryAccounts =
    start.entries.length > 0
      ? {
          entryAccounts: start.entries.map((entry, index) => ({
            model: refOf(entry),
            ...(entry.profileId ? { profileId: entry.profileId } : {}),
            ...(index > 0 && namesAccount(entry) && pool.removed(entry) ? { removed: true as const } : {}),
          })),
        }
      : {};
  const namedByPerson = personNamedAccounts(candidates.pinned ? [candidates.pinned] : start.entries);
  const byPerson = namedByPerson.length > 0 ? { personNamedAccounts: namedByPerson } : {};
  if (!main && !start.stoppedAt && !candidates.pinned && candidates.builtIn && harnessRunsOnPlan(params.harness)) {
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
      .filter(
        (candidate) =>
          reaches(candidate) &&
          routable(`${candidate.provider}/${candidate.id}`) &&
          !waits(candidate.provider, candidate.id),
      );
    const free = fallen.filter((candidate) => !pool.waits(candidate));
    main = free.find((candidate) => ready(candidate.provider)) ?? free[0] ?? fallen[0];
  }
  const offWire = candidates.models.find((candidate) => onEndpoint(candidate) !== undefined && !reaches(candidate));
  if (!main) {
    return {
      provider: candidates.models[0]?.provider ?? candidates.providers[0],
      served,
      ...profile,
      ...entryAccounts,
      ...byPerson,
      ...(start.stoppedAt
        ? { stoppedAtEntry: refOf(start.stoppedAt), stoppedBecause: stopReasonOf(start.stoppedAt) }
        : {}),
      ...(offWire ? { offWire: `${offWire.provider}/${offWire.id}` } : {}),
      ...(candidates.onlyForOtherHarnesses ? { onlyForOtherHarnesses: true as const } : {}),
    };
  }
  const row = onEndpoint(main);
  const surface = own && row ? surfaceForModel(own, row) : undefined;
  const along = candidates.pinned || !start.along.includes(main) ? [] : start.along;
  const chain = along.map(refOf);
  // Up to the model the session would have started on with every yes given: a later one is not reached yet.
  const reached = Math.max(
    along.indexOf(main),
    along.findIndex((candidate) => !namesAccount(candidate) && ready(candidate.provider)) + 1,
  );
  const waitForYes = along
    .slice(0, reached)
    .filter((candidate) => candidate !== main && pool.waits(candidate))
    .map(refOf);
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
    // The session's own model's account alone: a routing entry's goes by the entry the session is on (`entryAccounts`).
    if (candidates.pinned?.profileId) {
      const { provider } = candidates.pinned;
      const named = [candidates.pinned.profileId];
      const allowed = resolvePayerAffinityProfilesForSet({
        store: storeForPins,
        profileIds: named,
        provider,
        ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
        includeSameConnectionSiblings: true,
        // With no pool bound, the harness's own list says which accounts serve it, by the filter below.
        onlyWhenPickedToo: effectivePoolId === undefined,
        // Another account of the same router joins the named one only when it may be used by itself.
      }).filter((profileId) => named.includes(profileId) || !storeForPins || !keptForPick(storeForPins, profileId));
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
    ...entryAccounts,
    ...byPerson,
    ...(start.leftAtLimit
      ? { leftAtLimit: { model: refOf(start.leftAtLimit), profileId: start.leftAtLimit.profileId } }
      : {}),
    ...(surface && surface !== own ? { surface } : {}),
    ...(chain.length > 1 ? { chain } : {}),
    ...(waitForYes.length > 0 ? { waitForYes } : {}),
  };
}
