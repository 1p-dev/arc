/**
 * Gateway contract and live state for the signed `updates.1p.dev/latest.json`
 * feed (`updates.*` RPCs and `updates.status.changed` event).
 *
 * Every wire shape and error code from the runtime sits in this one file so a
 * contract change updates a single place. Every read is gated on the runtime
 * advertising `updates.status` in `hello-ok` `features.methods`: an older
 * runtime without these methods triggers zero RPC calls and logs nothing.
 *
 * Mutations (`setPolicy`, `dismissChoicePrompt`, `checkNow`, `applyModels`)
 * never apply optimistic state: the UI reflects only the snapshot returned by
 * the runtime or pushed over `updates.status.changed`, so a choice or apply
 * that could not be saved never looks saved.
 */

import { useCallback, useEffect, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useFeatures, useGateway } from "@/gateway/hooks";
import { GatewayRequestError, type GatewayNoAnswerReason } from "@/gateway/requestError";
import type { ResponseFrame } from "@/gateway/types";

export const UPDATES_STATUS_METHOD = "updates.status" as const;
export const UPDATES_SET_POLICY_METHOD = "updates.setPolicy" as const;
export const UPDATES_DISMISS_CHOICE_PROMPT_METHOD = "updates.dismissChoicePrompt" as const;
export const UPDATES_CHECK_NOW_METHOD = "updates.checkNow" as const;
export const UPDATES_PREVIEW_MODELS_METHOD = "updates.previewModels" as const;
export const UPDATES_APPLY_MODELS_METHOD = "updates.applyModels" as const;
export const UPDATES_STATUS_CHANGED_EVENT = "updates.status.changed" as const;

/**
 * Per-call browser request deadlines for update RPCs that perform sequential
 * outbound HTTP fetches on the runtime (default `GatewayClient.request` is 30 s).
 *
 * Runtime fetch bounds:
 * - `runtime/src/updates/latest-feed.ts`: `FEED_FETCH_TIMEOUT_MS = 20_000`
 *   (line 60); `fetchFeedResource` (line 667) runs an initial fetch and up to
 *   one allowlisted redirect, so up to 40 s per resource.
 * - `runtime/src/catalog/catalogue-refresh.ts`: `FETCH_TIMEOUT_MS = 20_000`
 *   (lines 60, 201, 217); `checkForCatalogueUpdate` (line 295) fetches
 *   `models/index.json`, `.sig`, and each changed provider file sequentially.
 * - `updates.checkNow` (`update-coordinator.ts:882,926,765,644`):
 *   fetches `latest.json`, `.sig`, `arc-version.json` (up to 120 s with redirects),
 *   plus `checkForCatalogueUpdate` when `models === "auto"`.
 * - `updates.previewModels` (`models-preview.ts:322,344,398`):
 *   fetches `models/index.json`, `.sig`, and each changed provider file sequentially.
 * - `updates.applyModels` (`update-coordinator.ts:1142,644`): fetches
 *   `models/index.json`, `.sig`, and each changed provider file sequentially,
 *   then writes and reloads the catalogue.
 */
export const UPDATES_CHECK_NOW_TIMEOUT_MS = 240_000;
export const UPDATES_PREVIEW_MODELS_TIMEOUT_MS = 240_000;
export const UPDATES_APPLY_MODELS_TIMEOUT_MS = 240_000;

export type UpdatesInstallKind = "hosted" | "compose" | "source" | "package";
export type UpdateChoiceMode = "auto" | "notify" | "off";
export type ArcEffectiveMode = "platform" | "auto" | "notify" | "off";
export type UpdatesErrorKind = "network" | "signature" | "invalid";
export type ModelsSource = "bundled" | "cache";

export interface PendingArcInfo {
  version: string;
  releasedAt: string;
  summary: string;
  releaseNotesUrl: string | null;
  minDockerEngine: string | null;
  minDockerCompose: string | null;
  requiresManualUpgrade: boolean;
  manualReason: string | null;
  url: string;
  sha256: string;
}

export interface PendingModelsInfo {
  revision: number;
  publishedAt: string;
  url: string;
  sha256: string;
  summary: string | null;
}

export interface UpdatesPolicySnapshot {
  arc: ArcEffectiveMode;
  models: UpdateChoiceMode;
  configuredArc: UpdateChoiceMode | null;
  configuredModels: UpdateChoiceMode | null;
  choiceSetAt: string | null;
  modelsLockedByEnv: boolean;
  pollingEnabled: boolean;
}

export interface UpdatesHelperSnapshot {
  installed: boolean;
  status: "not_installed" | "active" | "paused_rollback";
  lastRunAt: string | null;
  rollback: unknown;
}

export interface UpdatesStatusSnapshot {
  installKind: UpdatesInstallKind | null;
  isHosted: boolean;
  currentArcVersion: string;
  currentModelsDate: string | null;
  currentModelsSource: ModelsSource;
  currentModelsRevision: number;
  policy: UpdatesPolicySnapshot;
  needsChoice: boolean;
  showChoiceNotice: boolean;
  choicePromptDismissedCount: number;
  choicePromptHiddenUntil: string | null;
  checking: boolean;
  applyingModels: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastErrorKind: UpdatesErrorKind | null;
  pendingArc: PendingArcInfo | null;
  pendingModels: PendingModelsInfo | null;
  helper: UpdatesHelperSnapshot;
}

export interface SetUpdatePolicyParams {
  arc?: UpdateChoiceMode;
  models?: UpdateChoiceMode;
  keepBothOff?: boolean;
}

export interface ModelsPreviewAddedItem {
  provider: string;
  id: string;
  name: string;
  releasedAt: string | null;
  tagline: string | null;
  hasAccount: boolean;
}

export interface ModelsPreviewUpdatedItem {
  provider: string;
  id: string;
  name: string;
  changes: string[];
  hasAccount: boolean;
}

export interface ModelsPreviewRetiredItem {
  provider: string;
  id: string;
  name: string;
  hasAccount: boolean;
  successorId: string | null;
  successorName: string | null;
  sameAccountOnly: true;
  costsMore: boolean;
  stopsIfUnavailableOnAccount: true;
}

export interface ModelsPreviewNewsItem {
  revision: number;
  text: string;
}

export interface ModelsPreviewResult {
  upToDate: boolean;
  currentModelsDate: string | null;
  availableModelsDate: string | null;
  currentRevision: number;
  availableRevision: number;
  summary: string | null;
  added: ModelsPreviewAddedItem[];
  updated: ModelsPreviewUpdatedItem[];
  retired: ModelsPreviewRetiredItem[];
  news: ModelsPreviewNewsItem[];
}

export interface ApplyModelsResponse {
  applied: boolean;
  revision: number;
  previousRevision: number;
  changedProviders: string[];
  status: UpdatesStatusSnapshot;
}

export type UpdatesCallErrorCode =
  | "owner_only"
  | "choice_required"
  | "hosted_managed"
  | "env_disabled"
  | "models_disabled"
  | "no_pending_update"
  | "network"
  | "signature"
  | "invalid"
  | "not_connected"
  | "connection_lost"
  | "timeout"
  | "unknown";

/**
 * Flat result shape (not a discriminated union): `ui/` compiles with
 * `strictNullChecks: false`, where `if (!result.ok)` does not narrow a union.
 */
export interface UpdatesCallResult<T> {
  ok: boolean;
  data?: T;
  code?: UpdatesCallErrorCode;
  message?: string;
}

// ── Defensive wire parsers ───────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asChoiceMode(value: unknown): UpdateChoiceMode | null {
  return value === "auto" || value === "notify" || value === "off" ? value : null;
}

function asArcMode(value: unknown): ArcEffectiveMode | null {
  return value === "platform" || value === "auto" || value === "notify" || value === "off" ? value : null;
}

function asErrorKind(value: unknown): UpdatesErrorKind | null {
  return value === "network" || value === "signature" || value === "invalid" ? value : null;
}

function asInstallKind(value: unknown): UpdatesInstallKind | null {
  return value === "hosted" || value === "compose" || value === "source" || value === "package"
    ? value
    : null;
}

function asModelsSource(value: unknown): ModelsSource | null {
  return value === "bundled" || value === "cache" ? value : null;
}

/** Exact semver accepted for signed Arc releases (matches `latest-feed.ts` and `deploy/upgrade.sh`). */
export const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function parsePendingArc(raw: unknown): PendingArcInfo | null {
  if (!isRecord(raw)) return null;
  const version = asNonEmptyString(raw.version)?.trim() ?? null;
  const releasedAt = asString(raw.releasedAt) ?? "";
  const summary = asString(raw.summary) ?? "";
  const url = asString(raw.url) ?? "";
  const sha256 = asString(raw.sha256) ?? "";
  if (!version || !EXACT_SEMVER_RE.test(version)) return null;
  return {
    version,
    releasedAt,
    summary,
    releaseNotesUrl: asNonEmptyString(raw.releaseNotesUrl),
    minDockerEngine: asNonEmptyString(raw.minDockerEngine),
    minDockerCompose: asNonEmptyString(raw.minDockerCompose),
    requiresManualUpgrade: raw.requiresManualUpgrade === true,
    manualReason: asNonEmptyString(raw.manualReason),
    url,
    sha256,
  };
}

function parsePendingModels(raw: unknown): PendingModelsInfo | null {
  if (!isRecord(raw)) return null;
  const revision = asFiniteNumber(raw.revision);
  const publishedAt = asString(raw.publishedAt);
  if (revision === null || publishedAt === null) return null;
  return {
    revision,
    publishedAt,
    url: asString(raw.url) ?? "",
    sha256: asString(raw.sha256) ?? "",
    summary: asNonEmptyString(raw.summary),
  };
}

export function parseUpdatesStatusSnapshot(raw: unknown): UpdatesStatusSnapshot | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.isHosted !== "boolean") return null;
  const currentArcVersion = asNonEmptyString(raw.currentArcVersion);
  const currentModelsSource = asModelsSource(raw.currentModelsSource);
  const currentModelsRevision = asFiniteNumber(raw.currentModelsRevision);
  if (!currentArcVersion || !currentModelsSource || currentModelsRevision === null) return null;

  if (!isRecord(raw.policy)) return null;
  const arc = asArcMode(raw.policy.arc);
  const models = asChoiceMode(raw.policy.models);
  if (!arc || !models) return null;

  const helperRaw = isRecord(raw.helper) ? raw.helper : null;
  const helperStatus =
    helperRaw?.status === "active" || helperRaw?.status === "paused_rollback"
      ? helperRaw.status
      : "not_installed";

  return {
    installKind: asInstallKind(raw.installKind),
    isHosted: raw.isHosted,
    currentArcVersion,
    currentModelsDate: asNonEmptyString(raw.currentModelsDate),
    currentModelsSource,
    currentModelsRevision,
    policy: {
      arc,
      models,
      configuredArc: asChoiceMode(raw.policy.configuredArc),
      configuredModels: asChoiceMode(raw.policy.configuredModels),
      choiceSetAt: asNonEmptyString(raw.policy.choiceSetAt),
      modelsLockedByEnv: raw.policy.modelsLockedByEnv === true,
      pollingEnabled: raw.policy.pollingEnabled === true,
    },
    needsChoice: raw.needsChoice === true,
    showChoiceNotice: raw.showChoiceNotice === true,
    choicePromptDismissedCount: Math.max(0, Math.trunc(asFiniteNumber(raw.choicePromptDismissedCount) ?? 0)),
    choicePromptHiddenUntil: asNonEmptyString(raw.choicePromptHiddenUntil),
    checking: raw.checking === true,
    applyingModels: raw.applyingModels === true,
    lastCheckedAt: asNonEmptyString(raw.lastCheckedAt),
    lastError: asNonEmptyString(raw.lastError),
    lastErrorKind: asErrorKind(raw.lastErrorKind),
    pendingArc: parsePendingArc(raw.pendingArc),
    pendingModels: parsePendingModels(raw.pendingModels),
    helper: {
      installed: helperRaw?.installed === true,
      status: helperStatus,
      lastRunAt: asNonEmptyString(helperRaw?.lastRunAt),
      rollback: helperRaw?.rollback ?? null,
    },
  };
}

export function parseUpdatesStatusEnvelope(raw: unknown): UpdatesStatusSnapshot | null {
  if (!isRecord(raw)) return null;
  return parseUpdatesStatusSnapshot(raw.status);
}

export function parseModelsPreviewResult(raw: unknown): ModelsPreviewResult | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.upToDate !== "boolean") return null;
  const currentRevision = asFiniteNumber(raw.currentRevision);
  const availableRevision = asFiniteNumber(raw.availableRevision);
  if (currentRevision === null || availableRevision === null) return null;

  const added: ModelsPreviewAddedItem[] = [];
  if (Array.isArray(raw.added)) {
    for (const entry of raw.added) {
      if (!isRecord(entry)) continue;
      const provider = asNonEmptyString(entry.provider);
      const id = asNonEmptyString(entry.id);
      const name = asNonEmptyString(entry.name);
      if (!provider || !id || !name) continue;
      added.push({
        provider,
        id,
        name,
        releasedAt: asNonEmptyString(entry.releasedAt),
        tagline: asNonEmptyString(entry.tagline),
        hasAccount: entry.hasAccount === true,
      });
    }
  }

  const updated: ModelsPreviewUpdatedItem[] = [];
  if (Array.isArray(raw.updated)) {
    for (const entry of raw.updated) {
      if (!isRecord(entry)) continue;
      const provider = asNonEmptyString(entry.provider);
      const id = asNonEmptyString(entry.id);
      const name = asNonEmptyString(entry.name);
      if (!provider || !id || !name) continue;
      const changes = Array.isArray(entry.changes)
        ? entry.changes.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      updated.push({
        provider,
        id,
        name,
        changes,
        hasAccount: entry.hasAccount === true,
      });
    }
  }

  const retired: ModelsPreviewRetiredItem[] = [];
  if (Array.isArray(raw.retired)) {
    for (const entry of raw.retired) {
      if (!isRecord(entry)) continue;
      const provider = asNonEmptyString(entry.provider);
      const id = asNonEmptyString(entry.id);
      const name = asNonEmptyString(entry.name);
      if (!provider || !id || !name) continue;
      retired.push({
        provider,
        id,
        name,
        hasAccount: entry.hasAccount === true,
        successorId: asNonEmptyString(entry.successorId),
        successorName: asNonEmptyString(entry.successorName),
        sameAccountOnly: true,
        costsMore: entry.costsMore === true,
        stopsIfUnavailableOnAccount: true,
      });
    }
  }

  const news: ModelsPreviewNewsItem[] = [];
  if (Array.isArray(raw.news)) {
    for (const entry of raw.news) {
      if (!isRecord(entry)) continue;
      const revision = asFiniteNumber(entry.revision);
      const text = asNonEmptyString(entry.text);
      if (revision === null || !text) continue;
      news.push({ revision, text });
    }
  }

  return {
    upToDate: raw.upToDate,
    currentModelsDate: asNonEmptyString(raw.currentModelsDate),
    availableModelsDate: asNonEmptyString(raw.availableModelsDate),
    currentRevision,
    availableRevision,
    summary: asNonEmptyString(raw.summary),
    added,
    updated,
    retired,
    news,
  };
}

export function parseApplyModelsResponse(raw: unknown): ApplyModelsResponse | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.applied !== "boolean") return null;
  const revision = asFiniteNumber(raw.revision);
  const previousRevision = asFiniteNumber(raw.previousRevision);
  const status = parseUpdatesStatusSnapshot(raw.status);
  if (revision === null || previousRevision === null || !status) return null;
  const changedProviders = Array.isArray(raw.changedProviders)
    ? raw.changedProviders.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  return {
    applied: raw.applied,
    revision,
    previousRevision,
    changedProviders,
    status,
  };
}

// ── Error classification and human wording ───────────────────────────────────

type ActionContext = "save" | "dismiss" | "check" | "preview" | "apply";

function readDetailsCode(error: ResponseFrame["error"]): UpdatesCallErrorCode | null {
  const details = error?.details as { code?: unknown; kind?: unknown } | undefined;
  const token = typeof details?.code === "string" ? details.code : typeof details?.kind === "string" ? details.kind : null;
  switch (token) {
    case "owner_only":
    case "choice_required":
    case "hosted_managed":
    case "env_disabled":
    case "models_disabled":
    case "no_pending_update":
    case "network":
    case "signature":
    case "invalid":
      return token;
    default:
      return null;
  }
}

export function classifyUpdatesError(
  error: ResponseFrame["error"] | undefined,
  context: ActionContext,
): { code: UpdatesCallErrorCode; message: string } {
  const detailCode = readDetailsCode(error);
  if (detailCode === "owner_only") {
    const messages: Record<ActionContext, string> = {
      save: "Only the installation owner can change update settings. Your choice was not saved.",
      dismiss: "Only the installation owner can hide this notice.",
      check: "Only the installation owner can check for updates.",
      preview: "Only the installation owner can review model list updates.",
      apply: "Only the installation owner can apply model list updates.",
    };
    return { code: "owner_only", message: messages[context] };
  }
  if (detailCode === "choice_required") {
    return {
      code: "choice_required",
      message: "Choose your update settings first.",
    };
  }
  if (detailCode === "hosted_managed") {
    return {
      code: "hosted_managed",
      message: "Hosted installation updates are managed by your hosting platform.",
    };
  }
  if (detailCode === "env_disabled") {
    return {
      code: "env_disabled",
      message: "Turned off by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in this installation's environment.",
    };
  }
  if (detailCode === "models_disabled") {
    return {
      code: "models_disabled",
      message: asNonEmptyString(error?.message) ?? "Model list updates are turned off in your update settings.",
    };
  }
  if (detailCode === "no_pending_update") {
    return {
      code: "no_pending_update",
      message: "No model list update is waiting to be applied.",
    };
  }
  if (detailCode === "signature" || detailCode === "invalid") {
    return {
      code: detailCode,
      message: "What was downloaded couldn't be verified. Nothing was changed.",
    };
  }
  if (detailCode === "network") {
    return {
      code: "network",
      message:
        context === "preview"
          ? "Could not reach updates.1p.dev or models.1p.dev to read the model list changes."
          : "Could not reach updates.1p.dev or models.1p.dev. Nothing was changed.",
    };
  }

  const rawMessage = asNonEmptyString(error?.message);
  if (error?.code === "UNAVAILABLE") {
    if (context === "save") {
      return {
        code: "network",
        message: "The runtime could not save your update settings. Your choice was not saved.",
      };
    }
    return {
      code: "network",
      message: rawMessage ?? "The runtime is currently unavailable. Try again in a moment.",
    };
  }

  if (rawMessage && rawMessage.startsWith("missing scope:")) {
    return {
      code: "owner_only",
      message:
        context === "save"
          ? "You don't have permission to change update settings. Your choice was not saved."
          : "You don't have permission for this action.",
    };
  }

  const fallbacks: Record<ActionContext, string> = {
    save: "Could not save your update settings. Your choice was not saved.",
    dismiss: "Could not hide this notice right now.",
    check: "Could not check for updates right now.",
    preview: "Could not load the model list changes right now.",
    apply: "Could not apply the model list update. Nothing was changed.",
  };
  return {
    code: "unknown",
    message: rawMessage ?? fallbacks[context],
  };
}

function readNoAnswerReason(caught: unknown): GatewayNoAnswerReason | null {
  if (caught instanceof GatewayRequestError) {
    return caught.reason;
  }
  if (isRecord(caught) && caught.name === "GatewayRequestError") {
    const reason = caught.reason;
    if (reason === "not_connected" || reason === "connection_lost" || reason === "timeout") {
      return reason;
    }
  }
  return null;
}

export function classifyThrownUpdatesError(
  caught: unknown,
  context: ActionContext,
): { code: UpdatesCallErrorCode; message: string } {
  const reason = readNoAnswerReason(caught);
  if (reason === "not_connected") {
    const messages: Record<ActionContext, string> = {
      save: "Not connected to the runtime. Your choice was not saved.",
      dismiss: "Not connected to the runtime. Could not hide this notice.",
      check: "Not connected to the runtime. Try again once reconnected.",
      preview: "Not connected to the runtime. Try again once reconnected.",
      apply: "Not connected to the runtime. Nothing was changed.",
    };
    return { code: "not_connected", message: messages[context] };
  }
  const code: UpdatesCallErrorCode = reason === "timeout" ? "timeout" : "connection_lost";
  if (context === "save") {
    return {
      code,
      message: "No answer from Arc. Your choice may have been saved. Check it here once Arc is connected again.",
    };
  }
  if (context === "apply") {
    return {
      code,
      message: "No answer from Arc. The model list may have been updated. Check it here once Arc is connected again.",
    };
  }
  return {
    code,
    message: "No answer from Arc. Try again in a moment.",
  };
}

// ── Shared per-gateway store (deduplicates Home/Admin reads and shares live updates) ─

interface StoreState {
  status: UpdatesStatusSnapshot | null;
  loading: boolean;
  readError: string | null;
}

interface GatewayUpdatesStore {
  state: StoreState;
  knownSupported: boolean | null;
  /** Monotonic generation bumped on every authoritative snapshot write or unsupported reset. */
  version: number;
  listeners: Set<() => void>;
  inFlightRead: Promise<void> | null;
  teardown: (() => void) | null;
  subscriberCount: number;
}

const stores = new WeakMap<object, GatewayUpdatesStore>();

function getStore(gw: GatewayClient): GatewayUpdatesStore {
  const key = gw as unknown as object;
  let store = stores.get(key);
  if (!store) {
    store = {
      state: { status: null, loading: false, readError: null },
      knownSupported: null,
      version: 0,
      listeners: new Set(),
      inFlightRead: null,
      teardown: null,
      subscriberCount: 0,
    };
    stores.set(key, store);
  }
  return store;
}

function notifyStore(store: GatewayUpdatesStore): void {
  for (const listener of store.listeners) {
    listener();
  }
}

function setStoreState(store: GatewayUpdatesStore, patch: Partial<StoreState>): void {
  store.state = { ...store.state, ...patch };
  notifyStore(store);
}

function applySnapshotToStore(gw: GatewayClient, snapshot: UpdatesStatusSnapshot): void {
  const store = getStore(gw);
  store.version += 1;
  store.inFlightRead = null;
  setStoreState(store, { status: snapshot, loading: false, readError: null });
}

function markStoreUnsupported(store: GatewayUpdatesStore): void {
  store.knownSupported = false;
  store.version += 1;
  store.inFlightRead = null;
  setStoreState(store, { status: null, loading: false, readError: null });
}

function fetchStoreStatus(gw: GatewayClient): Promise<void> {
  const store = getStore(gw);
  if (store.inFlightRead) return store.inFlightRead;
  const startVersion = store.version;
  setStoreState(store, { loading: store.state.status === null, readError: null });
  const run = (async () => {
    try {
      const reply = await gw.request(UPDATES_STATUS_METHOD, {});
      if (store.knownSupported === false || store.version !== startVersion) return;
      if (!reply.ok) {
        if (store.state.status === null) {
          setStoreState(store, {
            loading: false,
            readError: asNonEmptyString(reply.error?.message) ?? "Could not read update status.",
          });
        } else {
          setStoreState(store, { loading: false });
        }
        return;
      }
      const parsed = parseUpdatesStatusSnapshot(reply.payload);
      if (parsed) {
        store.version += 1;
        setStoreState(store, { status: parsed, loading: false, readError: null });
      } else if (store.state.status === null) {
        setStoreState(store, {
          loading: false,
          readError: "Could not read update status.",
        });
      } else {
        setStoreState(store, { loading: false });
      }
    } catch {
      if (store.knownSupported === false || store.version !== startVersion) return;
      if (store.state.status === null) {
        setStoreState(store, {
          loading: false,
          readError: "Connection to the runtime was lost. Update status could not be read.",
        });
      } else {
        setStoreState(store, { loading: false });
      }
    } finally {
      if (store.inFlightRead === run) {
        store.inFlightRead = null;
      }
    }
  })();
  store.inFlightRead = run;
  return run;
}

function attachStore(gw: GatewayClient): void {
  const store = getStore(gw);
  if (store.teardown) return;
  const unsubEvent =
    typeof gw.on === "function"
      ? gw.on(UPDATES_STATUS_CHANGED_EVENT, (payload: unknown) => {
          const next = parseUpdatesStatusEnvelope(payload);
          if (next) {
            store.version += 1;
            store.inFlightRead = null;
            setStoreState(store, { status: next, loading: false, readError: null });
          }
        })
      : () => {};
  const unsubStatus =
    typeof gw.onStatus === "function"
      ? gw.onStatus((connStatus) => {
          if (connStatus === "connected") {
            const gwFeatures = (gw as { features?: { methods?: string[] } | null }).features;
            if (gwFeatures != null && !gwFeatures.methods?.includes(UPDATES_STATUS_METHOD)) {
              markStoreUnsupported(store);
              return;
            }
            if (!gwFeatures?.methods?.includes(UPDATES_STATUS_METHOD)) {
              return;
            }
            void fetchStoreStatus(gw);
          }
        })
      : () => {};
  store.teardown = () => {
    unsubEvent();
    unsubStatus();
    store.teardown = null;
  };
}

/** Clears cached state for a mock gateway between tests that reuse one gateway instance. */
export function resetUpdatesStoreForTests(gw: GatewayClient): void {
  const key = gw as unknown as object;
  const existing = stores.get(key);
  if (existing) {
    existing.teardown?.();
    stores.delete(key);
  }
}

// ── Direct RPC helpers ───────────────────────────────────────────────────────

export async function setUpdatesPolicy(
  gw: GatewayClient,
  params: SetUpdatePolicyParams,
): Promise<UpdatesCallResult<UpdatesStatusSnapshot>> {
  try {
    const reply = await gw.request(UPDATES_SET_POLICY_METHOD, params as unknown as Record<string, unknown>);
    if (!reply.ok) {
      return { ok: false, ...classifyUpdatesError(reply.error, "save") };
    }
    const status = parseUpdatesStatusEnvelope(reply.payload);
    if (!status) {
      return {
        ok: false,
        code: "invalid",
        message: "The runtime returned an unexpected answer. Your choice may have been saved. Check it here once Arc refreshes.",
      };
    }
    applySnapshotToStore(gw, status);
    return { ok: true, data: status };
  } catch (caught) {
    return { ok: false, ...classifyThrownUpdatesError(caught, "save") };
  }
}

export async function dismissUpdatesChoicePrompt(
  gw: GatewayClient,
): Promise<UpdatesCallResult<UpdatesStatusSnapshot>> {
  try {
    const reply = await gw.request(UPDATES_DISMISS_CHOICE_PROMPT_METHOD, {});
    if (!reply.ok) {
      return { ok: false, ...classifyUpdatesError(reply.error, "dismiss") };
    }
    const status = parseUpdatesStatusEnvelope(reply.payload);
    if (!status) {
      return { ok: false, code: "invalid", message: "The runtime returned an unexpected answer. Try again in a moment." };
    }
    applySnapshotToStore(gw, status);
    return { ok: true, data: status };
  } catch (caught) {
    return { ok: false, ...classifyThrownUpdatesError(caught, "dismiss") };
  }
}

export async function checkUpdatesNow(
  gw: GatewayClient,
): Promise<UpdatesCallResult<UpdatesStatusSnapshot>> {
  try {
    const reply = await gw.request(UPDATES_CHECK_NOW_METHOD, {}, { timeoutMs: UPDATES_CHECK_NOW_TIMEOUT_MS });
    if (!reply.ok) {
      return { ok: false, ...classifyUpdatesError(reply.error, "check") };
    }
    const status = parseUpdatesStatusEnvelope(reply.payload);
    if (!status) {
      return { ok: false, code: "invalid", message: "The runtime returned an unexpected answer. Try again in a moment." };
    }
    applySnapshotToStore(gw, status);
    return { ok: true, data: status };
  } catch (caught) {
    return { ok: false, ...classifyThrownUpdatesError(caught, "check") };
  }
}

export async function previewPendingModelsUpdate(
  gw: GatewayClient,
): Promise<UpdatesCallResult<ModelsPreviewResult>> {
  try {
    const reply = await gw.request(UPDATES_PREVIEW_MODELS_METHOD, {}, { timeoutMs: UPDATES_PREVIEW_MODELS_TIMEOUT_MS });
    if (!reply.ok) {
      return { ok: false, ...classifyUpdatesError(reply.error, "preview") };
    }
    const preview = parseModelsPreviewResult(reply.payload);
    if (!preview) {
      return { ok: false, code: "invalid", message: "The runtime returned an unexpected answer. Try again in a moment." };
    }
    return { ok: true, data: preview };
  } catch (caught) {
    return { ok: false, ...classifyThrownUpdatesError(caught, "preview") };
  }
}

export async function applyPendingModelsUpdate(
  gw: GatewayClient,
): Promise<UpdatesCallResult<ApplyModelsResponse>> {
  try {
    const reply = await gw.request(UPDATES_APPLY_MODELS_METHOD, {}, { timeoutMs: UPDATES_APPLY_MODELS_TIMEOUT_MS });
    if (!reply.ok) {
      return { ok: false, ...classifyUpdatesError(reply.error, "apply") };
    }
    const parsed = parseApplyModelsResponse(reply.payload);
    if (!parsed) {
      return {
        ok: false,
        code: "invalid",
        message: "The runtime returned an unexpected answer. The model list may have been updated. Check it here once Arc refreshes.",
      };
    }
    applySnapshotToStore(gw, parsed.status);
    return { ok: true, data: parsed };
  } catch (caught) {
    return { ok: false, ...classifyThrownUpdatesError(caught, "apply") };
  }
}

// ── React hook ───────────────────────────────────────────────────────────────

export function useUpdatesStatus(): {
  supported: boolean;
  status: UpdatesStatusSnapshot | null;
  loading: boolean;
  readError: string | null;
  reload: () => Promise<void>;
  setPolicy: (params: SetUpdatePolicyParams) => Promise<UpdatesCallResult<UpdatesStatusSnapshot>>;
  dismissChoicePrompt: () => Promise<UpdatesCallResult<UpdatesStatusSnapshot>>;
  checkNow: () => Promise<UpdatesCallResult<UpdatesStatusSnapshot>>;
  previewModels: () => Promise<UpdatesCallResult<ModelsPreviewResult>>;
  applyModels: () => Promise<UpdatesCallResult<ApplyModelsResponse>>;
} {
  const gw = useGateway();
  const features = useFeatures();
  const store = gw ? getStore(gw) : null;
  const announcedSupported =
    features !== null ? Boolean(features.methods?.includes(UPDATES_STATUS_METHOD)) : null;
  if (store && announcedSupported !== null) {
    store.knownSupported = announcedSupported;
  }
  const supported = Boolean(
    gw && (announcedSupported !== null ? announcedSupported : store?.knownSupported === true),
  );
  const [snapshot, setSnapshot] = useState<StoreState>(() =>
    supported && store ? store.state : { status: null, loading: false, readError: null },
  );

  useEffect(() => {
    if (!gw) {
      setSnapshot({ status: null, loading: false, readError: null });
      return;
    }
    const activeStore = getStore(gw);
    if (announcedSupported === false) {
      markStoreUnsupported(activeStore);
      setSnapshot(activeStore.state);
      return;
    }
    if (!supported) {
      setSnapshot({ status: null, loading: false, readError: null });
      return;
    }
    const wasIdle = activeStore.subscriberCount === 0;
    const sync = () => setSnapshot(activeStore.state);
    activeStore.listeners.add(sync);
    activeStore.subscriberCount += 1;
    attachStore(gw);
    sync();
    if (announcedSupported === true && (wasIdle || activeStore.state.status === null)) {
      void fetchStoreStatus(gw);
    }
    return () => {
      activeStore.listeners.delete(sync);
      activeStore.subscriberCount = Math.max(0, activeStore.subscriberCount - 1);
      if (activeStore.subscriberCount === 0) {
        activeStore.teardown?.();
      }
    };
  }, [gw, supported, announcedSupported]);

  const reload = useCallback(async () => {
    if (!supported || !gw) return;
    await fetchStoreStatus(gw);
  }, [gw, supported]);

  const setPolicy = useCallback(
    async (params: SetUpdatePolicyParams): Promise<UpdatesCallResult<UpdatesStatusSnapshot>> => {
      if (!supported || !gw) {
        return { ok: false, code: "not_connected", message: "Not connected to the runtime. Your choice was not saved." };
      }
      return await setUpdatesPolicy(gw, params);
    },
    [gw, supported],
  );

  const dismissChoicePrompt = useCallback(async (): Promise<UpdatesCallResult<UpdatesStatusSnapshot>> => {
    if (!supported || !gw) {
      return { ok: false, code: "not_connected", message: "Not connected to the runtime. Could not hide this notice." };
    }
    return await dismissUpdatesChoicePrompt(gw);
  }, [gw, supported]);

  const checkNow = useCallback(async (): Promise<UpdatesCallResult<UpdatesStatusSnapshot>> => {
    if (!supported || !gw) {
      return { ok: false, code: "not_connected", message: "Not connected to the runtime. Try again once reconnected." };
    }
    return await checkUpdatesNow(gw);
  }, [gw, supported]);

  const previewModels = useCallback(async (): Promise<UpdatesCallResult<ModelsPreviewResult>> => {
    if (!supported || !gw) {
      return { ok: false, code: "not_connected", message: "Not connected to the runtime. Try again once reconnected." };
    }
    return await previewPendingModelsUpdate(gw);
  }, [gw, supported]);

  const applyModels = useCallback(async (): Promise<UpdatesCallResult<ApplyModelsResponse>> => {
    if (!supported || !gw) {
      return { ok: false, code: "not_connected", message: "Not connected to the runtime. Nothing was changed." };
    }
    return await applyPendingModelsUpdate(gw);
  }, [gw, supported]);

  return {
    supported,
    status: supported ? snapshot.status : null,
    loading: supported ? snapshot.loading : false,
    readError: supported ? snapshot.readError : null,
    reload,
    setPolicy,
    dismissChoicePrompt,
    checkNow,
    previewModels,
    applyModels,
  };
}
