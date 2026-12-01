/**
 * Player One AI plans (A-1201-11): the check that turns the platform's AI plans into accounts.
 *
 * The platform is asked through the plan source the Player One Cloud package registers
 * (`plugin-sdk/player-one-plans.ts`). Arc asks it:
 * - once, when the install is claimed: its first platform sign-in (`runClaimPlayerOnePlanCheck`, called by
 *   `gateway/player-one-auth-http.ts` after the sign-in completes), in the background (Frank, 1 Dec 17:42);
 * - after that only when someone asks: the Add an account card and the providers tool, through
 *   `providers.plans.check` (`runPlayerOnePlanCheck`). Nothing retries by itself.
 *
 * With no source registered (a self-hosted install) nothing is called, written or logged above debug.
 *
 * Each check:
 * - `ok`: one account per plan that carries a key, `player-one-provider:plan-<id>` (`canon/player-one-plans.ts`),
 *   its key an operator-managed Vault item granted only to `provider:player-one-provider`; a rotated key replaces
 *   the item's material in place; a plan no longer listed loses its account and item. A plan the operator removed
 *   is not added back (`removedPlanIds`): the card offers it again.
 * - `none`: every plan account goes.
 * - `unreachable`: nothing changes (a trial survives a platform outage).
 * Every outcome, `unreachable` included, writes the marker `meta.planCheck = {at, outcome, ...}` on the
 * `player-one-provider` row in providers.db, so no later sign-in or restart runs the check again.
 */
import {
  isPlayerOnePlanAccount,
  isValidPlayerOnePlanId,
  PLAYER_ONE_AI_DISPLAY_NAME,
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_PLAN_PROVIDER_ID,
  PLAYER_ONE_PLAN_SOURCE_TYPE,
  playerOnePlanAccountName,
  playerOnePlanIdOfProfile,
  playerOnePlanProfileId,
} from "../../canon/player-one-plans.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getPlayerOnePlanSource,
  type PlayerOnePlan,
  type PlayerOnePlanCheck,
  type PlayerOnePlanSource,
} from "../../plugin-sdk/player-one-plans.js";
import { removeAuthProfilesWithLock } from "../../vault/managed-infrastructure-credentials.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultGrant, VaultItemMetadata } from "../../vault/types.js";
import { loadAuthProfileStore, upsertAuthProfileWithLock } from "../auth-profiles.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { emitCatalogChanged } from "./events.js";
import { getKnownProvider } from "./known-providers.js";
import {
  applyPlayerOnePlanModel,
  normalisePlayerOnePlanModel,
  playerOneAiDisplayName,
  type PlayerOnePlanModelFacts,
  type PlayerOnePlanModelInUse,
  setPlayerOnePlanModelListener,
} from "./player-one-plan-models.js";
import { getProvider, type ProviderRecord, upsertProvider } from "./store.js";

const log = createSubsystemLogger("agents/player-one-plans");

/** How long one check may take before it counts as unreachable. */
export const PLAYER_ONE_PLAN_CHECK_TIMEOUT_MS = 20_000;

/** The most plans one answer may carry; the rest are dropped (an install is given a handful at most). */
const MAX_PLANS = 20;
/** The longest plan name kept; a longer one is cut. */
const MAX_PLAN_NAME = 80;
/** The longest key stored; a longer one is not a plan key, and its plan gets no account. */
const MAX_KEY_LENGTH = 4096;

/** The Vault integration a plan key is granted to (`secrets/vault-resolution.ts`). */
const PLAN_INTEGRATION = `provider:${PLAYER_ONE_PLAN_PROVIDER_ID}`;

const managementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:player-one-plans",
  consumer: "player-one-plans",
  purpose: "keep Player One AI plan accounts in step with the platform",
  operator: true,
};

export type PlayerOnePlanOutcome = "ok" | "none" | "unreachable";
export type PlayerOnePlanTrigger = "nudge" | "claim" | "request" | "provider-refusal";

/** What a check was asked with: why, and for a platform nudge its id and revision. */
export type PlayerOnePlanCheckInput = { trigger: PlayerOnePlanTrigger; revision?: number; nudgeId?: string };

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
  /**
   * Each held plan's real model and tools, by plan id (A2, `player-one-plan-models.ts`). The gateway's alone: never in
   * a check's result, and left out wherever the row's `meta` reaches a client or the config (`withoutPlanModelsMeta`).
   */
  models?: Record<string, PlayerOnePlanModelFacts>;
};

export type PlayerOnePlanSummary = {
  id: string;
  name: string;
  displayName: string;
  status: "active" | "exhausted" | "suspended";
  buyUrl?: string;
  connectUrl?: string;
};

export type PlayerOnePlanCheckResult =
  | { status: "no-source" }
  | {
      status: PlayerOnePlanOutcome;
      plans: Array<PlayerOnePlanSummary & { profileId: string; account: "connected" | "removed" | "no-key" }>;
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
  emitCatalogChanged: (reason: string) => void;
  /** Offers the plan's model as the provider's one row (`player-one-plan-models.ts`), after every marker write. */
  applyPlanModel: (inUse: PlayerOnePlanModelInUse | undefined) => boolean;
  now: () => number;
  timeoutMs: number;
};

const defaultDeps: PlayerOnePlanDeps = {
  getSource: getPlayerOnePlanSource,
  getVaultService,
  loadAuthProfileStore,
  upsertAuthProfileWithLock,
  removeAuthProfilesWithLock,
  getProvider,
  upsertProvider,
  emitCatalogChanged,
  applyPlanModel: applyPlayerOnePlanModel,
  now: Date.now,
  timeoutMs: PLAYER_ONE_PLAN_CHECK_TIMEOUT_MS,
};

function deps(overrides: Partial<PlayerOnePlanDeps> | undefined): PlayerOnePlanDeps {
  return overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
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
  const models = readStoredModels(raw.models);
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
    ...(models ? { models } : {}),
  };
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
  const holding = (marker.plans ?? []).filter((plan) => models[plan.id] && !removed.has(plan.id));
  const plan = holding.find((candidate) => candidate.status === "active") ?? holding[0];
  const model = plan ? models[plan.id] : undefined;
  return plan && model ? { planId: plan.id, displayName: playerOneAiDisplayName(plan.displayName), model } : undefined;
}

/** A nudge revision: a whole number, 0 or more. */
export function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A plan's name as Arc keeps it: the platform's, cut to `MAX_PLAN_NAME`, else its id. */
function planName(plan: { id: string; name?: unknown }): string {
  return (text(plan.name) ?? plan.id).slice(0, MAX_PLAN_NAME);
}

function summaryOf(plan: Record<string, unknown>): PlayerOnePlanSummary[] {
  if (!isValidPlayerOnePlanId(plan.id)) {
    return [];
  }
  const status = plan.status === "exhausted" || plan.status === "suspended" ? plan.status : "active";
  const buyUrl = httpsUrl(plan.buyUrl);
  const connectUrl = httpsUrl(plan.connectUrl);
  return [
    {
      id: plan.id,
      name: planName({ id: plan.id, name: plan.name }),
      displayName: text(plan.displayName) ?? PLAYER_ONE_AI_DISPLAY_NAME,
      status,
      ...(buyUrl ? { buyUrl } : {}),
      ...(connectUrl ? { connectUrl } : {}),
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
  return {
    kind: "api-key",
    exposure: "secure-only",
    title: `Player One AI plan key (${planName(plan)})`,
    description:
      "The key of a Player One AI plan this install was given. Player One keeps it in step with the platform; it is used only by Player One Provider.",
    tags: ["managed", "player-one-ai", "provider", PLAYER_ONE_PLAN_PROVIDER_ID],
    aliases: [playerOnePlanProfileId(plan.id)],
    provenance: {
      sourceType: PLAYER_ONE_PLAN_SOURCE_TYPE,
      sourceId: planSourceId(plan.id),
      sourceName: planName(plan),
      provider: PLAYER_ONE_PLAN_PROVIDER_ID,
      consumers: [PLAN_INTEGRATION],
      importedAt: previous?.provenance?.importedAt ?? now,
    },
  };
}

function isExactPlanGrant(grant: VaultGrant): boolean {
  return (
    grant.principalType === "integration" &&
    grant.principalId === PLAN_INTEGRATION &&
    grant.effect === "allow" &&
    grant.expiresAt === undefined &&
    grant.actions.length === 1 &&
    grant.actions[0] === "use"
  );
}

/** Only Player One Provider may use the key: one `use` grant to it, every other grant revoked. */
async function restrictToPlayerOneProvider(service: VaultService, itemId: string): Promise<void> {
  let grants = await service.listItemGrants(managementContext, itemId);
  let retained = grants.find(isExactPlanGrant);
  if (!retained) {
    retained = await service.grantItem(managementContext, {
      itemId,
      principalType: "integration",
      principalId: PLAN_INTEGRATION,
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
    provider: PLAYER_ONE_PLAN_PROVIDER_ID,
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

/** Write (or keep) one plan's Vault item and account. Returns whether the key was new or rotated. */
async function syncPlanAccount(
  service: VaultService,
  plan: PlayerOnePlan & { key: string },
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
  await restrictToPlayerOneProvider(service, itemId);
  const credential = planCredential(plan, itemId); // secret-scan-ok: a Vault reference, not a key
  if (rotated || JSON.stringify(credential) !== JSON.stringify(existing)) {
    const written = await d.upsertAuthProfileWithLock({ profileId: playerOnePlanProfileId(plan.id), credential });
    if (!written) {
      throw new Error(`Unable to write the Player One AI plan account for plan ${plan.id}`);
    }
  }
  return { created, rotated };
}

/** Remove plan accounts and their Vault items. */
async function removePlanAccounts(service: VaultService, planIds: string[], d: PlayerOnePlanDeps): Promise<void> {
  if (planIds.length === 0) {
    return;
  }
  const profileIds = planIds.map(playerOnePlanProfileId);
  if (!(await d.removeAuthProfilesWithLock(profileIds))) {
    const store = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (profileIds.some((id) => store.profiles[id])) {
      throw new Error(`Unable to remove Player One AI plan accounts (${profileIds.join(", ")})`);
    }
  }
  for (const planId of planIds) {
    await removePlanItem(service, planId);
  }
}

async function removePlanItem(service: VaultService, planId: string): Promise<void> {
  const item = await service.findImportedItem(managementContext, planSourceId(planId));
  if (item) {
    await service.deleteItem(managementContext, item.id, { force: true });
  }
}

/** Write the marker on the `player-one-provider` row, creating the row (as a key connect would) when there is none. */
function writeMarker(marker: PlayerOnePlanCheckMarker, d: PlayerOnePlanDeps): void {
  upsertMarker(marker, d);
  // Every write of the marker is a possible change of the plan's model: the row follows it from the next read.
  d.applyPlanModel(playerOnePlanModelInUseOf(marker));
}

function upsertMarker(marker: PlayerOnePlanCheckMarker, d: PlayerOnePlanDeps): void {
  const existing = d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID);
  const meta = { ...existing?.meta, planCheck: marker };
  if (existing) {
    const { position: _position, updatedAt: _updatedAt, updatedBy: _updatedBy, ...rest } = existing;
    d.upsertProvider({ ...rest, meta }, "connect");
    return;
  }
  const known = getKnownProvider(PLAYER_ONE_PLAN_PROVIDER_ID);
  d.upsertProvider(
    {
      id: PLAYER_ONE_PLAN_PROVIDER_ID,
      type: known?.type ?? PLAYER_ONE_PLAN_PROVIDER_ID,
      ...(known?.baseUrl ? { baseUrl: known.baseUrl } : {}),
      ...(known?.api ? { api: known.api } : {}),
      enabled: true,
      discovery: false,
      meta,
    },
    "connect",
  );
}

/**
 * Ask the plan source once and bring the plan accounts in line with its answer (see the module comment). Never
 * throws for the source's sake: a source that fails or times out is `unreachable`. With no source, does nothing.
 */
type Run = { input: PlayerOnePlanCheckInput; promise: Promise<PlayerOnePlanCheckResult> };
type Queued = { input: PlayerOnePlanCheckInput; promise?: Promise<PlayerOnePlanCheckResult> };
let current: Run | undefined;
let queued: Queued | undefined;

function startRun(
  input: PlayerOnePlanCheckInput,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult> {
  const run: Run = { input, promise: Promise.resolve() as unknown as Promise<PlayerOnePlanCheckResult> };
  run.promise = checkOnce(input, overrides).finally(() => {
    if (current === run) {
      current = undefined;
    }
  });
  current = run;
  return run.promise;
}

/**
 * One check at a time. A caller that arrives while one runs shares its answer, rather than writing the same accounts
 * twice; a platform nudge with a newer revision than the running check's waits for it and then runs once more, and
 * every newer nudge that arrives meanwhile folds into that one rerun, at the highest revision.
 */
export async function runPlayerOnePlanCheck(
  input: PlayerOnePlanCheckInput,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult> {
  const running = current;
  if (!running) {
    return await startRun(input, overrides);
  }
  const revision = input.revision;
  if (revision === undefined || revision <= (running.input.revision ?? -1)) {
    return await running.promise;
  }
  if (!queued) {
    queued = { input };
  } else if (revision > (queued.input.revision ?? -1)) {
    queued.input = input;
  }
  const slot = queued;
  await running.promise.catch(() => undefined);
  if (!slot.promise) {
    if (queued === slot) {
      queued = undefined;
    }
    slot.promise = startRun(slot.input, overrides);
  }
  return await slot.promise;
}

async function checkOnce(
  input: PlayerOnePlanCheckInput,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<PlayerOnePlanCheckResult> {
  const d = deps(overrides);
  const source = d.getSource();
  if (!source) {
    log.debug(`evt=plan_check_skipped reason=no-source trigger=${input.trigger}`);
    return { status: "no-source" };
  }
  const answer = await askSource(source, d.timeoutMs);
  const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID));
  const removedPlanIds = new Set(previous?.removedPlanIds ?? []);
  const store = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const heldPlanIds = Object.keys(store.profiles).flatMap((profileId) => {
    const planId = playerOnePlanIdOfProfile(profileId);
    return planId ? [planId] : [];
  });

  const added: string[] = [];
  const rotated: string[] = [];
  let removed: string[] = [];
  let summaries: PlayerOnePlanSummary[] = [];
  let plansUrl: string | undefined;
  let keyed = new Set<string>();
  const models: Record<string, PlayerOnePlanModelFacts> = {};

  if (answer.status === "ok") {
    const service = await d.getVaultService();
    summaries = answer.plans.flatMap((plan) => summaryOf(plan as unknown as Record<string, unknown>));
    const listed = new Set(answer.plans.map((plan) => plan.id));
    for (const plan of answer.plans) {
      const key = text(plan.key);
      if (!key || key.length > MAX_KEY_LENGTH || removedPlanIds.has(plan.id)) {
        continue;
      }
      let outcome: { created: boolean; rotated: boolean };
      try {
        outcome = await syncPlanAccount(service, { ...plan, key }, d, store.profiles[playerOnePlanProfileId(plan.id)]);
      } catch (err) {
        // One plan that cannot be written leaves the others, and the marker, as they would be.
        log.warn(
          `evt=plan_account_write_failed plan=${plan.id} error=${err instanceof Error ? err.message : "unknown"}`,
        );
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
    // key is dropped from the Vault too: "Use this plan" writes it again).
    removed = heldPlanIds.filter((planId) => !listed.has(planId) || !keyed.has(planId));
    await removePlanAccounts(service, removed, d);
    for (const planId of removedPlanIds) {
      if (!removed.includes(planId)) {
        await removePlanItem(service, planId);
      }
    }
    // Each held plan's model, checked: kept on the marker for the plan row, never in this check's result.
    for (const plan of answer.plans) {
      const model = keyed.has(plan.id) ? normalisePlayerOnePlanModel(plan.model, plan.tools) : undefined;
      if (model) {
        models[plan.id] = model;
      } else if (keyed.has(plan.id) && plan.model !== undefined) {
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
      await removePlanAccounts(await d.getVaultService(), heldPlanIds, d);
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

  const okRevision =
    answer.status === "ok" && input.revision !== undefined
      ? Math.max(input.revision, previous?.okRevision ?? -1)
      : previous?.okRevision;
  writeMarker(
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
      ...(Object.keys(models).length > 0 ? { models } : {}),
    },
    d,
  );
  if (added.length > 0 || removed.length > 0 || rotated.length > 0) {
    d.emitCatalogChanged("player-one-plans");
  }
  log.info(
    `evt=plan_check source=${source.id} trigger=${input.trigger} outcome=${answer.status} plans=${summaries.length} added=${added.length} removed=${removed.length} rotated=${rotated.length}`,
  );
  return {
    status: answer.status,
    plans: summaries.map((plan) => ({
      ...plan,
      profileId: playerOnePlanProfileId(plan.id),
      account: removedPlanIds.has(plan.id) ? "removed" : keyed.has(plan.id) ? "connected" : "no-key",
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
  const d = deps(overrides);
  if (!d.getSource()) {
    log.debug("evt=plan_check_skipped reason=no-source trigger=claim");
    return { status: "no-source" };
  }
  if (readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID))) {
    return { status: "already-checked" };
  }
  return await runPlayerOnePlanCheck({ trigger: "claim" }, overrides);
}

/**
 * Record that the operator (or an agent they confirmed) removed a plan account, so no later check adds it back by
 * itself. The card's check still lists the plan, and "Use this plan" brings it back.
 */
export function recordRemovedPlayerOnePlan(profileId: string, overrides?: Partial<PlayerOnePlanDeps>): void {
  const planId = playerOnePlanIdOfProfile(profileId);
  if (!planId) {
    return;
  }
  const d = deps(overrides);
  const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID));
  const removedPlanIds = new Set(previous?.removedPlanIds ?? []);
  removedPlanIds.add(planId);
  const { [planId]: _removedModel, ...models } = previous?.models ?? {};
  const { models: _previousModels, ...rest } = previous ?? {
    at: d.now(),
    outcome: "ok" as const,
    trigger: "request" as const,
  };
  writeMarker(
    {
      ...rest,
      removedPlanIds: [...removedPlanIds].toSorted(),
      ...(Object.keys(models).length > 0 ? { models } : {}),
    },
    d,
  );
}

/**
 * At gateway start: offer the stored plan's model (if any) from the first read, and reload what reads the catalogue
 * whenever a later check changes it (`listener`, the gateway's catalogue reload). Never throws: a store that cannot be
 * read leaves the provider's catalogue rows.
 */
export function installPlayerOnePlanModels(listener: () => void, overrides?: Partial<PlayerOnePlanDeps>): void {
  const d = deps(overrides);
  try {
    d.applyPlanModel(playerOnePlanModelInUseOf(readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID))));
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
  const d = deps(overrides);
  if (!d.getSource()) {
    return { status: "no-source" };
  }
  const okRevision = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID))?.okRevision;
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
  const ran = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID))?.revision;
  return { status: "checked", outcome: result.status, revision: Math.max(nudge.revision, ran ?? -1) };
}
