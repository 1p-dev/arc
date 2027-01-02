/**
 * Player One AI plans (A-1201-11): the check that turns the platform's AI plans into accounts.
 *
 * The platform is asked through the plan source the Player One Cloud package registers
 * (`plugin-sdk/player-one-plans.ts`). Arc asks it:
 * - once, when the install is claimed: its first platform sign-in (`runClaimPlayerOnePlanCheck`, called by
 *   `gateway/player-one-auth-http.ts` after the sign-in completes), in the background (Frank, 1 Dec 17:42);
 * - after that only when someone asks: the Add an account card and the providers tool, through
 *   `providers.plans.check` (`runPlayerOnePlanCheck`), and the card's "Use this plan" (`providers.plans.use`,
 *   `usePlayerOnePlan`). Nothing retries by itself.
 *
 * With no source registered (a self-hosted install) nothing is called, written or logged above debug.
 *
 * Each check:
 * - `ok`: one account per plan that carries a key, `player-one-provider:plan-<id>` (`canon/player-one-plans.ts`),
 *   its key an operator-managed Vault item granted only to `provider:player-one-provider`; a rotated key replaces
 *   the item's material in place; a plan no longer listed loses its account and item. A plan the operator removed
 *   is not added back (`removedPlanIds`): the card offers it again. While an own chat account is routable for chat
 *   (`hasRoutableOwnChatAccount`), no plan account is ADDED (plans already held are kept in step); the plans are still
 *   listed as available, and only the plan a check names in `usePlanId` ("Use this plan") is added. A plan whose
 *   account cannot be written keeps the account it had, and the nudge's revision stays open.
 * - `none`: every plan account goes, and the keys of plans the operator removed.
 * - `unreachable`: nothing changes (a trial survives a platform outage).
 * Checks run one at a time, on one lane with the clean-up after an operator's removal; a removal recorded while a
 * check runs wins over what the check wrote.
 * Every outcome, `unreachable` included, writes the marker `meta.planCheck = {at, outcome, ...}` on the
 * `player-one-provider` row in providers.db, so no later sign-in or restart runs the check again. A check the source
 * answered also hands it the events kept for it (`pendingEvents`, `player-one-plan-events.ts`).
 *
 * A check and the removal an own account brings (`player-one-plans-own-account.ts`) never run at once
 * (`withPlayerOnePlanLock`), so neither writes the plan accounts or the marker over the other.
 */
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import {
  isPlayerOnePlanAccount,
  isPlayerOneTrialProvider,
  isValidPlayerOnePlanId,
  parsePlayerOnePlanTier,
  PLAYER_ONE_AI_DISPLAY_NAME,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_PLAN_SOURCE_TYPE,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanAccountName,
  playerOnePlanIdOfProfile,
  playerOnePlanProfileId,
  playerOnePlanProfilePrefix,
  playerOnePlanProviderForTier,
  type PlayerOnePlanTier,
} from "../../canon/player-one-plans.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getPlayerOnePlanSource,
  type PlayerOnePlan,
  type PlayerOnePlanCheck,
  type PlayerOnePlanEvent,
  type PlayerOnePlanSource,
} from "../../plugin-sdk/player-one-plans.js";
import { removeAuthProfilesWithLock } from "../../vault/managed-infrastructure-credentials.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultGrant, VaultItemMetadata } from "../../vault/types.js";
import { loadAuthProfileStore, upsertAuthProfileWithLock } from "../auth-profiles.js";
import { reconcileAccountPoolMembership } from "../auth-profiles/pool-members.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { removeProviderFromModelsJson } from "../models-config.js";
import { inheritAccountPools, removeProfilesFromAccountPools } from "../routing/pools-store.js";
import { cleanRoutingAfterProviderRemoved } from "../routing/removed-account-entries.js";
import { removeProfilesFromHarnessPoolValues } from "../routing/store.js";
import { clearProviderDiscoveryBackoff, refreshProviderDiscovery } from "./discovery-cache.js";
import { emitCatalogChanged } from "./events.js";
import { getKnownProvider } from "./known-providers.js";
import {
  dropSentEvents,
  parsePendingPlanEvents,
  PLAYER_ONE_PLAN_NOTIFY_TIMEOUT_MS,
  sendPendingPlanEventsWithSent,
} from "./player-one-plan-events.js";
import {
  applyPlayerOnePlanModel,
  normalisePlayerOnePlanModel,
  playerOneAiDisplayName,
  type PlayerOnePlanModelFacts,
  type PlayerOnePlanModelInUse,
  setPlayerOnePlanModelListener,
} from "./player-one-plan-models.js";
import { hasRoutableOwnChatAccount, readSwitchedOffProviderIds } from "./player-one-plans-own-chat.js";
import { normalizePlayerOneApprovedRootUrl, PLAYER_ONE_PROVIDER_BASE_URL } from "./player-one-proxy-hosts.js";
import { deleteProvider, getProvider, type ProviderRecord, type ProviderWriteSource, upsertProvider } from "./store.js";

const log = createSubsystemLogger("agents/player-one-plans");

/** How long one check may take before it counts as unreachable. */
export const PLAYER_ONE_PLAN_CHECK_TIMEOUT_MS = 20_000;

/** The most plans one answer may carry; the rest are dropped (an install is given a handful at most). */
const MAX_PLANS = 20;
/** The longest plan name kept; a longer one is cut. */
const MAX_PLAN_NAME = 80;
/** The longest key stored; a longer one is not a plan key, and its plan gets no account. */
const MAX_KEY_LENGTH = 4096;

/** The Vault integration a plan key is granted to (`secrets/vault-resolution.ts`): its account's provider. */
export function playerOnePlanIntegration(provider: string): string {
  return `provider:${provider}`;
}

/** Both plan account ids a plan may have (trial or paid): a tier change moves it between them. */
function planProfileIdsOf(planId: string): string[] {
  return [playerOnePlanProfileId(planId, "free-trial"), playerOnePlanProfileId(planId, "paid")];
}

const managementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:player-one-plans",
  consumer: "player-one-plans",
  purpose: "keep Player One AI plan accounts in step with the platform",
  operator: true,
};

export type PlayerOnePlanOutcome = "ok" | "none" | "unreachable";
export type PlayerOnePlanTrigger = "nudge" | "claim" | "request" | "provider-refusal";

/**
 * What a check was asked with: why, and for a platform nudge its id and revision. `usePlanId` is the plan the operator
 * asked for ("Use this plan"): it is added even while an own chat account is routable, which keeps every other
 * listed plan out (see the module comment).
 */
export type PlayerOnePlanCheckInput = {
  trigger: PlayerOnePlanTrigger;
  revision?: number;
  nudgeId?: string;
  usePlanId?: string;
};

/** The marker on the `player-one-provider` row: present means a start never checks again. */
export type PlayerOnePlanCheckMarker = {
  at: number;
  outcome: PlayerOnePlanOutcome;
  trigger: PlayerOnePlanTrigger;
  /** Plans the last `ok` listed, without keys: what the card shows. */
  plans?: PlayerOnePlanSummary[];
  plansUrl?: string;
  /** Plans the operator removed: a check does not add them back. */
  removedPlanIds?: string[];
  /** The platform nudge this check answered (`POST /platform/ai-plans/check`). */
  revision?: number;
  nudgeId?: string;
  /** The highest nudge revision a check ended `ok` for: a nudge at or below it is a duplicate. */
  okRevision?: number;
  /** Events the plan source has not taken yet, oldest first: the next check the source answers sends them. */
  pendingEvents?: PlayerOnePlanEvent[];
  /**
   * The usage window cycles each plan's chat was already told it is running low in (A3,
   * `player-one-plan-usage-notice.ts`), newest last: one notice per cycle, across restarts.
   */
  usageNotices?: Record<string, string[]>;
  /** What the chat with the "Add AI account" button still has to hear (`player-one-plan-news.ts`). */
  ownAccountNews?: OwnAccountNews;
  /**
   * Each held plan's real model and tools, by plan id (A2, `player-one-plan-models.ts`). The gateway's alone: never in
   * a check's result, and left out wherever the row's `meta` reaches a client or the config (`withoutPlanModelsMeta`).
   */
  models?: Record<string, PlayerOnePlanModelFacts>;
  /** Empty CLIProxyAPI routers allowed for chat beside a trial, waiting for their first model list. */
  waitingRouters?: string[];
};

/** What connecting an own account did to the free trial. */
export type TrialOutcome = "trial-ended" | "trial-goes-on";

export type OwnAccountNews = { sessionKey: string; outcome?: TrialOutcome; told?: true };

/** How many told cycles a plan keeps: enough for every window a plan has, with room. */
const MAX_USAGE_NOTICE_CYCLES = 8;

export type PlayerOnePlanSummary = {
  id: string;
  name: string;
  tier?: PlayerOnePlanTier;
  displayName: string;
  status: "active" | "exhausted" | "suspended";
  buyUrl?: string;
  connectUrl?: string;
  /** The share of the tightest usage window at which the chat is told the plan is running low (A3; default 80). */
  warnAtPercent?: number;
};

export type PlayerOnePlanCheckResult =
  | { status: "no-source" }
  | {
      status: PlayerOnePlanOutcome;
      /** `available`: listed with a key but not added, because an own chat account is routable. */
      plans: Array<
        PlayerOnePlanSummary & { profileId: string; account: "connected" | "removed" | "no-key" | "available" }
      >;
      plansUrl?: string;
      added: string[];
      removed: string[];
      rotated: string[];
    };

export type PlayerOnePlanDeps = {
  getSource: () => PlayerOnePlanSource | undefined;
  getVaultService: () => Promise<VaultService>;
  loadAuthProfileStore: typeof loadAuthProfileStore;
  upsertAuthProfileWithLock: typeof upsertAuthProfileWithLock;
  removeAuthProfilesWithLock: (profileIds: readonly string[]) => Promise<boolean>;
  getProvider: typeof getProvider;
  upsertProvider: typeof upsertProvider;
  deleteProvider?: typeof deleteProvider;
  emitCatalogChanged: (reason: string) => void;
  /** Offers the plan's model as the provider's one row (`player-one-plan-models.ts`), after every marker write. */
  applyPlanModel: (inUse: PlayerOnePlanModelInUse | undefined) => boolean;
  now: () => number;
  timeoutMs: number;
  notifyTimeoutMs: number;
  /** The providers the operator switched off: their accounts are not the operator's AI for chat. */
  switchedOffProviders: () => ReadonlySet<string>;
  /**
   * Moves (or finishes moving) trial plan accounts still under Player One Provider to Player One Trial, with their
   * settings and references (`player-one-trial-move.ts`). Run by a check, on the plan lane, before it reads the
   * accounts, so the check never writes a trial account fresh beside, or in place of, an unmoved one.
   */
  moveLegacyTrialAccounts: () => Promise<unknown>;
  /** Cleans bare routing chain entries for a plan provider once `removePlanAccounts` leaves it with no accounts. */
  cleanRemovedPlanProviderRouting: (
    providerIds: readonly string[],
    hasRemainingProfiles: (normalizedProviderId: string) => boolean,
  ) => Promise<unknown>;
  /** Places newly written plan accounts into Default Pool immediately so discovery and routing see them without waiting on the watcher debounce. */
  reconcilePools?: () => void;
  /** Starts live per-key discovery when a paid `player-one-provider` plan account is added or rotated. */
  refreshPaidPlanDiscovery?: () => void;
  removeTrialFromModelsJson?: () => Promise<unknown>;
  hasDiscoveredModelList?: (providerId: string) => boolean;
};

const defaultDeps: PlayerOnePlanDeps = {
  getSource: getPlayerOnePlanSource,
  getVaultService,
  loadAuthProfileStore,
  upsertAuthProfileWithLock,
  removeAuthProfilesWithLock,
  getProvider,
  upsertProvider,
  deleteProvider,
  emitCatalogChanged,
  applyPlanModel: applyPlayerOnePlanModel,
  now: Date.now,
  timeoutMs: PLAYER_ONE_PLAN_CHECK_TIMEOUT_MS,
  notifyTimeoutMs: PLAYER_ONE_PLAN_NOTIFY_TIMEOUT_MS,
  switchedOffProviders: readSwitchedOffProviderIds,
  // Imported when needed: the move imports this module.
  moveLegacyTrialAccounts: async () => (await import("./player-one-trial-move.js")).runPlayerOneTrialMove(),
  cleanRemovedPlanProviderRouting: (providerIds, hasRemainingProfiles) =>
    cleanRoutingAfterProviderRemoved(providerIds, {
      // Preserve trial switches so "Use this plan" restores them (two-player-one-extensions 04-hosted-router.md).
      preserveModelSwitches: true,
      hasRemainingProfiles,
    }),
  reconcilePools: () => {
    try {
      reconcileAccountPoolMembership();
    } catch {
      // Best-effort pool membership sync; routing.db may be unavailable in unit tests.
    }
  },
  removeTrialFromModelsJson: () =>
    removeProviderFromModelsJson({ providerIds: [PLAYER_ONE_TRIAL_PROVIDER_ID], stateDir: resolvePlayerOneStateDir() }),
  refreshPaidPlanDiscovery: () => {
    clearProviderDiscoveryBackoff(PLAYER_ONE_PROVIDER_ID);
    void refreshProviderDiscovery().catch(() => {});
  },
};

/** The plan code's effects, with a test's overrides. */
export function playerOnePlanDeps(overrides: Partial<PlayerOnePlanDeps> | undefined): PlayerOnePlanDeps {
  return overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}

/**
 * Run `work` once every earlier holder is done on the single plan lane: checks, operator removal clean-ups, and an
 * own account's removal all read the plan accounts and the marker and write them back, so they take turns.
 */
export function withPlayerOnePlanLock<T>(work: () => Promise<T>): Promise<T> {
  return onLane(work);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** An https URL, else undefined: the card links it. */
function httpsUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) {
    return undefined;
  }
  try {
    return new URL(raw).protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** The marker stored on the row, or undefined when the row has none (a start has never checked). */
export function readPlayerOnePlanMarker(
  record: Pick<ProviderRecord, "meta"> | undefined,
): PlayerOnePlanCheckMarker | undefined {
  const raw = record?.meta?.planCheck;
  if (!isRecord(raw) || typeof raw.at !== "number") {
    return undefined;
  }
  const outcome =
    raw.outcome === "ok" || raw.outcome === "none" || raw.outcome === "unreachable" ? raw.outcome : "unreachable";
  const trigger =
    raw.trigger === "nudge" ||
    raw.trigger === "claim" ||
    raw.trigger === "request" ||
    raw.trigger === "provider-refusal"
      ? raw.trigger
      : "claim";
  const revision = isRevision(raw.revision) ? raw.revision : undefined;
  const okRevision = isRevision(raw.okRevision) ? raw.okRevision : undefined;
  const nudgeId = text(raw.nudgeId);
  const removedPlanIds = Array.isArray(raw.removedPlanIds) ? raw.removedPlanIds.filter(isValidPlayerOnePlanId) : [];
  const plans = Array.isArray(raw.plans) ? raw.plans.flatMap((plan) => (isRecord(plan) ? summaryOf(plan) : [])) : [];
  const plansUrl = httpsUrl(raw.plansUrl);
  const pendingEvents = parsePendingPlanEvents(raw.pendingEvents);
  const ownAccountNews = readOwnAccountNews(raw.ownAccountNews);
  const usageNotices = readUsageNotices(raw.usageNotices);
  const models = readStoredModels(raw.models);
  const waitingRouters = Array.isArray(raw.waitingRouters) ? raw.waitingRouters.flatMap((id) => text(id) ?? []) : [];
  return {
    at: raw.at,
    outcome,
    trigger,
    ...(plans.length > 0 ? { plans } : {}),
    ...(plansUrl ? { plansUrl } : {}),
    ...(removedPlanIds.length > 0 ? { removedPlanIds } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(nudgeId ? { nudgeId } : {}),
    ...(okRevision !== undefined ? { okRevision } : {}),
    ...(pendingEvents.length > 0 ? { pendingEvents } : {}),
    ...(ownAccountNews ? { ownAccountNews } : {}),
    ...(usageNotices ? { usageNotices } : {}),
    ...(models ? { models } : {}),
    ...(waitingRouters.length > 0 ? { waitingRouters } : {}),
  };
}

function readOwnAccountNews(raw: unknown): OwnAccountNews | undefined {
  const sessionKey = isRecord(raw) ? text(raw.sessionKey) : undefined;
  if (!isRecord(raw) || !sessionKey) {
    return undefined;
  }
  const outcome = raw.outcome === "trial-ended" || raw.outcome === "trial-goes-on" ? raw.outcome : undefined;
  return { sessionKey, ...(outcome ? { outcome } : {}), ...(raw.told === true ? { told: true as const } : {}) };
}

function readUsageNotices(raw: unknown): Record<string, string[]> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const out: Record<string, string[]> = {};
  for (const [planId, cycles] of Object.entries(raw)) {
    if (isValidPlayerOnePlanId(planId) && Array.isArray(cycles)) {
      const kept = cycles.filter((cycle): cycle is string => typeof cycle === "string" && cycle.length <= 200);
      if (kept.length > 0) {
        out[planId] = kept.slice(-MAX_USAGE_NOTICE_CYCLES);
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The stored models, each checked again as it is read (a hand-edited row cannot put an unchecked fact in). */
function readStoredModels(raw: unknown): Record<string, PlayerOnePlanModelFacts> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const models: Record<string, PlayerOnePlanModelFacts> = {};
  for (const [planId, stored] of Object.entries(raw).slice(0, MAX_PLANS)) {
    const model =
      isValidPlayerOnePlanId(planId) && isRecord(stored)
        ? normalisePlayerOnePlanModel(stored, stored.tools)
        : undefined;
    if (model) {
      models[planId] = model;
    }
  }
  return Object.keys(models).length > 0 ? models : undefined;
}

/**
 * The plan whose model the install offers: in the platform's order, the first plan holding a model that is active,
 * else the first holding one. Its row shows the plan's display name. Undefined when no held plan has a model, and the
 * provider then offers its catalogue rows as it always has.
 */
export function playerOnePlanModelInUseOf(
  marker: Pick<PlayerOnePlanCheckMarker, "plans" | "models" | "removedPlanIds"> | undefined,
): PlayerOnePlanModelInUse | undefined {
  const models = marker?.models;
  if (!models) {
    return undefined;
  }
  const removed = new Set(marker.removedPlanIds ?? []);
  // Only a trial plan's model is offered as "Player One AI"; a paid plan's account shows the router's real models.
  const holding = (marker.plans ?? []).filter(
    (plan) =>
      models[plan.id] &&
      !removed.has(plan.id) &&
      playerOnePlanProviderForTier(plan.tier) === PLAYER_ONE_TRIAL_PROVIDER_ID,
  );
  const plan = holding.find((candidate) => candidate.status === "active") ?? holding[0];
  const model = plan ? models[plan.id] : undefined;
  return plan && model ? { planId: plan.id, displayName: playerOneAiDisplayName(plan.displayName), model } : undefined;
}

/**
 * The highest nudge revision taken. A revision past it (a timestamp sent by mistake, or a forged one) would hold
 * `okRevision` so high that every later nudge read as a duplicate. Later the authoritative revision should come from
 * the source's own answer (`source.check()`), not the nudge body alone.
 */
export const MAX_PLAYER_ONE_PLAN_REVISION = 2 ** 40;

/** A nudge revision: a whole number from 0 to `MAX_PLAYER_ONE_PLAN_REVISION`. */
export function isRevision(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_PLAYER_ONE_PLAN_REVISION
  );
}

/** A plan's name as Arc keeps it: the platform's, cut to `MAX_PLAN_NAME`, else its id. */
function planName(plan: { id: string; name?: unknown }): string {
  return (text(plan.name) ?? plan.id).slice(0, MAX_PLAN_NAME);
}

/** A warning share the platform may set: a whole number from 1 to 99, else none (the default applies). */
function warnPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 99 ? value : undefined;
}

function summaryOf(plan: Record<string, unknown>): PlayerOnePlanSummary[] {
  if (!isValidPlayerOnePlanId(plan.id)) {
    return [];
  }
  const status = plan.status === "exhausted" || plan.status === "suspended" ? plan.status : "active";
  const tier = parsePlayerOnePlanTier(plan.tier);
  const buyUrl = httpsUrl(plan.buyUrl);
  const connectUrl = httpsUrl(plan.connectUrl);
  const warnAtPercent = warnPercent(plan.warnAtPercent);
  return [
    {
      id: plan.id,
      name: planName({ id: plan.id, name: plan.name }),
      ...(tier ? { tier } : {}),
      displayName: (text(plan.displayName) ?? PLAYER_ONE_AI_DISPLAY_NAME).slice(0, MAX_PLAN_NAME),
      status,
      ...(buyUrl ? { buyUrl } : {}),
      ...(connectUrl ? { connectUrl } : {}),
      ...(warnAtPercent !== undefined ? { warnAtPercent } : {}),
    },
  ];
}

/** The source's answer, checked: anything malformed counts as unreachable; plans with a bad id are dropped. */
function normaliseCheck(raw: unknown): PlayerOnePlanCheck {
  if (!isRecord(raw)) {
    return { status: "unreachable" };
  }
  if (raw.status === "none") {
    const plansUrl = httpsUrl(raw.plansUrl);
    return { status: "none", ...(plansUrl ? { plansUrl } : {}) };
  }
  if (raw.status !== "ok" || !Array.isArray(raw.plans)) {
    return { status: "unreachable" };
  }
  const seen = new Set<string>();
  const plans = raw.plans.slice(0, MAX_PLANS).filter((plan): plan is PlayerOnePlan => {
    if (!isRecord(plan) || !isValidPlayerOnePlanId(plan.id) || seen.has(plan.id)) {
      return false;
    }
    seen.add(plan.id);
    return true;
  });
  // An "ok" listing no plan is the platform saying there is none.
  return plans.length > 0 ? { status: "ok", plans } : { status: "none" };
}

async function askSource(source: PlayerOnePlanSource, timeoutMs: number): Promise<PlayerOnePlanCheck> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      source.check(),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (answer === "timeout") {
      log.info(`evt=plan_check_timeout source=${source.id} timeoutMs=${timeoutMs}`);
      return { status: "unreachable" };
    }
    return normaliseCheck(answer);
  } catch (err) {
    log.info(`evt=plan_check_failed source=${source.id} error=${err instanceof Error ? err.name : "unknown"}`);
    return { status: "unreachable" };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function planSourceId(planId: string): string {
  return `${PLAYER_ONE_PLAN_SOURCE_TYPE}:${planId}`;
}

function planItemMetadata(
  plan: PlayerOnePlan,
  previous: VaultItemMetadata | undefined,
  now: number,
): VaultItemMetadata {
  const provider = playerOnePlanProviderForTier(plan.tier);
  return {
    kind: "api-key",
    exposure: "secure-only",
    title: `Player One AI plan key (${planName(plan)})`,
    description:
      "The key of a Player One plan this install was given. Player One keeps it in step with the platform; it is used only by the plan's own account.",
    tags: ["managed", "player-one-ai", "provider", provider],
    aliases: [playerOnePlanProfileId(plan.id, plan.tier)],
    provenance: {
      sourceType: PLAYER_ONE_PLAN_SOURCE_TYPE,
      sourceId: planSourceId(plan.id),
      sourceName: planName(plan),
      provider,
      consumers: [playerOnePlanIntegration(provider)],
      importedAt: previous?.provenance?.importedAt ?? now,
    },
  };
}

function isExactPlanGrant(grant: VaultGrant, integration: string): boolean {
  return (
    grant.principalType === "integration" &&
    grant.principalId === integration &&
    grant.effect === "allow" &&
    grant.expiresAt === undefined &&
    grant.actions.length === 1 &&
    grant.actions[0] === "use"
  );
}

/**
 * Only the plan account's own provider may use the key: one `use` grant to it, every other grant revoked. The grant
 * is made before any revoke, so a run cut short leaves the key usable by the account, never by nobody.
 */
export async function restrictToPlanProvider(service: VaultService, itemId: string, provider: string): Promise<void> {
  const integration = playerOnePlanIntegration(provider);
  let grants = await service.listItemGrants(managementContext, itemId);
  let retained = grants.find((grant) => isExactPlanGrant(grant, integration));
  if (!retained) {
    retained = await service.grantItem(managementContext, {
      itemId,
      principalType: "integration",
      principalId: integration,
      actions: ["use"],
    });
    grants = [...grants, retained];
  }
  for (const grant of grants) {
    if (grant.id !== retained.id) {
      await service.revokeGrant(managementContext, grant.id);
    }
  }
}

function planCredential(plan: PlayerOnePlan, itemId: string): AuthProfileCredential {
  return {
    type: "api_key",
    provider: playerOnePlanProviderForTier(plan.tier),
    keyRef: { source: "vault", provider: "player-one", id: itemId },
    metadata: {
      vaultCutover: "player-one-vault-v1",
      vaultCutoverMode: "secure",
      vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER,
      playerOnePlanId: plan.id,
      displayName: playerOnePlanAccountName(planName(plan)),
    },
  };
}

/** Resolve a plan's `baseUrl` against the single approved proxy allowlist; omitted/blank defaults to the primary host. */
function resolveApprovedPlanBaseUrl(rawBaseUrl: string | undefined): string | undefined {
  const raw = text(rawBaseUrl);
  if (!raw) {
    return PLAYER_ONE_PROVIDER_BASE_URL;
  }
  return normalizePlayerOneApprovedRootUrl(raw);
}

/** Write (or keep) one plan's Vault item and account. Returns whether the key was new or rotated. */
async function syncPlanAccount(
  service: VaultService,
  plan: PlayerOnePlan & { key: string; baseUrl: string },
  d: PlayerOnePlanDeps,
  existing: AuthProfileCredential | undefined,
): Promise<{ created: boolean; rotated: boolean }> {
  const target = await service.findImportedItem(managementContext, planSourceId(plan.id));
  const material = Buffer.from(plan.key, "utf8"); // secret-scan-ok: the platform's plan key, straight into the Vault
  let itemId: string;
  let created = false;
  let rotated = false;
  try {
    const metadata = planItemMetadata(plan, target?.metadata, d.now());
    if (!target) {
      const item = await service.createItem(managementContext, {
        metadata,
        material,
        accessMode: "operator-managed",
        initialAccess: "none",
      });
      itemId = item.id;
      created = true;
    } else {
      const same = (await service.findItemsWithMaterial(managementContext, material)).some((c) => c.id === target.id);
      if (!same) {
        itemId = (await service.replaceItem(managementContext, target.id, { metadata, material })).id;
        rotated = true;
      } else {
        itemId = target.id;
        if (JSON.stringify(metadata) !== JSON.stringify(target.metadata)) {
          await service.updateItemMetadata(managementContext, target.id, metadata);
        }
      }
      if (target.status === "disabled") {
        await service.setItemEnabled(managementContext, target.id, true);
      }
      if (target.accessMode !== "operator-managed") {
        await service.setItemAccessMode(managementContext, target.id, "operator-managed");
      }
    }
  } finally {
    material.fill(0);
  }
  const provider = playerOnePlanProviderForTier(plan.tier);
  ensurePlanProviderRow(provider, d, plan.baseUrl);
  await restrictToPlanProvider(service, itemId, provider);
  const profileId = playerOnePlanProfileId(plan.id, plan.tier);
  const credential = planCredential(plan, itemId); // secret-scan-ok: a Vault reference, not a key
  if (rotated || JSON.stringify(credential) !== JSON.stringify(existing)) {
    const written = await d.upsertAuthProfileWithLock({ profileId, credential, preserveOperatorDisable: true });
    if (!written) {
      throw new Error(`Unable to write the Player One AI plan account for plan ${plan.id}`);
    }
  }
  // A tier change moves the plan to the other provider: inherit its pools (undoing any racing reconcile placement in
  // Default Pool, T-1208 P3-2) before dropping the old profile id (the key stays, granted to the new one only).
  const other = planProfileIdsOf(plan.id).filter((id) => id !== profileId);
  if (other.length > 0) {
    try {
      for (const oldId of other) {
        inheritAccountPools(oldId, profileId);
      }
    } catch {
      // Best-effort pool carry-over; routing.db may be unavailable in unit tests.
    }
  }
  if (other.length > 0 && !(await d.removeAuthProfilesWithLock(other))) {
    const store = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (other.some((id) => store.profiles[id])) {
      throw new Error(`Unable to move the Player One plan account for plan ${plan.id} to its tier's provider`);
    }
  }
  await leaveAccountLists(other);
  dropEmptyTrialRow(d);
  return { created, rotated };
}

/** Take accounts that are gone from the auth store out of the account pools and out of every harness's own list. */
async function leaveAccountLists(profileIds: readonly string[]): Promise<void> {
  // The accounts are gone either way, and every read skips an id the auth store no longer holds.
  try {
    removeProfilesFromAccountPools(profileIds);
  } catch (err) {
    log.warn(`evt=plan_pool_cleanup_failed error=${err instanceof Error ? err.message : "unknown"}`);
  }
  try {
    await removeProfilesFromHarnessPoolValues(profileIds);
  } catch (err) {
    log.warn(`evt=plan_harness_list_cleanup_failed error=${err instanceof Error ? err.message : "unknown"}`);
  }
}

/**
 * Remove plan accounts, their places in the account pools and the harnesses' lists, their Vault items, and a trial row
 * left with no account.
 */
export async function removePlanAccounts(
  service: VaultService,
  planIds: string[],
  d: PlayerOnePlanDeps,
): Promise<void> {
  if (planIds.length === 0) {
    return;
  }
  const profileIds = planIds.flatMap(planProfileIdsOf);
  if (!(await d.removeAuthProfilesWithLock(profileIds))) {
    const store = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (profileIds.some((id) => store.profiles[id])) {
      throw new Error(`Unable to remove Player One AI plan accounts (${profileIds.join(", ")})`);
    }
  }
  await leaveAccountLists(profileIds);
  if (dropEmptyTrialRow(d)) {
    await d.removeTrialFromModelsJson?.().catch((err) => {
      log.warn(`evt=plan_trial_models_json_cleanup_failed error=${err instanceof Error ? err.message : "unknown"}`);
    });
  }
  for (const planId of planIds) {
    await removePlanItem(service, planId);
  }
}

/**
 * Hand a plan's Vault item to `provider` (the trial move, `player-one-trial-move.ts`): a `use` grant to it first, then
 * every other grant revoked, so a run cut short leaves the key usable by one of the two providers, never neither; then
 * its metadata names the new provider and account. Returns false when the plan has no item.
 */
/**
 * Let `provider` use a plan's Vault item as well, revoking nothing (the trial move's first step, before any account
 * is renamed, so the key resolves for the account under either id throughout). Returns false when the plan has no item.
 */
export async function grantPlanItemTo(service: VaultService, planId: string, provider: string): Promise<boolean> {
  const item = await service.findImportedItem(managementContext, planSourceId(planId));
  if (!item) {
    return false;
  }
  const integration = playerOnePlanIntegration(provider);
  const grants = await service.listItemGrants(managementContext, item.id);
  if (!grants.some((grant) => isExactPlanGrant(grant, integration))) {
    await service.grantItem(managementContext, {
      itemId: item.id,
      principalType: "integration",
      principalId: integration,
      actions: ["use"],
    });
  }
  return true;
}

export async function movePlanItemToProvider(
  service: VaultService,
  planId: string,
  provider: string,
): Promise<boolean> {
  const item = await service.findImportedItem(managementContext, planSourceId(planId));
  if (!item) {
    return false;
  }
  await restrictToPlanProvider(service, item.id, provider);
  const previous = item.metadata;
  const profileId = `${playerOnePlanProfilePrefix(provider)}${planId}`;
  const metadata: VaultItemMetadata = {
    ...previous,
    tags: ["managed", "player-one-ai", "provider", provider],
    aliases: [profileId],
    ...(previous?.provenance
      ? { provenance: { ...previous.provenance, provider, consumers: [playerOnePlanIntegration(provider)] } }
      : {}),
  };
  if (JSON.stringify(metadata) !== JSON.stringify(previous)) {
    await service.updateItemMetadata(managementContext, item.id, metadata);
  }
  return true;
}

async function removePlanItem(service: VaultService, planId: string): Promise<void> {
  const item = await service.findImportedItem(managementContext, planSourceId(planId));
  if (item) {
    await service.deleteItem(managementContext, item.id, { force: true });
  }
}

/** Writers whose row is the platform's, not the operator's: a marker write may take such a row as its own. */
const PLATFORM_ROW_WRITERS = new Set<string | undefined>([undefined, "seed", "migration", "plan-check"]);

/**
 * Write the marker on the `player-one-provider` row, creating the row when there is none. The row is written as the
 * plan check's own (`plan-check`, which the fresh check does not count as an operator connection) unless an operator
 * or an import wrote it, which keeps their attribution.
 */
export function writePlayerOnePlanMarker(marker: PlayerOnePlanCheckMarker, d: PlayerOnePlanDeps): void {
  upsertMarker(marker, d);
  // Every write of the marker is a possible change of the plan's model: the row follows it from the next read.
  d.applyPlanModel(playerOnePlanModelInUseOf(marker));
}

/**
 * The connection row a plan provider needs for its accounts to serve, written as the plan check's own when there is
 * none, and kept in step with the plan's approved proxy `baseUrl` while the row is platform-written (never clobbering
 * an operator-written connection row).
 */
function ensurePlanProviderRow(provider: string, d: PlayerOnePlanDeps, baseUrl?: string): void {
  const existing = d.getProvider(provider);
  const known = getKnownProvider(provider);
  const targetBaseUrl = baseUrl ?? known?.baseUrl;
  if (existing) {
    if (PLATFORM_ROW_WRITERS.has(existing.updatedBy) && targetBaseUrl && existing.baseUrl !== targetBaseUrl) {
      const { position: _position, updatedAt: _updatedAt, updatedBy: _updatedBy, ...rest } = existing;
      d.upsertProvider({ ...rest, baseUrl: targetBaseUrl }, "plan-check");
    }
    return;
  }
  d.upsertProvider(
    {
      id: provider,
      type: known?.type ?? provider,
      ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : {}),
      ...(known?.api ? { api: known.api } : {}),
      enabled: true,
      discovery: false,
    },
    "plan-check",
  );
}

/**
 * Drop Player One Trial's connection row once no account uses it, so the provider is no longer listed as connected.
 * `ensurePlanProviderRow` writes it again when a trial comes back. A row the operator wrote (one they switched off, for
 * example) stays, and so does Player One Provider's, which holds the plan marker.
 */
function dropEmptyTrialRow(d: PlayerOnePlanDeps): boolean {
  try {
    const { profiles } = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (Object.values(profiles).some((credential) => isPlayerOneTrialProvider(credential.provider))) {
      return false;
    }
    const row = d.getProvider(PLAYER_ONE_TRIAL_PROVIDER_ID);
    if (row && PLATFORM_ROW_WRITERS.has(row.updatedBy)) {
      d.deleteProvider?.(PLAYER_ONE_TRIAL_PROVIDER_ID);
    }
    return true;
  } catch (err) {
    log.warn(`evt=plan_trial_row_cleanup_failed error=${err instanceof Error ? err.message : "unknown"}`);
    return false;
  }
}

function upsertMarker(marker: PlayerOnePlanCheckMarker, d: PlayerOnePlanDeps): void {
  const existing = d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
  const meta = { ...existing?.meta, planCheck: marker };
  if (existing) {
    const { position: _position, updatedAt: _updatedAt, updatedBy, ...rest } = existing;
    const writer: ProviderWriteSource = PLATFORM_ROW_WRITERS.has(updatedBy)
      ? "plan-check"
      : (updatedBy as ProviderWriteSource);
    d.upsertProvider({ ...rest, meta }, writer);
    return;
  }
  const known = getKnownProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
  d.upsertProvider(
    {
      id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      type: known?.type ?? PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      ...(known?.baseUrl ? { baseUrl: known.baseUrl } : {}),
      ...(known?.api ? { api: known.api } : {}),
      enabled: true,
      discovery: false,
      meta,
    },
    "plan-check",
  );
}

/**
 * Every check, and every clean-up after an operator's removal, runs on this one lane, one after the other: two of them
 * never write the same Vault items, accounts or marker at once, whatever order callers arrive in.
 */
let lane: Promise<unknown> = Promise.resolve();

function onLane<T>(job: () => Promise<T>): Promise<T> {
  const next = lane.then(job);
  lane = next.catch(() => undefined);
  return next;
}

type Run = { input: PlayerOnePlanCheckInput; promise: Promise<PlayerOnePlanCheckResult> };
type Queued = {
  input: PlayerOnePlanCheckInput;
  overrides?: Partial<PlayerOnePlanDeps>;
  promise: Promise<PlayerOnePlanCheckResult>;
  begin: (run: Promise<PlayerOnePlanCheckResult>) => void;
};
let current: Run | undefined;
let queued: Queued | undefined;
const queuedUses: Queued[] = [];

/**
 * Wait up to `timeoutMs` for an already in-flight Player One plan check (for
 * example the first sign-in claim check) to settle. Returns `true` when no
 * check is running or it settled within the budget, and `false` when it is
 * still running after `timeoutMs`. Never starts a check and never throws.
 */
export async function waitForPlayerOnePlanCheckInFlight(timeoutMs: number): Promise<boolean> {
  const active = current?.promise;
  if (!active) {
    return true;
  }
  const boundedMs = Math.max(0, timeoutMs);
  if (boundedMs === 0) {
    return false;
  }
  try {
    return await withTimeout(
      () =>
        active.then(
          () => true,
          () => true,
        ),
      { timeoutMs: boundedMs, label: "player-one plan check wait" },
    );
  } catch (err) {
    if (TimeoutError.is(err)) {
      return false;
    }
    return true;
  }
}

function startRun(input: PlayerOnePlanCheckInput, overrides?: Partial<PlayerOnePlanDeps>): Run {
  const run: Run = { input, promise: Promise.resolve() as unknown as Promise<PlayerOnePlanCheckResult> };
  current = run;
  run.promise = onLane(() => checkOnce(input, overrides)).finally(() => {
    if (current !== run) {
      return;
    }
    // Hand over to the waiting caller here, in the same step as the run ends: `current` is never empty while one
    // waits, so a caller arriving now joins it rather than starting a check of its own beside it. Queued "Use this
    // plan" runs go ahead of folded nudges so they never starve under repeated nudges.
    const nextUse = queuedUses.shift();
    const next = nextUse ?? queued;
    if (!nextUse) {
      queued = undefined;
    }
    current = undefined;
    if (next) {
      next.begin(startRun(next.input, next.overrides).promise);
    }
  });
  return run;
}

/**
 * Ask the plan source once and bring the plan accounts in line with its answer (see the module comment). Never
 * throws for the source's sake: a source that fails or times out is `unreachable`. With no source, does nothing.
 *
 * One check at a time. A caller that arrives while one runs shares its answer, rather than writing the same accounts
 * twice; a "Use this plan" request queues on the same lane ahead of nudges so it runs cleanly after the current check
 * without starving; a platform nudge with a newer revision than the running check's waits for it and then runs once
 * more, and every newer nudge that arrives meanwhile folds into that one rerun, at the highest revision.
 */
export async function runPlayerOnePlanCheck(
  input: PlayerOnePlanCheckInput,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult> {
  const running = current;
  if (!running) {
    return await startRun(input, overrides).promise;
  }
  if (input.usePlanId !== undefined) {
    // "Use this plan" needs a check that saw its plan named: queue it ahead of nudges without starving.
    const existing = queuedUses.find((slot) => slot.input.usePlanId === input.usePlanId);
    if (existing) {
      return await existing.promise;
    }
    let begin: (run: Promise<PlayerOnePlanCheckResult>) => void = () => {};
    const promise = new Promise<PlayerOnePlanCheckResult>((resolve) => {
      begin = resolve;
    });
    queuedUses.push({ input, overrides, promise, begin });
    return await promise;
  }
  const revision = input.revision;
  if (revision === undefined || revision <= (running.input.revision ?? -1)) {
    return await running.promise;
  }
  let slot = queued;
  if (!slot) {
    let begin: (run: Promise<PlayerOnePlanCheckResult>) => void = () => {};
    const promise = new Promise<PlayerOnePlanCheckResult>((resolve) => {
      begin = resolve;
    });
    slot = { input, overrides, promise, begin };
    queued = slot;
  } else if (revision > (slot.input.revision ?? -1)) {
    slot.input = input;
    slot.overrides = overrides;
  }
  return await slot.promise;
}

/** Plans the operator removed since `before` was read: their removal wins over anything a check wrote meanwhile. */
function removedSince(before: ReadonlySet<string>, d: PlayerOnePlanDeps): string[] {
  const now = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))?.removedPlanIds ?? [];
  return now.filter((planId) => !before.has(planId));
}

async function checkOnce(
  input: PlayerOnePlanCheckInput,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult> {
  const d = playerOnePlanDeps(overrides);
  const source = d.getSource();
  if (!source) {
    log.debug(`evt=plan_check_skipped reason=no-source trigger=${input.trigger}`);
    return { status: "no-source" };
  }
  const answer = await askSource(source, d.timeoutMs);
  if (answer.status === "ok" && input.usePlanId) {
    clearRemovedPlayerOnePlan(input.usePlanId, overrides);
  }
  // A trial plan account still under Player One Provider (an install the boot's move has not reached yet), or one a
  // cut-short move left marked, is moved or finished first, whole, so this check finds it where it now belongs and
  // never rewrites a marked credential over the mark (review of T-1207 steps 1-3, P2). Idle, the move writes nothing.
  await d.moveLegacyTrialAccounts();
  const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
  const removedAtStart = new Set(previous?.removedPlanIds ?? []);
  const removedPlanIds = new Set(removedAtStart);
  const store = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const heldPlanIds = Object.keys(store.profiles).flatMap((profileId) => {
    const planId = playerOnePlanIdOfProfile(profileId);
    return planId ? [planId] : [];
  });
  let service: VaultService | undefined;
  const vault = async () => (service ??= await d.getVaultService());

  let added: string[] = [];
  const rotated: string[] = [];
  let removed: string[] = [];
  let summaries: PlayerOnePlanSummary[] = [];
  let plansUrl: string | undefined;
  let keyed = new Set<string>();
  const available = new Set<string>();
  const models: Record<string, PlayerOnePlanModelFacts> = {};
  // Plans whose account could not be written: an account they already had stays, and the revision stays open.
  const failed = new Set<string>();

  if (answer.status === "ok") {
    // The operator's own AI for chat keeps new plan accounts out; "Use this plan" names the one it lets in.
    const ownChat = hasRoutableOwnChatAccount(store, {
      switchedOffProviders: d.switchedOffProviders(),
      getProvider: d.getProvider,
      now: d.now(),
    });
    summaries = answer.plans.flatMap((plan) => summaryOf(plan as unknown as Record<string, unknown>));
    const listed = new Set(answer.plans.map((plan) => plan.id));
    for (const plan of answer.plans) {
      const key = text(plan.key);
      if (!key || key.length > MAX_KEY_LENGTH || removedPlanIds.has(plan.id)) {
        continue;
      }
      const approvedBaseUrl = resolveApprovedPlanBaseUrl(plan.baseUrl);
      if (!approvedBaseUrl) {
        log.warn(`evt=plan_base_url_refused plan=${plan.id}`);
        failed.add(plan.id);
        continue;
      }
      // Only the trial gives way to the operator's own AI (D-1201, 17:13); a paid plan is the operator's to use.
      if (
        ownChat &&
        playerOnePlanProviderForTier(plan.tier) === PLAYER_ONE_TRIAL_PROVIDER_ID &&
        !heldPlanIds.includes(plan.id) &&
        plan.id !== input.usePlanId
      ) {
        available.add(plan.id);
        continue;
      }
      let outcome: { created: boolean; rotated: boolean };
      try {
        outcome = await syncPlanAccount(
          await vault(),
          { ...plan, key, baseUrl: approvedBaseUrl },
          d,
          store.profiles[playerOnePlanProfileId(plan.id, plan.tier)],
        );
      } catch (err) {
        // One plan that cannot be written leaves the others, and the marker, as they would be.
        log.warn(
          `evt=plan_account_write_failed plan=${plan.id} error=${err instanceof Error ? err.message : "unknown"}`,
        );
        failed.add(plan.id);
        continue;
      }
      keyed.add(plan.id);
      if (outcome.created || !heldPlanIds.includes(plan.id)) {
        added.push(plan.id);
      }
      if (outcome.rotated) {
        rotated.push(plan.id);
      }
    }
    // A plan no longer listed, or listed without a key, has no account; nor does one the operator removed (its
    // key is dropped from the Vault too: "Use this plan" writes it again). A listed plan whose write failed keeps the
    // account it had: a passing fault is not the platform taking the plan away.
    removed = heldPlanIds.filter((planId) => !listed.has(planId) || (!keyed.has(planId) && !failed.has(planId)));
    if (removed.length > 0) {
      await removePlanAccounts(await vault(), removed, d);
    }
    for (const planId of removedPlanIds) {
      if (!removed.includes(planId)) {
        await removePlanItem(await vault(), planId);
      }
    }
    for (const planId of failed) {
      if (heldPlanIds.includes(planId) && !removed.includes(planId)) {
        keyed.add(planId);
      }
    }
    // Each held plan's model, checked: kept on the marker for the plan row, never in this check's result.
    // A held plan whose update failed (for example, an unapproved baseUrl) keeps its previous model untouched.
    for (const plan of answer.plans) {
      if (!keyed.has(plan.id)) {
        continue;
      }
      if (failed.has(plan.id)) {
        const prevModel = previous?.models?.[plan.id];
        if (prevModel) {
          models[plan.id] = prevModel;
        }
        continue;
      }
      const model = normalisePlayerOnePlanModel(plan.model, plan.tools);
      if (model) {
        models[plan.id] = model;
      } else if (plan.model !== undefined) {
        log.warn(`evt=plan_model_refused plan=${plan.id} reason=invalid`);
      }
    }
    // A removal the operator made is kept only while the plan is still listed.
    for (const planId of removedPlanIds) {
      if (!listed.has(planId)) {
        removedPlanIds.delete(planId);
      }
    }
  } else if (answer.status === "none") {
    plansUrl = answer.plansUrl;
    if (heldPlanIds.length > 0) {
      await removePlanAccounts(await vault(), heldPlanIds, d);
    }
    // The keys of plans the operator removed go too: with no plan left, nothing would ever delete them.
    for (const planId of removedPlanIds) {
      if (!heldPlanIds.includes(planId)) {
        await removePlanItem(await vault(), planId);
      }
    }
    removed = heldPlanIds;
    removedPlanIds.clear();
  } else {
    // Unreachable: keep what there is, and what the card last showed.
    summaries = previous?.plans ?? [];
    keyed = new Set(heldPlanIds);
    for (const [planId, model] of Object.entries(previous?.models ?? {})) {
      if (keyed.has(planId)) {
        models[planId] = model;
      }
    }
  }

  // The platform answered, so it may take what was kept for it; an unreachable one keeps it for the next check.
  // Any event already in flight from an own-account removal is skipped, and we re-read live pendingEvents right before
  // writing the marker so a check never puts back an event that an overlapping removal already delivered and trimmed.
  const { sent: sentPendingEvents } =
    answer.status === "unreachable"
      ? { sent: [] as PlayerOnePlanEvent[] }
      : await sendPendingPlanEventsWithSent(source, previous?.pendingEvents ?? [], d.notifyTimeoutMs);

  // The operator may have removed a plan while this check ran (its account and key may have been written again after
  // the removal took them): the removal wins. Its account and key go, and it stays removed.
  const removedMeanwhile = removedSince(removedAtStart, d);
  if (removedMeanwhile.length > 0) {
    const nowHeld = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles;
    const back = removedMeanwhile.filter(
      (planId) => keyed.has(planId) || planProfileIdsOf(planId).some((id) => nowHeld[id] !== undefined),
    );
    if (back.length > 0) {
      await removePlanAccounts(await vault(), back, d);
    }
    for (const planId of removedMeanwhile) {
      keyed.delete(planId);
      delete models[planId];
      if (back.includes(planId) && !removed.includes(planId)) {
        removed.push(planId);
      }
    }
    added = added.filter((planId) => !removedMeanwhile.includes(planId));
  }

  // A check that heard back (`ok` or `none`) and wrote every plan has handled the nudge's revision; `unreachable` or a
  // plan it could not write leaves the revision open, so the platform's retry runs again.
  const handled = (answer.status === "ok" || answer.status === "none") && failed.size === 0;
  const okRevision =
    handled && input.revision !== undefined
      ? Math.max(input.revision, previous?.okRevision ?? -1)
      : previous?.okRevision;
  // Read again right before the write, in the same step: a removal or usage notice recorded during the awaits above
  // is kept, and any pendingEvents trimmed by an overlapping own-account notify stay trimmed.
  const latestMarker = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
  for (const planId of removedSince(removedAtStart, d)) {
    removedPlanIds.add(planId);
    // Its model goes with it, so the marker never offers a removed plan's model (trust review of #782, P2-3).
    delete models[planId];
  }
  const livePending = latestMarker?.pendingEvents ?? [];
  const pendingEvents = dropSentEvents(livePending, sentPendingEvents);
  const ownAccountNews = (latestMarker ?? previous)?.ownAccountNews;
  // The told usage cycles go on for every plan that still has its account.
  const usageNotices = Object.fromEntries(
    Object.entries(latestMarker?.usageNotices ?? previous?.usageNotices ?? {}).filter(([planId]) => keyed.has(planId)),
  );
  const waitingRouters =
    answer.status === "none" || (answer.status === "ok" && input.usePlanId)
      ? []
      : ((latestMarker ?? previous)?.waitingRouters ?? []);
  if (added.length > 0) {
    try {
      d.reconcilePools?.();
    } catch {
      // Best-effort pool membership sync; routing.db may be unavailable in unit tests.
    }
  }
  writePlayerOnePlanMarker(
    {
      at: d.now(),
      outcome: answer.status,
      trigger: input.trigger,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(input.nudgeId ? { nudgeId: input.nudgeId } : {}),
      ...(okRevision !== undefined ? { okRevision } : {}),
      ...(summaries.length > 0 ? { plans: summaries } : {}),
      ...(plansUrl ? { plansUrl } : {}),
      ...(removedPlanIds.size > 0 ? { removedPlanIds: [...removedPlanIds].toSorted() } : {}),
      ...(pendingEvents.length > 0 ? { pendingEvents } : {}),
      ...(ownAccountNews ? { ownAccountNews } : {}),
      ...(Object.keys(usageNotices).length > 0 ? { usageNotices } : {}),
      ...(Object.keys(models).length > 0 ? { models } : {}),
      ...(waitingRouters.length > 0 ? { waitingRouters } : {}),
    },
    d,
  );
  if (added.length > 0 || removed.length > 0 || rotated.length > 0) {
    const changedPlanIds = new Set([...added, ...rotated]);
    const paidPlanChanged = summaries.some(
      (plan) => changedPlanIds.has(plan.id) && playerOnePlanProviderForTier(plan.tier) === PLAYER_ONE_PROVIDER_ID,
    );
    if (paidPlanChanged) {
      try {
        d.refreshPaidPlanDiscovery?.();
      } catch {
        // Best-effort per-key discovery kick for paid Player One Provider plans.
      }
    }
    d.emitCatalogChanged("player-one-plans");
  }
  log.info(
    `evt=plan_check source=${source.id} trigger=${input.trigger} outcome=${answer.status} plans=${summaries.length} added=${added.length} removed=${removed.length} rotated=${rotated.length} failed=${failed.size}`,
  );
  return {
    status: answer.status,
    plans: summaries.map((plan) => ({
      ...plan,
      profileId: playerOnePlanProfileId(plan.id, plan.tier),
      account: removedPlanIds.has(plan.id)
        ? "removed"
        : keyed.has(plan.id)
          ? "connected"
          : available.has(plan.id)
            ? "available"
            : "no-key",
    })),
    ...(plansUrl ? { plansUrl } : {}),
    added,
    removed,
    rotated,
  };
}

/**
 * The claim's check: runs only when a plan source is registered and the row carries no marker yet. Called after every
 * platform sign-in; once any check has run (whatever its outcome) it does nothing, and so does a self-hosted install,
 * quietly.
 */
export async function runClaimPlayerOnePlanCheck(
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult | { status: "already-checked" }> {
  const d = playerOnePlanDeps(overrides);
  if (!d.getSource()) {
    log.debug("evt=plan_check_skipped reason=no-source trigger=claim");
    return { status: "no-source" };
  }
  if (readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))) {
    return { status: "already-checked" };
  }
  return await runPlayerOnePlanCheck({ trigger: "claim" }, overrides);
}

/**
 * After a removal, on the check lane: a plan account the operator removed that is back in the store (a check wrote it
 * after the removal took it, and before the removal was recorded) goes again, with its key.
 */
async function enforceRemovedPlans(overrides?: Partial<PlayerOnePlanDeps>): Promise<void> {
  const d = playerOnePlanDeps(overrides);
  const removedPlanIds =
    readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))?.removedPlanIds ?? [];
  if (removedPlanIds.length === 0) {
    return;
  }
  const profiles = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles;
  const back = removedPlanIds.filter((planId) => planProfileIdsOf(planId).some((id) => profiles[id] !== undefined));
  if (back.length === 0) {
    return;
  }
  await removePlanAccounts(await d.getVaultService(), back, d);
  d.emitCatalogChanged("player-one-plans");
  log.info(`evt=plan_removal_enforced plans=${back.length}`);
}

/**
 * Write the marker `previous` back with the plans of `removedProfileIds` added to its removals, so no later check adds
 * them back by itself. With no marker and nothing removed, writes nothing. `providers.delete` calls it with the marker
 * it read before deleting the row, so the marker-only row it leaves keeps the handled revision and the removals.
 *
 * The write is synchronous, so the removal holds at once. The clean-up of an account a running check wrote back runs
 * on the check lane, after that check: the removal paths stay synchronous (they need not wait out a check of up to
 * `PLAYER_ONE_PLAN_CHECK_TIMEOUT_MS`), and a check reads the removals again before it writes (`checkOnce`).
 */
export function keepPlayerOnePlanMarker(
  previous: PlayerOnePlanCheckMarker | undefined,
  removedProfileIds: readonly string[],
  overrides?: Partial<PlayerOnePlanDeps>,
): void {
  const planIds = removedProfileIds.flatMap((profileId) => playerOnePlanIdOfProfile(profileId) ?? []);
  if (!previous && planIds.length === 0) {
    // No marker and no plan account: no plan holds a model, so none is offered (trust review of #782, P2-3).
    playerOnePlanDeps(overrides).applyPlanModel(undefined);
    return;
  }
  const d = playerOnePlanDeps(overrides);
  const removedPlanIds = new Set([...(previous?.removedPlanIds ?? []), ...planIds]);
  const base: PlayerOnePlanCheckMarker = previous ?? { at: d.now(), outcome: "ok", trigger: "request" };
  const { removedPlanIds: _removed, models: previousModels, ...rest } = base;
  const models = previousModels
    ? Object.fromEntries(Object.entries(previousModels).filter(([planId]) => !removedPlanIds.has(planId)))
    : undefined;
  writePlayerOnePlanMarker(
    {
      ...rest,
      ...(removedPlanIds.size > 0 ? { removedPlanIds: [...removedPlanIds].toSorted() } : {}),
      ...(models && Object.keys(models).length > 0 ? { models } : {}),
    },
    d,
  );
  if (planIds.length > 0) {
    void onLane(() => enforceRemovedPlans(overrides)).catch((err: unknown) => {
      log.warn(`evt=plan_removal_enforce_failed error=${err instanceof Error ? err.message : "unknown"}`);
    });
  }
}

/**
 * Record that the operator (or an agent they confirmed) removed a plan account, so no later check adds it back by
 * itself. The card's check still lists the plan, and "Use this plan" brings it back.
 */
export function recordRemovedPlayerOnePlan(profileId: string, overrides?: Partial<PlayerOnePlanDeps>): void {
  if (!playerOnePlanIdOfProfile(profileId)) {
    return;
  }
  const d = playerOnePlanDeps(overrides);
  keepPlayerOnePlanMarker(
    readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID)),
    [profileId],
    overrides,
  );
}

/**
 * Forget the operator's removal of a plan, so checks add its account again. Writes nothing when the plan was not
 * removed. The counterpart of `recordRemovedPlayerOnePlan`; `usePlanId` / `usePlayerOnePlan` calls it inside `checkOnce`.
 */
export function clearRemovedPlayerOnePlan(planId: string, overrides?: Partial<PlayerOnePlanDeps>): void {
  const d = playerOnePlanDeps(overrides);
  const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
  if (!previous?.removedPlanIds?.includes(planId)) {
    return;
  }
  const { removedPlanIds: _removed, ...rest } = previous;
  const left = previous.removedPlanIds.filter((id) => id !== planId);
  writePlayerOnePlanMarker({ ...rest, ...(left.length > 0 ? { removedPlanIds: left } : {}) }, d);
}

/**
 * The card's "Use this plan" (`providers.plans.use`): bring back a plan the operator removed (or one waiting while an
 * own AI is in use) and run one check on the shared lane, clearing the removal inside that check once the platform
 * answers `ok` so no running check can write the removal back.
 */
export async function usePlayerOnePlan(
  planId: string,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult> {
  return await runPlayerOnePlanCheck({ trigger: "request", usePlanId: planId }, overrides);
}

/**
 * Record that a plan's chat was told it is running low in usage window cycle `cycle` (A3). Returns false, writing
 * nothing, when the cycle was told already or no check has run (there is no plan account without one).
 */
export function recordPlayerOnePlanUsageNotice(
  planId: string,
  cycle: string,
  overrides?: Partial<PlayerOnePlanDeps>,
): boolean {
  const d = playerOnePlanDeps(overrides);
  const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
  if (!previous || !isValidPlayerOnePlanId(planId)) {
    return false;
  }
  const told = previous.usageNotices?.[planId] ?? [];
  if (told.includes(cycle)) {
    return false;
  }
  writePlayerOnePlanMarker(
    {
      ...previous,
      usageNotices: { ...previous.usageNotices, [planId]: [...told, cycle].slice(-MAX_USAGE_NOTICE_CYCLES) },
    },
    d,
  );
  return true;
}

/**
 * At gateway start: offer the stored plan's model (if any) from the first read, and reload what reads the catalogue
 * whenever a later check changes it (`listener`, the gateway's catalogue reload). Never throws: a store that cannot be
 * read leaves the provider's catalogue rows.
 */
export function installPlayerOnePlanModels(listener: () => void, overrides?: Partial<PlayerOnePlanDeps>): void {
  const d = playerOnePlanDeps(overrides);
  try {
    const marker = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
    // Only a plan whose account is still held (trust review of #782, P2-3): a marker whose accounts went another way
    // (a store restored without them, a hand edit) masks nothing.
    const held = new Set(
      heldPlayerOnePlanProfileIds(d.loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles).flatMap(
        (profileId) => playerOnePlanIdOfProfile(profileId) ?? [],
      ),
    );
    const models = Object.fromEntries(Object.entries(marker?.models ?? {}).filter(([planId]) => held.has(planId)));
    d.applyPlanModel(
      playerOnePlanModelInUseOf(
        marker ? { ...marker, models: Object.keys(models).length > 0 ? models : undefined } : undefined,
      ),
    );
  } catch (err) {
    log.warn(`evt=plan_model_install_failed error=${err instanceof Error ? err.message : String(err)}`);
  }
  setPlayerOnePlanModelListener(listener);
}

/** The plan accounts in the store, for the removal confirm. */
export function heldPlayerOnePlanProfileIds(profiles: Record<string, unknown>): string[] {
  return Object.keys(profiles).filter((profileId) => isPlayerOnePlanAccount(profileId));
}

export type PlayerOnePlanNudgeAnswer =
  | { status: "no-source" }
  | { status: "duplicate"; revision: number }
  | { status: "checked"; outcome: PlayerOnePlanOutcome; revision: number };

/**
 * A nudge from the platform (`POST /platform/ai-plans/check`, `gateway/player-one-plans-http.ts`): its plans changed
 * at `revision`. A revision at or below the last one a check ended `ok` for is a duplicate and asks nothing;
 * otherwise one check runs (folded with any running or waiting one, see `runPlayerOnePlanCheck`).
 */
export async function runNudgedPlayerOnePlanCheck(
  nudge: { id: string; revision: number },
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanNudgeAnswer> {
  const d = playerOnePlanDeps(overrides);
  if (!d.getSource()) {
    return { status: "no-source" };
  }
  if (!isRevision(nudge.revision)) {
    // Past the bound (or not a revision at all): the HTTP route refuses it first; this keeps it off the marker too.
    throw new Error("A Player One AI plan nudge needs a revision from 0 to 2^40.");
  }
  const okRevision = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))?.okRevision;
  if (okRevision !== undefined && nudge.revision <= okRevision) {
    return { status: "duplicate", revision: okRevision };
  }
  const result = await runPlayerOnePlanCheck(
    { trigger: "nudge", revision: nudge.revision, nudgeId: nudge.id },
    overrides,
  );
  if (result.status === "no-source") {
    return { status: "no-source" };
  }
  const ran = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))?.revision;
  return { status: "checked", outcome: result.status, revision: Math.max(nudge.revision, ran ?? -1) };
}
