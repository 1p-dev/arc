/**
 * The once-only move of trial plan accounts from Player One Provider to Player One Trial (D-1207, two Player One
 * extensions; arc-arc `arc-000000000000/plans/two-player-one-extensions/03-trial.md`, step 2).
 *
 * Before Player One Trial was its own provider, every plan account was `player-one-provider:plan-<id>`. A trial plan's
 * account (a plan the marker does not list as `tier: "paid"`) now belongs to Player One Trial, `player-one-trial:
 * plan-<id>`. A paid plan's stays where it is. Keys pasted by hand (`player-one-provider:default`) are never touched.
 *
 * Three steps, so a run cut short at any point finishes on the next boot:
 *   0. Each moving plan's Vault item is granted to Player One Trial as well, revoking nothing: from here until the
 *      end the key resolves for the account under either id, so a turn in between never meets "no credentials" and
 *      leaves no mark on the account (Roll 69's trap).
 *   1. One auth-store write renames each account, carrying its places, uses, billing, switch-off, order and usage
 *      stats, and marks the new account `playerOneTrialMovePending`. The rename and the mark are one write.
 *   2. For every account still marked: Player One Provider's grant on the item is revoked (Player One Trial's stays),
 *      routing.db's rows and account pools naming the old account or the old model ref are moved, the old account id
 *      is redirected for sessions (`migrated_profiles`), Player One Trial's connection row is written, and only then is
 *      the mark cleared.
 *
 * Stored config pins are never rewritten (D-1201 A2): `player-one-provider/player-one-ai` reads as the trial's model
 * wherever a ref is parsed (`playerOneLegacyTrialModelRef`). The plan check's marker stays on Player One Provider's
 * row. The move runs on the plan lane (`withPlayerOnePlanLock`), started at gateway boot before anything else takes
 * the lane, so a plan check, a claim or an own-account removal always sees the moved accounts.
 */
import {
  isPlayerOnePlanCredential,
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanIdOfProfile,
  playerOnePlanProfilePrefix,
  playerOnePlanProviderForTier,
} from "../../canon/player-one-plans.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { writeMigratedProfiles } from "../routing/migration-redirects.js";
import { rewriteProfilesInAccountPools } from "../routing/pools-store.js";
import { type RoutingReferenceRewrite, retargetRoutingReferences } from "../routing/store.js";
import { getKnownProvider } from "./known-providers.js";
import {
  grantPlanItemTo,
  movePlanItemToProvider,
  readPlayerOnePlanMarker,
  withPlayerOnePlanLock,
} from "./player-one-plans.js";
import { normalizePlayerOneApprovedRootUrl } from "./player-one-proxy-hosts.js";
import { getProvider, upsertProvider } from "./store.js";

const log = createSubsystemLogger("player-one-trial-move");

/** The mark on a moved account whose phase 2 has not finished: written with the rename, cleared last. */
export const PLAYER_ONE_TRIAL_MOVE_PENDING_KEY = "playerOneTrialMovePending";

const OLD_MODEL_REF = `${PLAYER_ONE_PROVIDER_ID}/${PLAYER_ONE_AI_MODEL_ID}`;
const NEW_MODEL_REF = `${PLAYER_ONE_TRIAL_PROVIDER_ID}/${PLAYER_ONE_AI_MODEL_ID}`;

/** The auth store's maps keyed by account id: each moved account takes its entry along. */
const PROFILE_KEYED_FIELDS = [
  "accountPlace",
  "accountKindPlaces",
  "accountYes",
  "agentUse",
  "arcUse",
  "unattendedUse",
  "othersUse",
  "ownerBilling",
  "operatorDisabled",
  "usageStats",
] as const;

export type PlayerOneTrialMoveDeps = {
  updateStore: (updater: (store: AuthProfileStore) => boolean) => Promise<AuthProfileStore | null>;
  getVaultService: () => Promise<VaultService>;
  /** The plan check's marker plans, for each plan's tier. */
  planTiers: () => ReadonlyMap<string, unknown>;
  routing: (rewrite: RoutingReferenceRewrite) => Promise<unknown>;
  redirectProfiles: (entries: Record<string, string>) => void;
  rewritePools: (entries: Record<string, string>) => void;
  ensureTrialRow: () => void;
  readStore: () => AuthProfileStore;
};

const defaultDeps: PlayerOneTrialMoveDeps = {
  updateStore: (updater) => updateAuthProfileStoreWithLock({ updater, accountWrite: true }),
  getVaultService,
  planTiers: () => {
    const marker = readPlayerOnePlanMarker(getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
    return new Map((marker?.plans ?? []).map((plan) => [plan.id, plan.tier]));
  },
  routing: (rewrite) => retargetRoutingReferences(rewrite, { apply: true }),
  redirectProfiles: (entries) => {
    writeMigratedProfiles(entries);
  },
  rewritePools: (entries) => {
    rewriteProfilesInAccountPools(entries);
  },
  readStore: () => loadAuthProfileStore({ mode: "canonical-no-external-sync" }),
  ensureTrialRow: () => {
    if (getProvider(PLAYER_ONE_TRIAL_PROVIDER_ID)) {
      return;
    }
    const known = getKnownProvider(PLAYER_ONE_TRIAL_PROVIDER_ID);
    const inheritedBaseUrl = normalizePlayerOneApprovedRootUrl(getProvider(PLAYER_ONE_PROVIDER_ID)?.baseUrl);
    const targetBaseUrl = inheritedBaseUrl ?? known?.baseUrl;
    upsertProvider(
      {
        id: PLAYER_ONE_TRIAL_PROVIDER_ID,
        type: known?.type ?? PLAYER_ONE_TRIAL_PROVIDER_ID,
        ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : {}),
        ...(known?.api ? { api: known.api } : {}),
        enabled: true,
        discovery: false,
      },
      "plan-check",
    );
  },
};

const OLD_PREFIX = playerOnePlanProfilePrefix(PLAYER_ONE_PROVIDER_ID);
const NEW_PREFIX = playerOnePlanProfilePrefix(PLAYER_ONE_TRIAL_PROVIDER_ID);

/** The trial account a pre-move plan account becomes, or undefined for any other id. */
export function movedTrialProfileId(profileId: string): string | undefined {
  return profileId.startsWith(OLD_PREFIX) && playerOnePlanIdOfProfile(profileId)
    ? `${NEW_PREFIX}${profileId.slice(OLD_PREFIX.length)}`
    : undefined;
}

/** Phase 1, inside one store write: rename every trial plan account under Player One Provider. Returns the moves. */
export function renameTrialPlanAccounts(
  store: AuthProfileStore,
  planTiers: ReadonlyMap<string, unknown>,
): Record<string, string> {
  const moved: Record<string, string> = {};
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    const next = movedTrialProfileId(profileId);
    const planId = playerOnePlanIdOfProfile(profileId);
    if (!next || !planId || !isPlayerOnePlanCredential(credential)) {
      continue;
    }
    if (playerOnePlanProviderForTier(planTiers.get(planId)) !== PLAYER_ONE_TRIAL_PROVIDER_ID) {
      continue;
    }
    store.profiles[next] = {
      ...credential,
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      metadata: { ...credential.metadata, [PLAYER_ONE_TRIAL_MOVE_PENDING_KEY]: "1" },
    } as typeof credential;
    delete store.profiles[profileId];
    for (const field of PROFILE_KEYED_FIELDS) {
      const map = store[field] as Record<string, unknown> | undefined;
      if (map && Object.prototype.hasOwnProperty.call(map, profileId)) {
        map[next] = map[profileId];
        delete map[profileId];
      }
    }
    const oldOrder = store.order?.[PLAYER_ONE_PROVIDER_ID];
    if (oldOrder?.includes(profileId)) {
      store.order![PLAYER_ONE_PROVIDER_ID] = oldOrder.filter((id) => id !== profileId);
      if (store.order![PLAYER_ONE_PROVIDER_ID].length === 0) {
        delete store.order![PLAYER_ONE_PROVIDER_ID];
      }
      const trialOrder = store.order![PLAYER_ONE_TRIAL_PROVIDER_ID] ?? [];
      store.order![PLAYER_ONE_TRIAL_PROVIDER_ID] = trialOrder.includes(next) ? trialOrder : [...trialOrder, next];
    }
    if (store.lastGood?.[PLAYER_ONE_PROVIDER_ID] === profileId) {
      delete store.lastGood[PLAYER_ONE_PROVIDER_ID];
      store.lastGood[PLAYER_ONE_TRIAL_PROVIDER_ID] = next;
    }
    moved[profileId] = next;
  }
  return moved;
}

/** Trial accounts whose phase 2 is still to do. */
export function pendingTrialMoves(store: AuthProfileStore): string[] {
  return Object.entries(store.profiles).flatMap(([profileId, credential]) =>
    profileId.startsWith(NEW_PREFIX) && credential.metadata?.[PLAYER_ONE_TRIAL_MOVE_PENDING_KEY] === "1"
      ? [profileId]
      : [],
  );
}

function rewriteRef(ref: string, accounts: ReadonlyMap<string, string>): string | undefined {
  const { model, profile } = splitTrailingAuthProfile(ref);
  const movedModel = model === OLD_MODEL_REF ? NEW_MODEL_REF : model;
  const movedProfile = profile ? (accounts.get(profile) ?? profile) : undefined;
  const next = movedProfile ? `${movedModel}@${movedProfile}` : movedModel;
  return next === ref ? undefined : next;
}

/** routing.db's rewrite for the move: only the old trial model ref and the moved accounts, nothing else. */
export function trialMoveRoutingRewrite(accounts: ReadonlyMap<string, string>): RoutingReferenceRewrite {
  const chain = (models: readonly string[]) => {
    let changed = false;
    const next = models.map((ref) => {
      const moved = rewriteRef(ref, accounts);
      changed ||= moved !== undefined;
      return moved ?? ref;
    });
    return changed ? next : undefined;
  };
  const accountList = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((entry) => {
        const moved = typeof entry === "string" ? accounts.get(entry) : undefined;
        changed ||= moved !== undefined;
        return moved ?? entry;
      });
      return changed ? next : undefined;
    }
    if (value && typeof value === "object") {
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const moved = accountList(entry);
        changed ||= moved !== undefined;
        next[key] = moved ?? entry;
      }
      return changed ? next : undefined;
    }
    return undefined;
  };
  return {
    chain,
    providerOrder: () => undefined,
    harnessPool: (value) => accountList(value),
    rowKey: (key) => (key === OLD_MODEL_REF ? NEW_MODEL_REF : undefined),
    kindSeed: (value) => (typeof value === "string" ? rewriteRef(value, accounts) : undefined),
  };
}

/** Phase 2 for the marked accounts: Vault, routing.db, redirects, the connection row, then the mark cleared. */
async function finishPendingMoves(d: PlayerOneTrialMoveDeps, pending: readonly string[]): Promise<void> {
  if (pending.length === 0) {
    return;
  }
  const accounts = new Map<string, string>();
  for (const next of pending) {
    accounts.set(`${OLD_PREFIX}${next.slice(NEW_PREFIX.length)}`, next);
  }
  const service = await d.getVaultService();
  for (const next of pending) {
    const planId = playerOnePlanIdOfProfile(next);
    if (planId) {
      await movePlanItemToProvider(service, planId, PLAYER_ONE_TRIAL_PROVIDER_ID);
    }
  }
  await d.routing(trialMoveRoutingRewrite(accounts));
  d.rewritePools(Object.fromEntries(accounts));
  d.redirectProfiles(Object.fromEntries(accounts));
  d.ensureTrialRow();
  await d.updateStore((store) => {
    let changed = false;
    for (const next of pending) {
      const credential = store.profiles[next];
      if (credential?.metadata?.[PLAYER_ONE_TRIAL_MOVE_PENDING_KEY] !== undefined) {
        const { [PLAYER_ONE_TRIAL_MOVE_PENDING_KEY]: _done, ...metadata } = credential.metadata;
        store.profiles[next] = { ...credential, metadata } as typeof credential;
        changed = true;
      }
    }
    return changed;
  });
}

/**
 * Move every trial plan account that is still Player One Provider's, and finish any move a cut-short run left. Safe to
 * run again: with nothing to rename and nothing marked, it writes nothing.
 */
export async function runPlayerOneTrialMove(overrides?: Partial<PlayerOneTrialMoveDeps>): Promise<string[]> {
  const d = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
  const planTiers = d.planTiers();
  // Step 0: every account about to move gets Player One Trial's grant first (read from a copy: nothing written yet).
  const preview = structuredClone(d.readStore());
  const toMove = renameTrialPlanAccounts(preview, planTiers);
  if (Object.keys(toMove).length > 0) {
    const service = await d.getVaultService();
    for (const oldId of Object.keys(toMove)) {
      const planId = playerOnePlanIdOfProfile(oldId);
      if (planId) {
        await grantPlanItemTo(service, planId, PLAYER_ONE_TRIAL_PROVIDER_ID);
      }
    }
  }
  let pending: string[] = [];
  let renamed: Record<string, string> = {};
  const saved = await d.updateStore((store) => {
    renamed = renameTrialPlanAccounts(store, planTiers);
    pending = pendingTrialMoves(store);
    return Object.keys(renamed).length > 0;
  });
  if (!saved) {
    // Nothing was written (the store is unreadable or locked out): no grant is revoked, and the next run starts over.
    log.warn("evt=trial_move_deferred reason=store-unwritable");
    return [];
  }
  for (const [oldId, newId] of Object.entries(renamed)) {
    log.info(`evt=trial_move_account from=${oldId} to=${newId} step=rename`);
  }
  for (const newId of pending.filter((id) => !Object.values(renamed).includes(id))) {
    log.info(`evt=trial_move_account to=${newId} step=resume-after-rename`);
  }
  await finishPendingMoves(d, pending);
  if (pending.length > 0) {
    log.info(`evt=trial_move_done renamed=${Object.keys(renamed).length} finished=${pending.length}`);
  }
  return pending;
}

let started: Promise<void> | undefined;

/**
 * Start the move on the plan lane, once per process, at gateway boot before anything else can take the lane. Never
 * throws: a failure is logged and the next boot finishes it from the mark.
 */
export function startPlayerOneTrialMove(): Promise<void> {
  started ??= withPlayerOnePlanLock(async () => {
    try {
      await runPlayerOneTrialMove();
    } catch (err) {
      log.warn(`evt=trial_move_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return started;
}
