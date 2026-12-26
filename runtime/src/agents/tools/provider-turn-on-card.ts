/**
 * Non-blocking operator approval card after an agent saves a key or sign-in on
 * a switched-off provider or turned-off account.
 *
 * The agent's connect saves the credential while whatever was off stays off.
 * This module raises the pending take-on card (`policy/take-on-card.ts`) naming
 * what stayed off and every account and use that can bill if turned back on.
 * The turn carries on immediately; on the operator's yes, this module re-checks
 * under the store lock that the provider rows, saved credential, disable state,
 * affected accounts, and billing exposure still match what the card showed,
 * applies the switch, refreshes caches, and notifies the asking chat.
 */

import { isOperatorDisableActive } from "../../canon/availability.js";
import { phraseCanBill, type BillingPhrase } from "../../canon/billing-phrase.js";
import { HARNESS_IDS, harnessDisplayName } from "../../canon/harnesses/index.js";
import { isPlayerOneTrialAccount } from "../../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { providerPageName } from "../../canon/provider-page-name.js";
import { ACCOUNT_USE_KINDS, isRoutingKind, ROUTING_KIND_LABELS } from "../../canon/routing-kinds.js";
import { curatedProviderBilling } from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import { accountConsentedForHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { readHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  afterChatUseMayHaveStarted,
  isRoutableOwnChatAccountNow,
  ownChatAccountsOfProvider,
} from "../../gateway/player-one-plans-own-account.js";
import type { ExecApprovalTurnOn, TurnOnCardOutcome, TurnOnCardReason } from "../../infra/exec-approvals.js";
import { invalidateProviderUsageSummaryCache } from "../../infra/provider-usage.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { distinctAccountName } from "../auth-profiles/account-page-name.js";
import { accountUsableInArc, accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { storedProfileBill } from "../auth-profiles/may-bill.js";
import { clearOperatorDisable } from "../auth-profiles/operator-disable.js";
import { accountOwnerBillingSetting } from "../auth-profiles/owner-billing-read.js";
import {
  accountUsedFor,
  billingPhraseOfStoredProfile,
  perUseProviderOnPlanKey,
  planQuestionOpen,
  profileIdsOfProvider,
} from "../auth-profiles/routability.js";
import { ensureAuthProfileStore, updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import { providersInStore } from "../auth-profiles/stored-providers.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import {
  isVirtualAccountCredential,
  isVirtualAccountDisabledUpstream,
} from "../auth-profiles/virtual-account-fields.js";
import { resolveUserTimezone } from "../date-time.js";
import { runsOnOllamaCloud } from "../ollama-defaults.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { getDiscoveredModels, pruneDiscoveredRowsToLiveRouters } from "../providers/discovery-cache.js";
import { emitCatalogChanged } from "../providers/events.js";
import { isRoutableOwnChatAccount, readSwitchedOffProviderIds } from "../providers/player-one-plans-own-chat.js";
import { providerRowsOf, switchProvider } from "../providers/provider-switch.js";
import type { ProviderRecord } from "../providers/store.js";
import { visibleOnCard } from "./policy/card-text.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import {
  raiseTakeOnCardPending,
  type TakeOnCardAnswerNote,
  type TakeOnCardPendingDeps,
} from "./policy/take-on-card.js";
import {
  billsMoreWays,
  turnOnBills,
  turnOnBillsText,
  type TurnOnAfterConnectBillingEntry,
  type TurnOnBill,
} from "./provider-turn-on-bills.js";
import {
  readAccountsStrict,
  readProviderRowsStrict,
  readTurnOnState,
  type TurnOnStateNow,
} from "./provider-turn-on-state.js";
import { PROVIDERS_PAGE } from "./providers-used-for.js";
import { sandboxedAccountRef } from "./sandboxed-profile-ids.js";

const log = createSubsystemLogger("agents/provider-turn-on-card");

export type TurnOnAfterConnectTarget = {
  providerId: string;
  profileId: string;
  providerStayedOff: boolean;
  accountStayedOff: boolean;
  savedKind: "key" | "sign_in";
};

export type TurnOnAfterConnectContext = {
  sessionKey: string;
  agentId: string;
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** Sandboxed callers never see real account names or sibling accounts in their chat text. */
  sandboxed?: boolean;
};

export type TurnOnAfterConnectBillingSnapshot = {
  entries: TurnOnAfterConnectBillingEntry[];
  /** The entries as the card lists them, and the same as plain text. */
  bills: TurnOnBill[];
  line: string;
};

export type TurnOnProviderRow = Pick<ProviderRecord, "id" | "type" | "enabled"> &
  Partial<Pick<ProviderRecord, "baseUrl" | "api" | "meta" | "updatedAt" | "discovery" | "position">>;

export type TurnOnAfterConnectDeps = {
  readStore?: () => AuthProfileStore;
  providerRows?: (providerId: string) => TurnOnProviderRow[];
  readDiscoveredModels?: (providerId: string) => ReadonlyArray<{ id: string }>;
  readConfiguredModels?: (providerId: string) => ReadonlyArray<{ id: string }>;
  readAutomaticHarnesses?: (store: AuthProfileStore, profileId: string) => string[];
  readSwitchedOffProviders?: () => ReadonlySet<string>;
  /** Operator timezone for rendering timed-pause labels (defaults to configured userTimezone / host). */
  timeZone?: string;
  enableProvider?: (providerId: string) => boolean;
  disableProvider?: (providerId: string) => boolean;
  enableAccount?: (profileId: string) => Promise<boolean>;
  afterEnabled?: (params: {
    providerId: string;
    profileId: string;
    enabledProvider: boolean;
    enabledAccount: boolean;
    beforeProviderAccounts: Array<{ profileId: string; wasRoutableForChat: boolean }>;
    wasAccountRoutableForChat: boolean;
  }) => void;
  now?: () => number;
  card?: TakeOnCardPendingDeps;
};

export type TurnOnAfterConnectResult =
  | { ok: true; approvalId: string; note: string }
  | { ok: false; error: "no_session" | "busy" | "not_kept"; note: string };

const PHRASE_SEVERITY: Readonly<Record<BillingPhrase, number>> = {
  free: 0,
  included: 0,
  in_your_plan: 0,
  plan_can_cost_extra: 1,
  pay_per_use: 2,
};

function kindLabel(kind: string): string {
  return isRoutingKind(kind) ? ROUTING_KIND_LABELS[kind] : kind;
}

function defaultOperatorTimeZone(): string {
  try {
    return resolveUserTimezone(loadConfig().agents?.defaults?.userTimezone);
  } catch {
    return resolveUserTimezone();
  }
}

function defaultReadAutomaticHarnesses(store: AuthProfileStore, profileId: string): string[] {
  const names: string[] = [];
  for (const harness of HARNESS_IDS) {
    try {
      const record = readHarnessPoolRecord(harness);
      if (!record?.accounts.some((item) => item.profileId === profileId && item.yes)) {
        continue;
      }
      if (accountConsentedForHarnessPool({ store, profileId, record })) {
        names.push(harnessDisplayName(harness));
      }
    } catch {
      // Ignore unreadable harness pool records in billing summary.
    }
  }
  return names;
}

/**
 * Every profile that turning `target.providerId` back on would reach: direct profiles of
 * the provider plus virtual accounts routed through one of its connection profiles
 * (mirroring `switchedOffRouterOf` in `protocol-proxy-provider-off.ts`).
 */
function profileIdsAffectedByProvider(
  store: AuthProfileStore,
  providerId: string,
  options?: { alsoOffInRouter?: boolean },
): string[] {
  const directIds = profileIdsOfProvider(store, providerId);
  const directSet = new Set(directIds);
  const wanted = normalizeProviderIdForAuth(providerId);
  const result = [...directIds];
  for (const [id, credential] of Object.entries(store.profiles ?? {})) {
    if (directSet.has(id) || !isVirtualAccountCredential(credential)) {
      continue;
    }
    if (isVirtualAccountDisabledUpstream(credential) && !options?.alsoOffInRouter) {
      continue;
    }
    const connectionProfileId = credential.via.connectionProfileId.trim();
    const routerProvider = store.profiles[connectionProfileId]?.provider ?? credential.via.adapter;
    if (directSet.has(connectionProfileId) || normalizeProviderIdForAuth(routerProvider) === wanted) {
      result.push(id);
    }
  }
  return result;
}

type CandidateProfile = {
  id: string;
  parkedUntil?: number;
};

/**
 * Candidate profiles that turning on would activate immediately or when a timed park expires.
 * Permanent operator disables on other siblings stay excluded; timed disables on siblings
 * are included with their expiry timestamp because they activate automatically once expired.
 */
function candidateProfilesForTurnOn(
  store: AuthProfileStore,
  target: Pick<TurnOnAfterConnectTarget, "providerId" | "profileId" | "providerStayedOff" | "accountStayedOff">,
  now: number,
): CandidateProfile[] {
  if (!target.providerStayedOff) {
    const cred = store.profiles[target.profileId];
    if (!cred || accountUseRefusal(store, target.profileId) !== undefined) {
      return [];
    }
    if (isVirtualAccountCredential(cred) && isVirtualAccountDisabledUpstream(cred)) {
      return [];
    }
    return [{ id: target.profileId }];
  }

  const out: CandidateProfile[] = [];
  for (const id of profileIdsAffectedByProvider(store, target.providerId)) {
    if (accountUseRefusal(store, id) !== undefined) {
      continue;
    }
    const cred = store.profiles[id];
    if (!cred || (isVirtualAccountCredential(cred) && isVirtualAccountDisabledUpstream(cred))) {
      continue;
    }
    if (id === target.profileId && target.accountStayedOff) {
      out.push({ id });
      continue;
    }
    const disable = store.operatorDisabled?.[id];
    if (!isOperatorDisableActive(disable, now)) {
      out.push({ id });
      continue;
    }
    if (disable?.until !== undefined) {
      out.push({ id, parkedUntil: disable.until });
    }
  }
  return out;
}

function defaultReadConfiguredModels(providerId: string): ReadonlyArray<{ id: string }> {
  try {
    const wanted = normalizeProviderIdForAuth(providerId);
    const providers = loadConfig().models?.providers ?? {};
    const out: Array<{ id: string }> = [];
    for (const [key, entry] of Object.entries(providers)) {
      if (normalizeProviderIdForAuth(key) !== wanted || !Array.isArray(entry?.models)) {
        continue;
      }
      for (const model of entry.models) {
        if (typeof model?.id === "string" && model.id.trim()) {
          out.push({ id: model.id });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** What bills per use on an account whatever its own billing: whole vendors on a plan's key, then single models. */
function perUseModelsOfProfile(
  store: AuthProfileStore,
  profileId: string,
  readDiscoveredModels: (providerId: string) => ReadonlyArray<{ id: string }>,
  readConfiguredModels: (providerId: string) => ReadonlyArray<{ id: string }>,
): string[] {
  // 1. Coding-plan keys whose vendor also carries per-use models on the same key.
  const vendors = new Set<string>();
  for (const kind of ACCOUNT_USE_KINDS) {
    const vendor = perUseProviderOnPlanKey(store, profileId, kind);
    if (vendor) {
      vendors.add(`${providerPageName(vendor)} models`);
    }
  }

  // 2. Per-model ownerBilling pay-per-use overrides on an otherwise flat-rate/free account.
  const overrides = Object.entries(accountOwnerBillingSetting(store, profileId)?.models ?? {})
    .filter(([, entry]) => entry?.mode === "pay_per_use")
    .map(([modelId]) => modelId);

  // 3. Keyless local Ollama profiles serving Ollama Cloud (`:cloud`) models (discovered, served, or configured).
  const cloud: string[] = [];
  const cred = store.profiles[profileId];
  if (cred && normalizeProviderIdForAuth(cred.provider) === "ollama") {
    for (const read of [readDiscoveredModels, readConfiguredModels]) {
      try {
        cloud.push(...read(cred.provider).map((model) => model.id));
      } catch {
        // One list that can't be read doesn't hide what the others name.
      }
    }
    if ("servedModels" in cred && Array.isArray(cred.servedModels)) {
      cloud.push(...cred.servedModels);
    }
  }
  const models = new Set([...overrides, ...cloud.filter((id) => runsOnOllamaCloud(id))]);
  return [...[...vendors].toSorted(), ...[...models].toSorted()];
}

/**
 * Summarize every account that turning the target back on would activate and that can bill.
 * For a switched-off provider, this covers direct accounts, virtual accounts behind a router,
 * and timed-parked sibling accounts; for a single turned-off account, it covers that account alone.
 */
export function describeTurnOnBilling(
  store: AuthProfileStore,
  target: Pick<TurnOnAfterConnectTarget, "providerId" | "profileId" | "providerStayedOff" | "accountStayedOff">,
  now: number = Date.now(),
  options?: {
    readDiscoveredModels?: (providerId: string) => ReadonlyArray<{ id: string }>;
    readConfiguredModels?: (providerId: string) => ReadonlyArray<{ id: string }>;
    readAutomaticHarnesses?: (store: AuthProfileStore, profileId: string) => string[];
    timeZone?: string;
  },
): TurnOnAfterConnectBillingSnapshot {
  const readDiscoveredModels = options?.readDiscoveredModels ?? getDiscoveredModels;
  const readConfiguredModels = options?.readConfiguredModels ?? defaultReadConfiguredModels;
  const readAutomaticHarnesses = options?.readAutomaticHarnesses ?? defaultReadAutomaticHarnesses;
  const timeZone = options?.timeZone ?? defaultOperatorTimeZone();
  const candidates = candidateProfilesForTurnOn(store, target, now);
  const entries: TurnOnAfterConnectBillingEntry[] = [];

  for (const { id, parkedUntil } of candidates) {
    const perUseModels = perUseModelsOfProfile(store, id, readDiscoveredModels, readConfiguredModels);
    const automaticHarnesses = readAutomaticHarnesses(store, id);
    const rows = accountUsedFor({ store, profileId: id, now }) ?? [];
    const billingRows = rows.filter((row) => row.canBill);
    const basePhrase = billingPhraseOfStoredProfile(store, id);
    // Nothing stored says whether use beyond the plan is charged: the catalogue may know that it is.
    const mayBill = storedProfileBill(store, id) === "may_bill";
    const chargesByCatalogue =
      mayBill && curatedProviderBilling(store.profiles[id]?.provider ?? "")?.overage === "per-token";
    if (billingRows.length === 0 && perUseModels.length === 0 && !mayBill && !phraseCanBill(basePhrase)) {
      continue;
    }
    // Each use of such a plan can add to a bill, though its row says "In your plan".
    const uses = mayBill ? rows : billingRows;
    entries.push({
      profileId: id,
      accountName: distinctAccountName(store, id),
      phrase: billingRows.reduce<BillingPhrase>(
        (worst, row) => (PHRASE_SEVERITY[row.phrase] > PHRASE_SEVERITY[worst] ? row.phrase : worst),
        basePhrase,
      ),
      automaticKinds: uses.filter((row) => row.routable).map((row) => kindLabel(row.kind)),
      ...(automaticHarnesses.length > 0 ? { automaticHarnesses } : {}),
      pickOnlyKinds: uses.filter((row) => !row.routable).map((row) => kindLabel(row.kind)),
      ...(parkedUntil !== undefined ? { parkedUntil } : {}),
      // Where the account bills per use as a whole, every model does.
      ...(perUseModels.length > 0 && basePhrase !== "pay_per_use" ? { perUseModels } : {}),
      ...(basePhrase === "plan_can_cost_extra" || chargesByCatalogue ? { chargesPastPlan: true as const } : {}),
      ...(mayBill && !chargesByCatalogue ? { unknownPastPlan: true as const } : {}),
    });
  }

  const bills = turnOnBills(entries, now, timeZone);
  const anotherCanBill =
    bills.length === 0 &&
    profileIdsAffectedByProvider(store, target.providerId, { alsoOffInRouter: true }).some(
      (id) =>
        storedProfileBill(store, id) !== "cannot_bill" ||
        perUseModelsOfProfile(store, id, readDiscoveredModels, readConfiguredModels).length > 0,
    );
  return { entries, bills, line: turnOnBillsText(bills, anotherCanBill) };
}

/**
 * True when turning on now could bill more broadly than the snapshot shown on the card
 * (a new billing account, a higher billing phrase, a new automatic or pick-only billing use,
 * a new per-use override/cloud exposure, or a shorter/lifted timed park).
 */
export function billingExpandedSinceCard(
  asked: TurnOnAfterConnectBillingSnapshot,
  current: TurnOnAfterConnectBillingSnapshot,
): boolean {
  const askedById = new Map(asked.entries.map((entry) => [entry.profileId, entry]));
  for (const entry of current.entries) {
    const prior = askedById.get(entry.profileId);
    if (!prior) {
      return true;
    }
    if (PHRASE_SEVERITY[entry.phrase] > PHRASE_SEVERITY[prior.phrase]) {
      return true;
    }
    const priorAutomatic = new Set(prior.automaticKinds);
    if (entry.automaticKinds.some((kind) => !priorAutomatic.has(kind))) {
      return true;
    }
    const priorHarnesses = new Set(prior.automaticHarnesses ?? []);
    if ((entry.automaticHarnesses ?? []).some((harness) => !priorHarnesses.has(harness))) {
      return true;
    }
    const priorPickOnly = new Set(prior.pickOnlyKinds);
    if (entry.pickOnlyKinds.some((kind) => !priorPickOnly.has(kind))) {
      return true;
    }
    if (billsMoreWays(entry, prior)) {
      return true;
    }
    if (prior.parkedUntil !== undefined && (entry.parkedUntil === undefined || entry.parkedUntil < prior.parkedUntil)) {
      return true;
    }
  }
  return false;
}

type ProviderRowSnapshot = {
  id: string;
  type: string;
  baseUrl: string;
  api: string;
  enabled: boolean;
  updatedAt: number | null;
};

type TargetDisableSnapshot = {
  setAt: number;
  until: number | null;
  note: string | null;
};

type TurnOnAsAskedSnapshot = {
  providerRows: ProviderRowSnapshot[];
  targetCredentialFingerprint: string | null;
  targetDisable: TargetDisableSnapshot | null;
  affectedProfileIds: string[];
  endsFreeTrial: boolean;
  billing: TurnOnAfterConnectBillingSnapshot;
};

/**
 * Whether turning on `target` would cause an own chat account to become routable for chat
 * while the install holds a Player One free trial account (which `afterChatUseMayHaveStarted` removes).
 */
export function wouldTurnOnEndPlayerOneFreeTrial(params: {
  store: AuthProfileStore;
  rows: readonly TurnOnProviderRow[];
  target: Pick<TurnOnAfterConnectTarget, "providerId" | "profileId" | "providerStayedOff" | "accountStayedOff">;
  now: number;
  switchedOffProviders?: ReadonlySet<string>;
}): boolean {
  const { store, rows, target, now } = params;
  if (!Object.keys(store.profiles ?? {}).some((id) => isPlayerOneTrialAccount(id))) {
    return false;
  }
  const beforeSwitchedOff = new Set<string>(params.switchedOffProviders ?? readSwitchedOffProviderIds());
  for (const row of rows) {
    if (!row.enabled) {
      beforeSwitchedOff.add(normalizeProviderId(row.id));
      beforeSwitchedOff.add(normalizeProviderIdForAuth(row.id));
    }
  }
  if (target.providerStayedOff) {
    beforeSwitchedOff.add(normalizeProviderId(target.providerId));
    beforeSwitchedOff.add(normalizeProviderIdForAuth(target.providerId));
  }
  const wantedAuth = normalizeProviderIdForAuth(target.providerId);
  const afterSwitchedOff = new Set<string>(beforeSwitchedOff);
  if (target.providerStayedOff) {
    for (const id of afterSwitchedOff) {
      if (normalizeProviderIdForAuth(id) === wantedAuth) {
        afterSwitchedOff.delete(id);
      }
    }
  }
  const afterStore: AuthProfileStore =
    target.accountStayedOff && store.operatorDisabled?.[target.profileId]
      ? {
          ...store,
          operatorDisabled: Object.fromEntries(
            Object.entries(store.operatorDisabled).filter(([id]) => id !== target.profileId),
          ),
        }
      : store;
  const rowById = new Map<string, TurnOnProviderRow>();
  for (const row of rows) {
    rowById.set(row.id, row);
    rowById.set(normalizeProviderId(row.id), row);
    rowById.set(normalizeProviderIdForAuth(row.id), row);
  }
  const getRow = (id: string) =>
    rowById.get(id) ?? rowById.get(normalizeProviderId(id)) ?? rowById.get(normalizeProviderIdForAuth(id));
  const checkIds = target.providerStayedOff ? profileIdsOfProvider(store, target.providerId) : [target.profileId];
  return checkIds.some(
    (id) =>
      !isRoutableOwnChatAccount(store, id, { switchedOffProviders: beforeSwitchedOff, getProvider: getRow, now }) &&
      isRoutableOwnChatAccount(afterStore, id, { switchedOffProviders: afterSwitchedOff, getProvider: getRow, now }),
  );
}

function snapshotProviderRows(rows: readonly TurnOnProviderRow[]): ProviderRowSnapshot[] {
  return rows
    .map((row) => ({
      id: row.id,
      type: row.type,
      baseUrl: row.baseUrl ?? "",
      api: row.api ?? "",
      enabled: row.enabled,
      updatedAt: row.updatedAt ?? null,
    }))
    .toSorted((a, b) => a.id.localeCompare(b.id));
}

function refFingerprint(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const ref = raw as { source?: unknown; provider?: unknown; id?: unknown };
  return `${refPart(ref.source)}:${refPart(ref.provider)}:${refPart(ref.id)}`;
}

/** One field of a secret ref as text: a string as it is, nothing as empty, anything else as JSON. */
function refPart(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return value === undefined || value === null ? "" : JSON.stringify(value);
}

function credentialFingerprint(credential: AuthProfileCredential | undefined): string | null {
  if (!credential) {
    return null;
  }
  const meta = credential.metadata ?? {};
  const keyRef = "keyRef" in credential ? credential.keyRef : undefined;
  const tokenRef = "tokenRef" in credential ? credential.tokenRef : undefined;
  const oauthRef = "oauthRef" in credential ? credential.oauthRef : undefined;
  const hasPlainKey = "key" in credential && typeof credential.key === "string" && credential.key.length > 0;
  const hasPlainToken = "token" in credential && typeof credential.token === "string" && credential.token.length > 0;
  const accountId = "accountId" in credential && typeof credential.accountId === "string" ? credential.accountId : null;
  const email = "email" in credential && typeof credential.email === "string" ? credential.email : null;
  return JSON.stringify({
    type: String(credential.type),
    provider: credential.provider,
    keyRef: refFingerprint(keyRef),
    tokenRef: refFingerprint(tokenRef),
    oauthRef: refFingerprint(oauthRef),
    hasPlainKey,
    hasPlainToken,
    accountId,
    email,
    vaultMigrationSource: meta.vaultMigrationSource ?? null,
    displayName: meta.displayName ?? null,
  });
}

function snapshotTargetDisable(store: AuthProfileStore, profileId: string): TargetDisableSnapshot | null {
  const disable = store.operatorDisabled?.[profileId];
  if (!disable) {
    return null;
  }
  return {
    setAt: disable.setAt,
    until: disable.until ?? null,
    note: disable.note ?? null,
  };
}

function captureTurnOnAsAsked(params: {
  store: AuthProfileStore;
  rows: readonly TurnOnProviderRow[];
  target: TurnOnAfterConnectTarget;
  now: number;
  readDiscoveredModels: (providerId: string) => ReadonlyArray<{ id: string }>;
  readConfiguredModels: (providerId: string) => ReadonlyArray<{ id: string }>;
  readAutomaticHarnesses: (store: AuthProfileStore, profileId: string) => string[];
  readSwitchedOffProviders: () => ReadonlySet<string>;
  timeZone: string;
}): TurnOnAsAskedSnapshot {
  const candidates = candidateProfilesForTurnOn(params.store, params.target, params.now);
  return {
    // Always pin the provider's connection rows (baseUrl, type, api, enabled, updatedAt) even when only
    // an account stayed off so an endpoint mutation while waiting for approval cannot slip through.
    providerRows: snapshotProviderRows(params.rows),
    targetCredentialFingerprint: credentialFingerprint(params.store.profiles[params.target.profileId]),
    targetDisable: params.target.accountStayedOff ? snapshotTargetDisable(params.store, params.target.profileId) : null,
    affectedProfileIds: candidates.map((c) => c.id).toSorted(),
    endsFreeTrial: wouldTurnOnEndPlayerOneFreeTrial({
      store: params.store,
      rows: params.rows,
      target: params.target,
      now: params.now,
      switchedOffProviders: params.readSwitchedOffProviders(),
    }),
    billing: describeTurnOnBilling(params.store, params.target, params.now, {
      readDiscoveredModels: params.readDiscoveredModels,
      readConfiguredModels: params.readConfiguredModels,
      readAutomaticHarnesses: params.readAutomaticHarnesses,
      timeZone: params.timeZone,
    }),
  };
}

function checkAsAskedStillMatches(params: {
  asked: TurnOnAsAskedSnapshot;
  currentStore: AuthProfileStore;
  currentRows: readonly TurnOnProviderRow[];
  target: TurnOnAfterConnectTarget;
  now: number;
  readDiscoveredModels: (providerId: string) => ReadonlyArray<{ id: string }>;
  readConfiguredModels: (providerId: string) => ReadonlyArray<{ id: string }>;
  readAutomaticHarnesses: (store: AuthProfileStore, profileId: string) => string[];
  readSwitchedOffProviders: () => ReadonlySet<string>;
  timeZone: string;
}): "ok" | "missing" | "billing_expanded" | "changed" {
  const {
    asked,
    currentStore,
    currentRows,
    target,
    now,
    readDiscoveredModels,
    readConfiguredModels,
    readAutomaticHarnesses,
    readSwitchedOffProviders,
    timeZone,
  } = params;
  const providerStillExists =
    !target.providerStayedOff ||
    currentRows.length > 0 ||
    profileIdsAffectedByProvider(currentStore, target.providerId).length > 0;
  const accountStillExists = !target.accountStayedOff || Boolean(currentStore.profiles[target.profileId]);
  if (!providerStillExists || !accountStillExists) {
    return "missing";
  }

  const currentBilling = describeTurnOnBilling(currentStore, target, now, {
    readDiscoveredModels,
    readConfiguredModels,
    readAutomaticHarnesses,
    timeZone,
  });
  if (billingExpandedSinceCard(asked.billing, currentBilling)) {
    return "billing_expanded";
  }

  if (
    !asked.endsFreeTrial &&
    wouldTurnOnEndPlayerOneFreeTrial({
      store: currentStore,
      rows: currentRows,
      target,
      now,
      switchedOffProviders: readSwitchedOffProviders(),
    })
  ) {
    return "changed";
  }

  const currentRowsSnap = snapshotProviderRows(currentRows);
  if (JSON.stringify(currentRowsSnap) !== JSON.stringify(asked.providerRows)) {
    return "changed";
  }

  const currentCredFp = credentialFingerprint(currentStore.profiles[target.profileId]);
  if (currentCredFp !== asked.targetCredentialFingerprint) {
    return "changed";
  }

  if (target.accountStayedOff) {
    const currentDisable = snapshotTargetDisable(currentStore, target.profileId);
    if (JSON.stringify(currentDisable) !== JSON.stringify(asked.targetDisable)) {
      return "changed";
    }
  }

  const askedAffected = new Set(asked.affectedProfileIds);
  const currentAffected = candidateProfilesForTurnOn(currentStore, target, now).map((c) => c.id);
  if (currentAffected.some((id) => !askedAffected.has(id))) {
    return "changed";
  }

  return "ok";
}

/** The exact sentence the operator reads on the approval card. */
export function turnOnAfterConnectCardLine(params: TurnOnCardWords): string {
  const provider = `provider "${visibleOnCard(params.providerName)}"${
    params.aliasProviderIds?.length ? ` (also turns on: ${params.aliasProviderIds.map(visibleOnCard).join(", ")})` : ""
  }`;
  const account = `account "${visibleOnCard(params.accountName)}"`;
  const what =
    params.providerStayedOff && params.accountStayedOff
      ? `${provider} and ${account}`
      : params.providerStayedOff
        ? provider
        : account;
  const sentences = [`Turn ${what} back on?`, ...wordsAfterQuestion(params)].join(" ");
  return params.billing?.bills.length ? `${sentences}\n${params.billing.line}` : sentences;
}

type TurnOnCardWords = {
  providerName: string;
  accountName: string;
  providerStayedOff: boolean;
  accountStayedOff: boolean;
  savedKind: "key" | "sign_in";
  billing?: Pick<TurnOnAfterConnectBillingSnapshot, "bills" | "line">;
  endsFreeTrial?: boolean;
  aliasProviderIds?: readonly string[];
};

/** The sentences after the card's question, the same in its text and in what the page draws. Who can bill follows. */
function wordsAfterQuestion(params: TurnOnCardWords): string[] {
  const provider = visibleOnCard(params.providerName);
  const saved = params.savedKind === "sign_in" ? "sign-in" : "key";
  const both = params.providerStayedOff && params.accountStayedOff;
  return [
    both
      ? `The new ${saved} was saved, and both stayed off.`
      : params.providerStayedOff
        ? `The new ${saved} for ${visibleOnCard(params.accountName)} was saved, and ${provider} stayed off.`
        : `The new ${saved} was saved, and this account stayed off.`,
    both ? "Once on, they stay on until you turn them off." : "Once on, it stays on until you turn it off.",
    ...(params.endsFreeTrial ? ["Saying yes ends your Player One free trial."] : []),
    ...(params.billing && params.billing.bills.length === 0 ? [params.billing.line] : []),
  ];
}

/**
 * What the card draws in place of its sentence. The page's heading names only the provider and the account, so what
 * else goes on with them stands in the body.
 */
export function turnOnCardFacts(providerId: string, params: TurnOnCardWords): ExecApprovalTurnOn {
  const both = params.providerStayedOff && params.accountStayedOff;
  const [saved, ...rest] = wordsAfterQuestion(params);
  const aliases = (params.aliasProviderIds ?? []).map(visibleOnCard).join(", ");
  return {
    target: both ? "both" : params.providerStayedOff ? "provider" : "account",
    provider: providerId,
    providerName: visibleOnCard(params.providerName),
    account: visibleOnCard(params.accountName),
    saved: params.savedKind,
    body: [saved, ...(aliases ? [`This also turns on: ${aliases}.`] : []), ...rest].join(" "),
    bills: [...(params.billing?.bills ?? [])],
  };
}

type TurnOnRefusal = "missing" | "billing_expanded" | "changed" | "enable_provider_failed" | "enable_account_failed";

const REFUSAL_REASONS: Readonly<Record<TurnOnRefusal, TurnOnCardReason>> = {
  missing: "missing",
  billing_expanded: "billing_changed",
  changed: "changed",
  enable_provider_failed: "failed",
  enable_account_failed: "failed",
};

/** A yes that turned nothing on, for the page: refused, or undone. */
function notTurnedOn(refusal: TurnOnRefusal): { turnOnOutcome: TurnOnCardOutcome; turnOnReason: TurnOnCardReason } {
  return { turnOnOutcome: "not_turned_on", turnOnReason: REFUSAL_REASONS[refusal] };
}

function targetWords(params: {
  providerName: string;
  accountName: string;
  providerStayedOff: boolean;
  accountStayedOff: boolean;
}): { subject: string; pronoun: string; verbIs: string; verbStays: string } {
  if (params.providerStayedOff && params.accountStayedOff) {
    return {
      subject: `provider "${params.providerName}" and account "${params.accountName}"`,
      pronoun: "them",
      verbIs: "are",
      verbStays: "stay",
    };
  }
  if (params.providerStayedOff) {
    return {
      subject: `provider "${params.providerName}"`,
      pronoun: "it",
      verbIs: "is",
      verbStays: "stays",
    };
  }
  return {
    subject: `account "${params.accountName}"`,
    pronoun: "it",
    verbIs: "is",
    verbStays: "stays",
  };
}

function defaultReadStore(): AuthProfileStore {
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
}

function defaultIsConnectedWithoutRow(providerId: string): boolean {
  const wanted = normalizeProviderIdForAuth(providerId);
  return (
    isVoiceOnlyProvider(wanted) ||
    providersInStore(defaultReadStore()).includes(wanted) ||
    Object.keys(loadConfig().models?.providers ?? {}).some((key) => normalizeProviderIdForAuth(key) === wanted)
  );
}

function defaultEnableProvider(providerId: string): boolean {
  return switchProvider({
    id: providerId,
    enabled: true,
    source: "operator",
    connected: () => defaultIsConnectedWithoutRow(providerId),
  });
}

function defaultDisableProvider(providerId: string): boolean {
  return switchProvider({
    id: providerId,
    enabled: false,
    source: "operator",
    connected: () => true,
  });
}

async function defaultEnableAccount(profileId: string): Promise<boolean> {
  return await clearOperatorDisable({ profileId, agentDir: resolvePlayerOneCodingAgentDir() });
}

function defaultAfterEnabled(params: {
  providerId: string;
  profileId: string;
  enabledProvider: boolean;
  enabledAccount: boolean;
  beforeProviderAccounts: Array<{ profileId: string; wasRoutableForChat: boolean }>;
  wasAccountRoutableForChat: boolean;
}): void {
  if (params.enabledProvider) {
    pruneDiscoveredRowsToLiveRouters();
    emitCatalogChanged("providers.setEnabled");
    for (const account of params.beforeProviderAccounts) {
      afterChatUseMayHaveStarted(account);
    }
  }
  if (params.enabledAccount) {
    invalidateProviderUsageSummaryCache({ profileId: params.profileId });
    emitCatalogChanged("providers.clearAccountDisabled");
    afterChatUseMayHaveStarted({
      profileId: params.profileId,
      wasRoutableForChat: params.wasAccountRoutableForChat,
    });
  }
}

/**
 * Raise a non-blocking approval card to turn a switched-off provider and/or turned-off
 * account back on after an agent saved a new key or sign-in.
 */
export async function askOperatorToTurnOnAfterConnect(
  target: TurnOnAfterConnectTarget,
  ctx: TurnOnAfterConnectContext,
  deps: TurnOnAfterConnectDeps = {},
): Promise<TurnOnAfterConnectResult> {
  const readStore = deps.readStore ?? defaultReadStore;
  const readProviderRows = deps.providerRows ?? providerRowsOf;
  const readDiscoveredModels = deps.readDiscoveredModels ?? getDiscoveredModels;
  const readConfiguredModels = deps.readConfiguredModels ?? defaultReadConfiguredModels;
  const readAutomaticHarnesses = deps.readAutomaticHarnesses ?? defaultReadAutomaticHarnesses;
  const readSwitchedOffProviders = deps.readSwitchedOffProviders ?? readSwitchedOffProviderIds;
  const timeZone = deps.timeZone ?? defaultOperatorTimeZone();
  const enableProvider = deps.enableProvider ?? defaultEnableProvider;
  const disableProvider = deps.disableProvider ?? defaultDisableProvider;
  const enableAccount = deps.enableAccount ?? defaultEnableAccount;
  const afterEnabled = deps.afterEnabled ?? defaultAfterEnabled;
  const now = deps.now ?? Date.now;
  const useLockedStoreApply = !deps.readStore && !deps.enableAccount;

  const store = readStore();
  const initialRows = readProviderRows(target.providerId);
  const providerName = providerPageName(target.providerId);
  const aliasProviderIds = target.providerStayedOff
    ? initialRows
        .map((row) => row.id)
        .filter((id) => id.toLowerCase() !== target.providerId.toLowerCase())
        .toSorted()
    : [];
  const operatorAccountName = store.profiles[target.profileId]
    ? distinctAccountName(store, target.profileId)
    : target.profileId;
  const agentAccountName = ctx.sandboxed === true ? sandboxedAccountRef(target.profileId) : operatorAccountName;
  const savedWhat = target.savedKind === "sign_in" ? "sign-in" : "key";

  const asAsked = captureTurnOnAsAsked({
    store,
    rows: initialRows,
    target,
    now: now(),
    readDiscoveredModels,
    readConfiguredModels,
    readAutomaticHarnesses,
    readSwitchedOffProviders,
    timeZone,
  });
  const operatorWords: TurnOnCardWords = {
    providerName,
    accountName: operatorAccountName,
    providerStayedOff: target.providerStayedOff,
    accountStayedOff: target.accountStayedOff,
    savedKind: target.savedKind,
    billing: asAsked.billing,
    endsFreeTrial: asAsked.endsFreeTrial,
    ...(aliasProviderIds.length > 0 ? { aliasProviderIds } : {}),
  };
  const agentLine =
    ctx.sandboxed === true
      ? turnOnAfterConnectCardLine({
          providerName,
          accountName: agentAccountName,
          providerStayedOff: target.providerStayedOff,
          accountStayedOff: target.accountStayedOff,
          savedKind: target.savedKind,
          endsFreeTrial: asAsked.endsFreeTrial,
        })
      : undefined;

  const agentWords = targetWords({
    providerName,
    accountName: agentAccountName,
    providerStayedOff: target.providerStayedOff,
    accountStayedOff: target.accountStayedOff,
  });

  const sessionKey = ctx.sessionKey.trim();
  if (!sessionKey) {
    return {
      ok: false,
      error: "no_session",
      note: `The ${savedWhat} was saved, but ${agentWords.subject} stayed off and no approval card could be raised because this call has no chat to ask the operator in. The operator can turn ${agentWords.pronoun} back on in Admin → Accounts & Pools (${PROVIDERS_PAGE}).`,
    };
  }

  const onAnswer = async (answer: "yes" | "no" | "expired"): Promise<TakeOnCardAnswerNote> => {
    const said = {
      yes: "The operator said yes on the card",
      no: "The operator said no on the card",
      expired: "The operator did not answer the card in time",
    }[answer];
    const stateNow = () =>
      readTurnOnState({
        target,
        offWhenAsked: initialRows.filter((row) => !row.enabled).map((row) => row.id),
        readRows: () => (deps.providerRows ?? readProviderRowsStrict)(target.providerId),
        readStore: deps.readStore ?? readAccountsStrict,
        hasAccounts: (current) => profileIdsAffectedByProvider(current, target.providerId).length > 0,
        now: now(),
      });
    /** What to say where it isn't simply off, or undefined where it is. */
    const unlessOff = (state: TurnOnStateNow): TakeOnCardAnswerNote | undefined => {
      const { subject, verbIs, pronoun } = agentWords;
      const event = answer === "yes" ? "failed" : answer === "no" ? "denied" : "expired";
      switch (state.is) {
        case "off":
          return undefined;
        case "gone":
          return { event, ...notTurnedOn("missing"), text: `${said}, but ${subject} ${verbIs} no longer connected.` };
        case "unknown":
          return {
            event,
            turnOnOutcome: "unknown",
            text: `${said}. Whether ${subject} ${verbIs} on could not be confirmed. Check action=list before going on.`,
          };
        case "on": {
          const stillOff = !accountUsableInArc(state.store, target.profileId);
          return {
            event: answer === "yes" ? "completed" : event,
            turnOnOutcome: stillOff ? "on_account_still_off" : "already_on",
            text: `${said}, and ${subject} ${verbIs} on: somebody turned ${pronoun} on while the card waited.${
              stillOff
                ? ` Account "${agentAccountName}" is still switched off under "Use in Arc" in Admin → Accounts & Pools.`
                : ""
            }`,
          };
        }
      }
    };

    if (answer !== "yes") {
      const other = unlessOff(stateNow());
      if (other) {
        return other;
      }
    }
    if (answer === "no") {
      return {
        event: "denied",
        text: `The operator said no on the card, so ${agentWords.subject} ${agentWords.verbStays} off. The saved ${savedWhat} was kept.`,
        turnOnOutcome: "kept_off",
      };
    }
    if (answer === "expired") {
      return {
        event: "expired",
        text: `The operator did not answer the card in time, so ${agentWords.subject} ${agentWords.verbStays} off. The saved ${savedWhat} was kept.`,
        turnOnOutcome: "expired",
      };
    }

    const beforeProviderAccounts = target.providerStayedOff ? ownChatAccountsOfProvider(target.providerId) : [];
    const wasAccountRoutableForChat = target.accountStayedOff ? isRoutableOwnChatAccountNow(target.profileId) : false;

    let enabledProvider = false;
    let enabledAccount = false;
    let finalStore: AuthProfileStore | undefined;
    let refusal: TurnOnRefusal | null = null;
    // Whether an undo held is read from the stores afterwards, never taken from its answer.
    const undoProvider = () => {
      try {
        disableProvider(target.providerId);
      } catch {
        // `stateNow` below sees that it is still on.
      }
      enabledProvider = false;
    };
    /** False when it couldn't be switched on. A switch that broke off halfway is undone. */
    const switchProviderOn = (): boolean => {
      try {
        enabledProvider = enableProvider(target.providerId);
      } catch {
        undoProvider();
      }
      return enabledProvider;
    };

    if (useLockedStoreApply) {
      let updatedStore: AuthProfileStore | null;
      try {
        updatedStore = await updateAuthProfileStoreWithLock({
          agentDir: resolvePlayerOneCodingAgentDir(),
          updater: (lockedStore) => {
            const currentRows = readProviderRows(target.providerId);
            const verdict = checkAsAskedStillMatches({
              asked: asAsked,
              currentStore: lockedStore,
              currentRows,
              target,
              now: now(),
              readDiscoveredModels,
              readConfiguredModels,
              readAutomaticHarnesses,
              readSwitchedOffProviders,
              timeZone,
            });
            if (verdict !== "ok") {
              refusal = verdict;
              return false;
            }
            if (target.providerStayedOff) {
              if (!switchProviderOn()) {
                refusal = "enable_provider_failed";
                return false;
              }
            }
            if (target.accountStayedOff) {
              if (!lockedStore.operatorDisabled || !(target.profileId in lockedStore.operatorDisabled)) {
                refusal = "enable_account_failed";
                if (enabledProvider) {
                  undoProvider();
                }
                return false;
              }
              delete lockedStore.operatorDisabled[target.profileId];
              if (Object.keys(lockedStore.operatorDisabled).length === 0) {
                lockedStore.operatorDisabled = undefined;
              }
              enabledAccount = true;
              return true;
            }
            return false;
          },
        });
      } catch (error) {
        if (enabledProvider) {
          undoProvider();
        }
        throw error;
      }
      if (updatedStore === null && refusal === null) {
        if (enabledProvider) {
          undoProvider();
        }
        enabledAccount = false;
        refusal = target.accountStayedOff ? "enable_account_failed" : "enable_provider_failed";
      } else if (updatedStore !== null) {
        finalStore = updatedStore;
      }
    } else {
      const currentStore = readStore();
      const currentRows = readProviderRows(target.providerId);
      const verdict = checkAsAskedStillMatches({
        asked: asAsked,
        currentStore,
        currentRows,
        target,
        now: now(),
        readDiscoveredModels,
        readConfiguredModels,
        readAutomaticHarnesses,
        readSwitchedOffProviders,
        timeZone,
      });
      if (verdict !== "ok") {
        refusal = verdict;
      } else {
        if (target.providerStayedOff && !switchProviderOn()) {
          refusal = "enable_provider_failed";
        } else if (target.accountStayedOff) {
          try {
            enabledAccount = await enableAccount(target.profileId);
          } catch {
            enabledAccount = false;
          }
          if (!enabledAccount) {
            refusal = "enable_account_failed";
            if (enabledProvider) {
              undoProvider();
            }
          }
        }
        if (refusal === null) {
          finalStore = currentStore;
        }
      }
    }

    if (refusal !== null && refusal !== "missing") {
      const state = stateNow();
      if (state.is === "on" && (refusal === "enable_provider_failed" || refusal === "enable_account_failed")) {
        // The write is there although it was reported as failed, or its undo didn't hold: what the operator asked for.
        refusal = null;
        enabledProvider = target.providerStayedOff;
        enabledAccount = target.accountStayedOff;
        finalStore = state.store;
      } else {
        const other = unlessOff(state);
        if (other) {
          return other;
        }
      }
    }

    if (refusal === "missing") {
      return {
        event: "failed",
        ...notTurnedOn("missing"),
        text: `The operator said yes on the card, but ${agentWords.subject} ${agentWords.verbIs} no longer connected, so nothing was changed.`,
      };
    }
    if (refusal === "billing_expanded") {
      return {
        event: "failed",
        ...notTurnedOn("billing_expanded"),
        text: `The operator said yes on the card, but what can bill on ${agentWords.subject} changed since you asked, so ${agentWords.pronoun === "them" ? "they stayed" : "it stayed"} off. Check action=list before asking again.`,
      };
    }
    if (refusal === "changed") {
      return {
        event: "failed",
        ...notTurnedOn("changed"),
        text: `The operator said yes on the card, but ${agentWords.subject} changed since you asked, so ${agentWords.pronoun === "them" ? "they stayed" : "it stayed"} off. Check action=list before asking again.`,
      };
    }
    if (refusal === "enable_provider_failed") {
      return {
        event: "failed",
        ...notTurnedOn("enable_provider_failed"),
        text: `The operator said yes on the card, but provider "${providerName}" could not be turned back on. Nothing was changed.`,
      };
    }
    if (refusal === "enable_account_failed") {
      return {
        event: "failed",
        ...notTurnedOn("enable_account_failed"),
        text: `The operator said yes on the card, but account "${agentAccountName}" could not be turned back on. Nothing was changed.`,
      };
    }

    afterEnabled({
      providerId: target.providerId,
      profileId: target.profileId,
      enabledProvider,
      enabledAccount,
      beforeProviderAccounts,
      wasAccountRoutableForChat,
    });

    log.info(
      `evt=provider-turn-on-approved-by-card agent=${ctx.agentId} session=${sessionKey} provider=${target.providerId} profile=${target.profileId} enabledProvider=${enabledProvider} enabledAccount=${enabledAccount}`,
    );

    const stillOffInArc = Boolean(finalStore && !accountUsableInArc(finalStore, target.profileId));
    if (stillOffInArc) {
      const stillOffText =
        target.providerStayedOff && target.accountStayedOff
          ? `The operator said yes on the card, provider "${providerName}" is back on and account "${agentAccountName}" is no longer turned off, but this account is still switched off under "Use in Arc" in Admin → Accounts & Pools.`
          : target.accountStayedOff
            ? `The operator said yes on the card, and account "${agentAccountName}" is no longer turned off, but it is still switched off under "Use in Arc" in Admin → Accounts & Pools.`
            : `The operator said yes on the card, and provider "${providerName}" is back on, but account "${agentAccountName}" is still switched off under "Use in Arc" in Admin → Accounts & Pools.`;
      return {
        event: "completed",
        text: stillOffText,
        turnOnOutcome: "on_account_still_off",
      };
    }

    // The yes turned it on and nothing more: its plan question is asked now, and until then no use of it starts.
    const next =
      finalStore && planQuestionOpen(finalStore, target.profileId)
        ? "Nothing of the account is used by itself until they answer about its plan: call providers(action=use_for, profileId) now, which asks them on a card in this chat."
        : "Continue the task.";
    return {
      event: "completed",
      text: `The operator said yes on the card, and ${agentWords.subject} ${agentWords.verbIs} back on. ${next}`,
      turnOnOutcome: "turned_on",
    };
  };

  const raised = await raiseTakeOnCardPending(
    {
      line: turnOnAfterConnectCardLine(operatorWords),
      turnOn: turnOnCardFacts(target.providerId, operatorWords),
      ...(agentLine !== undefined ? { agentLine } : {}),
      turn: ctx.operatorDeviceTurn ?? {
        sessionKey,
        agentId: ctx.agentId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
      },
      agentId: ctx.agentId,
      operatorOnly: true,
    },
    onAnswer,
    deps.card ?? {},
  );

  if (!raised.ok) {
    const why =
      raised.error === "busy"
        ? "another card from this session is already waiting for the operator's answer"
        : raised.error === "not_kept"
          ? "the card could not be saved"
          : "this call has no chat to ask the operator in";
    return {
      ok: false,
      error: raised.error,
      note: `The ${savedWhat} was saved, but ${agentWords.subject} stayed off and no approval card could be raised because ${why}. The operator can turn ${agentWords.pronoun} back on in Admin → Accounts & Pools (${PROVIDERS_PAGE}).`,
    };
  }

  return {
    ok: true,
    approvalId: raised.approvalId,
    note:
      `The ${savedWhat} was saved, and ${agentWords.subject} stayed off. ` +
      `I asked the operator on a card to turn ${agentWords.pronoun} back on; nothing turns on until they say yes. ` +
      "Carry on with the rest of your work: you will be told in this chat when they answer.",
  };
}
