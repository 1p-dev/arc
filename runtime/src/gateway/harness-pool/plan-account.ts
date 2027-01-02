/**
 * Whether Arc holds an account to route a harness through its endpoint: this is what decides whether a harness the
 * gateway starts goes through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`). It reads the harness's own
 * list (`list.ts`) for the provider its model comes from:
 *
 * - An account of that provider in the list routes it, resting or not: a plan account, or one that bills and is on for
 *   chat or has the operator's yes for this harness. A model of the harness's own maker is no different.
 *
 * With none, the session is refused at its start (`harness-endpoint.ts`): every harness runs only through Arc's
 * endpoint (Frank, 22 Nov 2026). The providers are those the session's candidate models
 * come from (`session-profile.ts`): the model pinned on the session (a harness agent's own) when it names one, else its
 * routing profile's, else the harness's rule's or its family's; any one of them routes it. A harness with none (OpenCode
 * with no model, no profile and no rule) has no provider to route to.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolvePayerAffinityProfilesForSet } from "../../agents/auth-profiles/payer-affinity.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  type HarnessPoolScope,
  readEffectiveHarnessListedAccounts,
  resolveEffectiveHarnessPool,
  resolveHarnessScopeForSession,
} from "./effective-pool.js";
import { pluginFamilyReader } from "./list-store.js";
import { type HarnessFamilyReader, type HarnessListedAccount, usableListedAccounts } from "./list.js";
import { poolHarnessOfSession } from "./ordinary-agent-pool.js";
import {
  type HarnessModelCandidate,
  type HarnessSessionCandidates,
  personNamedAccounts,
  readHarnessSessionCandidates,
} from "./session-profile.js";
import { readPoolStanding } from "./standing.js";

/**
 * Whether Arc can route the harness: it can, it has no model to route, no account in its list serves that model, or the
 * only one that does is used only when picked.
 */
export type HarnessRoutingAccount = "routes" | "no-model" | "no-account" | "only-when-picked";

/** A harness's list asked about one provider. */
type HarnessListQuestion = {
  harness: string;
  provider: string;
  list: readonly HarnessListedAccount[];
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  now: number;
  /** The accounts the models of `provider` are named with: one used only when picked counts when it is among them. */
  named?: readonly string[];
};

/**
 * Whether the harness's list holds an account that may serve it on `provider`: `ready` with one usable now, `resting`
 * with only accounts at a limit, `none` without one.
 */
export function harnessListServes(params: HarnessListQuestion): "ready" | "resting" | "none" {
  const { provider } = params;
  // One that waits for the operator's OK (`needsOk`) is left out.
  const listed = usableListedAccounts(params.list, provider, params.store, params.named);
  const accounts = readPoolStanding({
    store: params.store,
    provider,
    cfg: params.cfg,
    now: params.now,
    listed,
  }).accounts;
  if (accounts.length === 0) {
    return "none";
  }
  return accounts.some((account) => account.restingUntil === undefined) ? "ready" : "resting";
}

/** For a list that serves nothing: whether an account used only when picked is what is left out of it. */
export function harnessListKeptForPick(params: HarnessListQuestion): boolean {
  const kept = params.list.filter((account) => account.onlyWhenPicked).map((account) => account.profileId);
  return kept.length > 0 && harnessListServes({ ...params, named: kept }) !== "none";
}

/** Throws when the routing table or the accounts cannot be read; the caller decides what that means. */
export function harnessPoolRoutingAccount(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  /** The model pinned on the session itself, whose provider it routes to when it names one. */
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
  store?: AuthProfileStore;
  now?: number;
  /** The session's candidates (`session-profile.ts`); read from the routing store by default. */
  readCandidates?: (params: {
    harness: string;
    cfg?: PlayerOneConfig;
    pinned?: string;
    pinnedNotByPerson?: boolean;
    profile?: string | null;
    profileNotByPerson?: boolean;
  }) => HarnessSessionCandidates;
  /** The harness's providers when no profile or pin names a model; for a test. */
  readProviders?: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  familyHarnessesOf?: HarnessFamilyReader;
}): HarnessRoutingAccount {
  const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  const now = params.now ?? Date.now();
  const readProviders = params.readProviders;
  const read =
    params.readCandidates ??
    (readProviders
      ? (input: Parameters<typeof readHarnessSessionCandidates>[0]) =>
          readHarnessSessionCandidates(input, {
            profileModels: () => undefined,
            ruleModel: () => undefined,
            poolProviders: readProviders,
          })
      : readHarnessSessionCandidates);
  // The providers its candidate models come from, in the order it tries them: the pin's alone, else its profile's, any
  // of which can start it (it falls along its profile at the start). With no model of Arc's choosing, the provider its
  // harness's own model would come from, alone.
  const candidates = read({
    harness: params.harness,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    ...(params.pinned ? { pinned: params.pinned } : {}),
    ...(params.pinnedNotByPerson ? { pinnedNotByPerson: true } : {}),
    ...(params.profile ? { profile: params.profile } : {}),
    ...(params.profileNotByPerson ? { profileNotByPerson: true } : {}),
  });
  // A pinned model routes on its own provider alone: it is the model the session runs.
  const providers = candidates.pinned
    ? [candidates.pinned.provider]
    : candidates.models.length > 0
      ? candidates.providers
      : candidates.providers.slice(0, 1);
  if (providers.length === 0) {
    return "no-model";
  }
  const familyHarnessesOf = params.familyHarnessesOf ?? pluginFamilyReader(params.cfg);
  const scope =
    params.poolScope ??
    (params.sessionKey ? resolveHarnessScopeForSession({ sessionKey: params.sessionKey }) : undefined);
  const lastResort = poolHarnessOfSession(params.sessionKey);
  const list = params.readList
    ? params.readList(params.harness, store, params.cfg)
    : readEffectiveHarnessListedAccounts({
        harness: params.harness,
        ...lastResort,
        ...(scope ? { scope } : {}),
        store,
        ...(params.cfg ? { cfg: params.cfg } : {}),
        familyHarnessesOf,
      });
  const effectivePoolId = (() => {
    try {
      const resolved = resolveEffectiveHarnessPool({
        harness: params.harness,
        ...lastResort,
        ...(scope ? { scope } : {}),
        store,
        ...(params.cfg ? { cfg: params.cfg } : {}),
      });
      return !resolved.unreadable && resolved.source !== "legacy" ? resolved.poolId : undefined;
    } catch {
      return undefined;
    }
  })();
  /** The accounts asked for one model: the one it is named with, or the whole list when it names none. */
  const asked = (model: HarnessModelCandidate): { list: HarnessListedAccount[]; named?: string[] } => {
    if (!model.profileId) {
      return { list };
    }
    // A named account answers with the others of its router, which pay as it does (`same-payer.ts`).
    const allowed = new Set(
      resolvePayerAffinityProfilesForSet({
        store,
        profileIds: [model.profileId],
        provider: model.provider,
        ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
        includeSameConnectionSiblings: true,
        // Its own list, with no pool bound, says which accounts serve it.
        onlyWhenPickedToo: effectivePoolId === undefined,
      }),
    );
    return { list: list.filter((entry) => allowed.has(entry.profileId)), named: personNamedAccounts([model]) };
  };
  const models = candidates.pinned ? [candidates.pinned] : candidates.models;
  const questions = providers.flatMap((provider) => {
    const named = models.filter((model) => model.provider === provider);
    return (named.length > 0 ? named.map(asked) : [{ list }]).map((accounts) => ({
      harness: params.harness,
      provider,
      ...accounts,
      store,
      cfg: params.cfg,
      now,
    }));
  });
  if (questions.some((question) => harnessListServes(question) !== "none")) {
    return "routes";
  }
  return questions.some(harnessListKeptForPick) ? "only-when-picked" : "no-account";
}
