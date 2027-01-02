/**
 * Single gateway updates coordinator for the signed `latest.json` feed.
 *
 * Replaces both the unconditional boot-time model catalogue refresher and the
 * dead npm registry update hook with one policy-aware coordinator:
 *
 * - Self-hosted installations update model lists automatically by default
 *   (unless `PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off`), while Arc versions and
 *   notices from 1p wait until the owner saves a choice.
 * - Hosted installations (`createPlayerOneAdminClientFromEnv() !== undefined`):
 *   never ask the self-hosted prompt, never fetch `arc-version.json` or report
 *   self-hosted Arc updates, and continue updating models automatically (honoring
 *   `PLAYER_ONE_MODEL_CATALOGUE_URL` when set and falling back to signed
 *   `https://models.1p.dev/models/index.json` if `updates.1p.dev` is not yet live).
 * - Verifies `latest.json` Ed25519 signature, monotonic `revision` floor across
 *   both live fetches and cached reads, HTTPS host allowlist, bounded response
 *   sizes, `arc-version.json` SHA-256, and `models/index.json` SHA-256.
 * - Derives all surfaced pending update details exclusively from verified signed
 *   manifests on disk (never trusting unvalidated fields from `state.json`).
 * - Live policy reload without restarting the gateway: `updates.setPolicy` (or
 *   an operator config change under `update.*`) arms or cancels the single
 *   `updates-check` maintenance job immediately.
 * - Broadcasts `updates.status.changed` to operator connections whenever the
 *   status snapshot changes.
 */

import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { normalizeProviderId } from "../agents/provider-id.js";
import { readProviders } from "../agents/providers/store.js";
import { CATALOGUE_INDEX_FILE, catalogueCacheDir, cataloguePublicKey } from "../catalog/catalogue-cache.js";
import { reloadAfterModelCatalogueChange } from "../catalog/catalogue-gateway.js";
import { bundledCatalogue, type CatalogueSnapshot, currentCatalogue } from "../catalog/catalogue-holder.js";
import {
  checkForCatalogueUpdate,
  MODEL_CATALOGUE_INDEX_URL,
  MODEL_CATALOGUE_REFRESH_INTERVAL_MS,
  MODEL_CATALOGUE_URL_ENV,
  type ModelCatalogueChange,
} from "../catalog/catalogue-refresh.js";
import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";
import { compareSemverStrings } from "../infra/update-check.js";
import { getPlayerOneBuildInfo, UNSTAMPED_BUILT_AT } from "../platform/build-info.js";
import { createPlayerOneAdminClientFromEnv } from "../platform/player-one-admin/client.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { VERSION } from "../version.js";
import { registerUpdatesConfigReloadListener } from "./config-write-guard.js";
import { UPDATES_STATUS_CHANGED_EVENT } from "./events.js";
import {
  type FeedFetchResponse,
  fetchFeedResource,
  type LatestManifest,
  MAX_ARC_VERSION_BYTES,
  MAX_LATEST_MANIFEST_BYTES,
  MAX_SIGNATURE_BYTES,
  type PendingArcInfo,
  type PendingModelsInfo,
  readUpdatesState,
  readVerifiedCachedArcVersion,
  readVerifiedCachedLatest,
  resolveUpdatesDir,
  resolveUpdatesLatestUrl,
  type UpdatesErrorKind,
  type UpdatesPersistedState,
  UPDATES_URL_ENV,
  validateFeedTargetUrl,
  verifyArcVersionBytes,
  verifyLatestManifestBytes,
  writeUpdatesState,
  writeVerifiedCachedArcVersion,
  writeVerifiedCachedLatest,
} from "./latest-feed.js";
import { previewPendingModels, type PreviewPendingModelsOutcome } from "./models-preview.js";
import { type InboxNotice, loadVerifiedNotices } from "./notices-feed.js";
import {
  applyChoicePromptDismissal,
  type ArcEffectiveMode,
  resolveUpdatePolicy,
  type UpdateChoiceMode,
} from "./update-policy.js";

export { UPDATES_STATUS_CHANGED_EVENT };
export const UPDATES_MAINTENANCE_JOB_NAME = "updates-check" as const;
export const UPDATES_CHECK_INITIAL_DELAY_MS = 30_000;
export const UPDATES_CHECK_INTERVAL_MS = MODEL_CATALOGUE_REFRESH_INTERVAL_MS;
const UPDATES_ERROR_MAX_CHARS = 240;
const DEV_VERSION_RE = /-dev(?:[.-]|$)/i;

export type UpdatesInstallKind = "hosted" | "compose" | "source" | "package";

export type UpdatesBroadcastFn = (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;

export type UpdatesLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

export interface UpdatesStatusSnapshot {
  installKind: UpdatesInstallKind;
  isHosted: boolean;
  currentArcVersion: string;
  /** Real ISO date/timestamp of the installed model list (owner-facing UI shows dates, never revision numbers). */
  currentModelsDate: string | null;
  currentModelsSource: "bundled" | "cache";
  /** Internal diagnostic revision (never displayed to owners as a label). */
  currentModelsRevision: number;
  policy: {
    arc: ArcEffectiveMode;
    models: UpdateChoiceMode;
    configuredArc: UpdateChoiceMode | null;
    configuredModels: UpdateChoiceMode | null;
    choiceSetAt: string | null;
    modelsLockedByEnv: boolean;
    pollingEnabled: boolean;
  };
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
  helper: {
    installed: boolean;
    status: "not_installed" | "active" | "paused_rollback";
    lastRunAt: string | null;
    rollback: null;
  };
}

export type ApplyModelsOutcome =
  | {
      ok: true;
      applied: boolean;
      revision: number;
      previousRevision: number;
      changedProviders: string[];
      status: UpdatesStatusSnapshot;
    }
  | {
      ok: false;
      code:
        | "choice_required"
        | "env_disabled"
        | "models_disabled"
        | "no_pending_update"
        | "signature"
        | "network"
        | "invalid";
      reason: string;
      status: UpdatesStatusSnapshot;
    };

export interface UpdatesCoordinatorDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  loadConfig?: () => PlayerOneConfig;
  isHosted?: () => boolean;
  installKind?: () => UpdatesInstallKind;
  helperInstalled?: () => boolean;
  currentVersion?: () => string;
  currentCatalogue?: () => CatalogueSnapshot;
  bundledCatalogue?: () => CatalogueSnapshot;
  publicKey?: () => KeyObject;
  updatesDir?: () => string;
  catalogueDir?: () => string;
  now?: () => number;
  broadcast?: UpdatesBroadcastFn;
  log?: UpdatesLogger;
  onCatalogueUpdated?: (change: ModelCatalogueChange) => void;
  onStatusUpdated?: (status: UpdatesStatusSnapshot) => void | Promise<void>;
  onNotices?: (params: { notices: readonly InboxNotice[]; isHosted: boolean; nowMs: number }) => void | Promise<void>;
  getConnectedProviders?: () => ReadonlySet<string>;
  /** For deterministic tests without setting env toggles. */
  allowInVitest?: boolean;
  initialDelayMs?: number;
  intervalMs?: number;
  timeoutMs?: number;
}

export interface UpdatesCoordinator {
  getStatus: () => UpdatesStatusSnapshot;
  /** Runs one check. Before a choice, skips when models are off and never fetches Arc or notices. */
  checkNow: (opts?: { manual?: boolean }) => Promise<UpdatesStatusSnapshot>;
  dismissChoicePrompt: () => UpdatesStatusSnapshot;
  /** Called after `update.*` changed in `1p.json` (by `updates.setPolicy` or operator config edit). */
  reloadPolicy: (opts?: { triggerCheckIfEnabled?: boolean; clearSnooze?: boolean }) => UpdatesStatusSnapshot;
  previewModels: () => Promise<PreviewPendingModelsOutcome>;
  applyModels: () => Promise<ApplyModelsOutcome>;
  start: () => void;
  stop: () => void;
}

let cachedDefaultPackageRoot: string | null | undefined;

function defaultPackageRoot(): string | null {
  if (cachedDefaultPackageRoot === undefined) {
    cachedDefaultPackageRoot = resolvePlayerOnePackageRootSync({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      cwd: process.cwd(),
    });
  }
  return cachedDefaultPackageRoot;
}

function hasGitMetadataAtOrAbove(root: string): boolean {
  let dir = path.resolve(root);
  for (let depth = 0; depth < 2; depth += 1) {
    try {
      if (fs.existsSync(path.join(dir, ".git"))) {
        return true;
      }
    } catch {
      // Ignore inaccessible ancestor.
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return false;
}

/**
 * Classifies how this Arc installation is deployed so the Updates UI renders
 * accurate upgrade guidance (`./upgrade.sh` only for `compose`, git/build for
 * `source`, package update for `package`, platform-managed for `hosted`).
 */
export function detectUpdatesInstallKind(params: {
  isHosted: boolean;
  env?: NodeJS.ProcessEnv;
  packageRoot?: string | null;
}): UpdatesInstallKind {
  if (params.isHosted) {
    return "hosted";
  }
  const deploy = params.env?.PLAYER_ONE_DEPLOY?.trim().toLowerCase();
  if (deploy === "compose") {
    return "compose";
  }
  if (deploy === "source") {
    return "source";
  }
  const root = params.packageRoot !== undefined ? params.packageRoot : defaultPackageRoot();
  if (root && hasGitMetadataAtOrAbove(root)) {
    return "source";
  }
  return "package";
}

/**
 * Returns true only when `candidateVersion` is strictly newer than a released
 * `currentVersion` on a non-hosted installation. Unstamped `0.0.0` and `-dev`
 * source builds never report a false pending Arc upgrade.
 */
export function isPendingArcUpgradeCandidate(
  currentVersion: string,
  candidateVersion: string,
  installKind: UpdatesInstallKind,
): boolean {
  if (installKind === "hosted") {
    return false;
  }
  const trimmed = currentVersion.trim();
  if (!trimmed || trimmed === "0.0.0" || DEV_VERSION_RE.test(trimmed)) {
    return false;
  }
  const cmp = compareSemverStrings(trimmed, candidateVersion);
  return cmp !== null && cmp < 0;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function resolveHostedDirectCatalogueOverride(env: NodeJS.ProcessEnv): { url: string; allowOrigin?: string } | null {
  const raw = env[MODEL_CATALOGUE_URL_ENV]?.trim();
  if (!raw) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${MODEL_CATALOGUE_URL_ENV} is not a valid URL`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${MODEL_CATALOGUE_URL_ENV} must not carry credentials, query strings, or fragments`);
  }
  const allowedProtocol =
    parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new Error(`${MODEL_CATALOGUE_URL_ENV} must use https: (or http: on localhost for tests)`);
  }
  return { url: parsed.toString(), allowOrigin: parsed.origin };
}

function clipError(message: string): string {
  const clean = message.replace(/\s+/g, " ").trim();
  return clean.length > UPDATES_ERROR_MAX_CHARS ? `${clean.slice(0, UPDATES_ERROR_MAX_CHARS - 3)}...` : clean;
}

function defaultConnectedProviders(): ReadonlySet<string> {
  const connected = new Set<string>();
  try {
    const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
    for (const profile of Object.values(store.profiles ?? {})) {
      if (profile && typeof profile.provider === "string" && profile.provider.trim().length > 0) {
        connected.add(normalizeProviderId(profile.provider).toLowerCase());
        connected.add(profile.provider.trim().toLowerCase());
      }
    }
  } catch {
    // Fail-open: preview still works without account highlights.
  }
  try {
    for (const provider of readProviders()) {
      if (provider && typeof provider.id === "string" && provider.id.trim().length > 0) {
        connected.add(normalizeProviderId(provider.id).toLowerCase());
        connected.add(provider.id.trim().toLowerCase());
      }
    }
  } catch {
    // Fail-open.
  }
  return connected;
}

function newestModelReleaseDate(snapshot: CatalogueSnapshot): string | null {
  let newest: string | null = null;
  for (const provider of snapshot.providers) {
    for (const model of provider.models) {
      if (typeof model.releasedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(model.releasedAt)) {
        if (newest === null || model.releasedAt > newest) {
          newest = model.releasedAt;
        }
      }
    }
  }
  return newest;
}

function resolveCurrentModelsDate(params: {
  snapshot: CatalogueSnapshot;
  state: UpdatesPersistedState;
  cachedLatest: LatestManifest | null;
  catDir: string;
}): string | null {
  if (params.state.currentModelsPublishedAt && params.state.currentModelsRevision === params.snapshot.revision) {
    return params.state.currentModelsPublishedAt;
  }
  if (params.cachedLatest && params.cachedLatest.models.revision === params.snapshot.revision) {
    return params.cachedLatest.models.publishedAt;
  }
  if (params.snapshot.origin === "cache") {
    try {
      const stat = fs.statSync(path.join(params.catDir, CATALOGUE_INDEX_FILE));
      return stat.mtime.toISOString();
    } catch {
      // Fall through.
    }
  }
  try {
    const builtAt = getPlayerOneBuildInfo().builtAt;
    if (builtAt && builtAt !== UNSTAMPED_BUILT_AT && Number.isFinite(Date.parse(builtAt))) {
      return builtAt;
    }
  } catch {
    // Fall through.
  }
  return newestModelReleaseDate(params.snapshot);
}

export function createUpdatesCoordinator(deps: UpdatesCoordinatorDeps = {}): UpdatesCoordinator {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const env = deps.env ?? process.env;
  const readCfg = deps.loadConfig ?? loadConfig;
  const resolveIsHosted = deps.isHosted ?? (() => createPlayerOneAdminClientFromEnv(env) !== undefined);
  const resolveInstallKind = (isHosted: boolean): UpdatesInstallKind =>
    deps.installKind ? deps.installKind() : detectUpdatesInstallKind({ isHosted, env });
  const resolveHelperInstalled = deps.helperInstalled ?? (() => false);
  const resolveCurrentVersion = deps.currentVersion ?? (() => VERSION);
  const readCurrentCatalogue = deps.currentCatalogue ?? currentCatalogue;
  const readBundledCatalogue = deps.bundledCatalogue ?? bundledCatalogue;
  const resolvePublicKey = deps.publicKey ?? cataloguePublicKey;
  const getUpdatesDir = deps.updatesDir ?? (() => resolveUpdatesDir(env));
  const getCatalogueDir = deps.catalogueDir ?? (() => catalogueCacheDir(env));
  const now = deps.now ?? Date.now;
  const log: UpdatesLogger = deps.log ?? { info: () => {}, warn: () => {} };
  const getConnectedProviders = deps.getConnectedProviders ?? defaultConnectedProviders;

  let unregisterJob: (() => void) | null = null;
  let unregisterConfigReload: (() => void) | null = null;
  let active = false;
  let checking = false;
  let applyingModels = false;
  let inFlightCheck: Promise<UpdatesStatusSnapshot> | null = null;
  let lastLoggedError: string | null = null;
  let lastBroadcastFingerprint: string | null = null;

  function loadState(): UpdatesPersistedState {
    return readUpdatesState(getUpdatesDir(), now());
  }

  function saveState(next: UpdatesPersistedState): void {
    try {
      writeUpdatesState(getUpdatesDir(), next);
    } catch (err) {
      log.warn(`[updates] could not persist state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function resolveFeedConfig(): { url: string; allowOrigin?: string } {
    const resolved = resolveUpdatesLatestUrl(env);
    return { url: resolved.url, allowOrigin: resolved.testOverrideOrigin };
  }

  function readCachedLatestManifest(
    allowOrigin: string | undefined,
    minRevision: number | undefined,
  ): {
    manifest: LatestManifest;
    etag?: string;
  } | null {
    const cached = readVerifiedCachedLatest(getUpdatesDir(), resolvePublicKey(), {
      allowOrigin,
      minRevision: minRevision && minRevision > 0 ? minRevision : undefined,
    });
    if (!cached.ok) {
      return null;
    }
    return { manifest: cached.manifest, etag: cached.etag };
  }

  function deriveVerifiedPendingArc(params: {
    manifest: LatestManifest;
    allowOrigin: string | undefined;
    currentVersion: string;
    installKind: UpdatesInstallKind;
  }): PendingArcInfo | null {
    if (!isPendingArcUpgradeCandidate(params.currentVersion, params.manifest.arc.version, params.installKind)) {
      return null;
    }
    const verifiedArc = readVerifiedCachedArcVersion(getUpdatesDir(), {
      expectedSha256: params.manifest.arc.sha256,
      expectedVersion: params.manifest.arc.version,
      allowOrigin: params.allowOrigin,
    });
    if (!verifiedArc.ok) {
      return null;
    }
    return {
      version: verifiedArc.manifest.version,
      releasedAt: verifiedArc.manifest.releasedAt,
      summary: verifiedArc.manifest.summary,
      releaseNotesUrl: verifiedArc.manifest.releaseNotesUrl,
      minDockerEngine: verifiedArc.manifest.minDockerEngine,
      minDockerCompose: verifiedArc.manifest.minDockerCompose,
      requiresManualUpgrade: verifiedArc.manifest.requiresManualUpgrade,
      manualReason: verifiedArc.manifest.manualReason,
      url: params.manifest.arc.url,
      sha256: params.manifest.arc.sha256,
    };
  }

  function buildStatus(): UpdatesStatusSnapshot {
    const cfg = readCfg();
    const isHosted = resolveIsHosted();
    const installKind = resolveInstallKind(isHosted);
    const helperInstalled = installKind === "compose" ? resolveHelperInstalled() : false;
    const state = loadState();
    const catDir = getCatalogueDir();
    const currentVersion = resolveCurrentVersion();
    const snapshot = readCurrentCatalogue();

    const policy = resolveUpdatePolicy({
      cfg,
      env,
      isHosted,
      helperInstalled,
      snooze: {
        choicePromptDismissedCount: state.choicePromptDismissedCount,
        choicePromptHiddenUntil: state.choicePromptHiddenUntil,
      },
      nowMs: now(),
      allowInVitest: deps.allowInVitest,
    });

    let allowOrigin: string | undefined;
    try {
      allowOrigin = resolveFeedConfig().allowOrigin;
    } catch {
      allowOrigin = undefined;
    }
    const cached = readCachedLatestManifest(allowOrigin, state.lastVerifiedFeedRevision ?? undefined);
    const currentModelsDate = resolveCurrentModelsDate({
      snapshot,
      state,
      cachedLatest: cached?.manifest ?? null,
      catDir,
    });

    let pendingArc: PendingArcInfo | null = null;
    let pendingModels: PendingModelsInfo | null = null;
    if (!policy.needsChoice && cached) {
      const manualNoticeApplies =
        state.manualNoticeFeedRevision !== null && state.manualNoticeFeedRevision === cached.manifest.revision;
      if (!isHosted && (policy.arcMode !== "off" || manualNoticeApplies)) {
        pendingArc = deriveVerifiedPendingArc({
          manifest: cached.manifest,
          allowOrigin,
          currentVersion,
          installKind,
        });
      }
      if (
        !isHosted &&
        !policy.modelsLockedByEnv &&
        (policy.modelsMode === "notify" || manualNoticeApplies) &&
        cached.manifest.models.revision > snapshot.revision
      ) {
        pendingModels = {
          revision: cached.manifest.models.revision,
          publishedAt: cached.manifest.models.publishedAt,
          url: cached.manifest.models.url,
          sha256: cached.manifest.models.sha256,
          summary: cached.manifest.models.summary,
        };
      }
    }

    return {
      installKind,
      isHosted,
      currentArcVersion: currentVersion,
      currentModelsDate,
      currentModelsSource: snapshot.origin,
      currentModelsRevision: snapshot.revision,
      policy: {
        arc: policy.arcMode,
        models: policy.modelsMode,
        configuredArc: policy.configuredArc,
        configuredModels: policy.configuredModels,
        choiceSetAt: policy.choiceSetAt,
        modelsLockedByEnv: policy.modelsLockedByEnv,
        pollingEnabled: policy.pollingEnabled,
      },
      needsChoice: policy.needsChoice,
      showChoiceNotice: policy.showChoiceNotice,
      choicePromptDismissedCount: state.choicePromptDismissedCount,
      choicePromptHiddenUntil: state.choicePromptHiddenUntil,
      checking,
      applyingModels,
      lastCheckedAt: state.lastCheckedAt,
      lastError: state.lastError,
      lastErrorKind: state.lastErrorKind,
      pendingArc,
      pendingModels,
      helper: {
        installed: helperInstalled,
        status: helperInstalled ? "active" : "not_installed",
        lastRunAt: null,
        rollback: null,
      },
    };
  }

  function broadcastIfChanged(): UpdatesStatusSnapshot {
    const status = buildStatus();
    const fingerprint = JSON.stringify(status);
    if (fingerprint !== lastBroadcastFingerprint) {
      lastBroadcastFingerprint = fingerprint;
      deps.broadcast?.(UPDATES_STATUS_CHANGED_EVENT, { status }, { dropIfSlow: true });
    }
    return status;
  }

  async function notifyStatusUpdated(status: UpdatesStatusSnapshot): Promise<void> {
    if (!deps.onStatusUpdated) {
      return;
    }
    try {
      await deps.onStatusUpdated(status);
    } catch (err) {
      log.warn(`[updates] status listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function notifyNotices(payload: {
    notices: readonly InboxNotice[];
    isHosted: boolean;
    nowMs: number;
  }): Promise<void> {
    if (!deps.onNotices) {
      return;
    }
    try {
      await deps.onNotices(payload);
    } catch (err) {
      log.warn(`[updates] notices listener failed: ${String(err)}`);
    }
  }

  function noteError(kind: UpdatesErrorKind, message: string): void {
    const clipped = clipError(message);
    const key = `${kind}:${clipped}`;
    if (key !== lastLoggedError) {
      log.warn(`[updates] check ${kind} error: ${clipped}`);
      lastLoggedError = key;
    }
    const state = loadState();
    saveState({
      ...state,
      lastError: clipped,
      lastErrorKind: kind,
    });
  }

  function clearErrorAndRecordChecked(
    state: UpdatesPersistedState,
    updates: Partial<UpdatesPersistedState> = {},
  ): UpdatesPersistedState {
    if (lastLoggedError !== null) {
      log.info("[updates] check recovered");
      lastLoggedError = null;
    }
    const next: UpdatesPersistedState = {
      ...state,
      ...updates,
      lastCheckedAt: new Date(now()).toISOString(),
      lastError: null,
      lastErrorKind: null,
    };
    saveState(next);
    return next;
  }

  async function applyVerifiedCatalogue(params: {
    indexUrl: string;
    expectedIndexSha256?: string;
    allowOrigin?: string;
  }): Promise<
    | { ok: true; applied: boolean; change?: ModelCatalogueChange }
    | { ok: false; kind: UpdatesErrorKind; reason: string }
  > {
    const result = await checkForCatalogueUpdate(
      {
        fetch: fetchFn,
        indexUrl: params.indexUrl,
        dir: getCatalogueDir(),
        publicKey: resolvePublicKey(),
        bundled: readBundledCatalogue(),
        expectedIndexSha256: params.expectedIndexSha256,
        validateUrl: (url) => validateFeedTargetUrl(url, { allowOrigin: params.allowOrigin }),
        runtimeVersion: resolveCurrentVersion(),
        timeoutMs: deps.timeoutMs,
      },
      log,
    );
    if (result.outcome === "refused") {
      return { ok: false, kind: "signature", reason: result.reason };
    }
    if (result.outcome === "failed") {
      return { ok: false, kind: "network", reason: result.reason };
    }
    if (result.outcome === "updated") {
      deps.onCatalogueUpdated?.(result.change);
      return { ok: true, applied: true, change: result.change };
    }
    return { ok: true, applied: false };
  }

  async function runHostedDirectCatalogueCheck(params: { indexUrl: string; allowOrigin?: string }): Promise<void> {
    const applied = await applyVerifiedCatalogue({
      indexUrl: params.indexUrl,
      allowOrigin: params.allowOrigin,
    });
    if (!applied.ok) {
      noteError(applied.kind, applied.reason);
      return;
    }
    const freshState = loadState();
    clearErrorAndRecordChecked(
      freshState,
      applied.applied && applied.change
        ? {
            currentModelsPublishedAt: null,
            currentModelsRevision: applied.change.revision,
          }
        : {},
    );
  }

  async function syncManifestNotices(manifest: LatestManifest, allowOrigin: string | undefined): Promise<void> {
    if (!manifest.notices) {
      return;
    }
    const status = buildStatus();
    if (!status.isHosted && (status.needsChoice || status.policy.arc === "off")) {
      return;
    }
    const notices = await loadVerifiedNotices({
      pointer: manifest.notices,
      dir: getUpdatesDir(),
      fetch: fetchFn,
      allowOrigin,
      timeoutMs: deps.timeoutMs,
      warn: log.warn,
    });
    if (notices && notices.length > 0 && deps.onNotices) {
      void notifyNotices({ notices, isHosted: status.isHosted, nowMs: now() });
    }
  }

  async function processVerifiedManifest(params: {
    manifest: LatestManifest;
    allowOrigin: string | undefined;
    manual: boolean;
    noticesOnly?: boolean;
    onCommitLatest?: () => void;
  }): Promise<boolean> {
    const cfg = readCfg();
    const isHosted = resolveIsHosted();
    const installKind = resolveInstallKind(isHosted);
    const helperInstalled = installKind === "compose" ? resolveHelperInstalled() : false;
    const state = loadState();
    const policy = resolveUpdatePolicy({
      cfg,
      env,
      isHosted,
      helperInstalled,
      snooze: {
        choicePromptDismissedCount: state.choicePromptDismissedCount,
        choicePromptHiddenUntil: state.choicePromptHiddenUntil,
      },
      nowMs: now(),
      allowInVitest: deps.allowInVitest,
    });
    if (policy.needsChoice && policy.modelsMode === "off") {
      return false;
    }

    const inHand = readCurrentCatalogue();
    const currentVersion = resolveCurrentVersion();
    let nextCurrentModelsPublishedAt = state.currentModelsPublishedAt;
    let nextCurrentModelsRevision = state.currentModelsRevision;

    // ── Models step ───────────────────────────────────────────────────────
    if (params.noticesOnly) {
      // Direct catalogue override handles models; latest.json only delivers notices.
    } else if (params.manifest.models.revision <= inHand.revision) {
      if (params.manifest.models.revision === inHand.revision) {
        nextCurrentModelsPublishedAt = params.manifest.models.publishedAt;
        nextCurrentModelsRevision = inHand.revision;
      }
    } else if (!policy.modelsLockedByEnv && policy.modelsMode === "auto") {
      const applied = await applyVerifiedCatalogue({
        indexUrl: params.manifest.models.url,
        expectedIndexSha256: params.manifest.models.sha256,
        allowOrigin: params.allowOrigin,
      });
      if (!applied.ok) {
        noteError(applied.kind, applied.reason);
        return false;
      }
      const afterRevision = applied.change?.revision ?? readCurrentCatalogue().revision;
      if (afterRevision < params.manifest.models.revision) {
        noteError(
          "invalid",
          `Model list update did not advance to verified revision ${params.manifest.models.revision}.`,
        );
        return false;
      }
      nextCurrentModelsPublishedAt = params.manifest.models.publishedAt;
      nextCurrentModelsRevision = afterRevision;
    }

    // ── Arc step (self-hosted only; hosted keeps PlatformUpgradeNotice) ───
    let verifiedArcBytesToWrite: string | null = null;
    if (!isHosted) {
      const wantArcCheck = !policy.needsChoice && (policy.arcMode !== "off" || params.manual);
      if (wantArcCheck && isPendingArcUpgradeCandidate(currentVersion, params.manifest.arc.version, installKind)) {
        const cachedArc = readVerifiedCachedArcVersion(getUpdatesDir(), {
          expectedSha256: params.manifest.arc.sha256,
          expectedVersion: params.manifest.arc.version,
          allowOrigin: params.allowOrigin,
        });
        if (!cachedArc.ok) {
          const arcResp = await fetchFeedResource({
            fetch: fetchFn,
            url: params.manifest.arc.url,
            allowOrigin: params.allowOrigin,
            timeoutMs: deps.timeoutMs,
            maxBytes: MAX_ARC_VERSION_BYTES,
          });
          if (!arcResp.ok) {
            noteError(arcResp.kind, arcResp.reason);
            return false;
          }
          if (arcResp.status !== 200) {
            noteError("network", `Arc release metadata answered HTTP ${arcResp.status}.`);
            return false;
          }
          const arcBytes = await arcResp.text();
          const verifiedArc = verifyArcVersionBytes({
            rawBytes: arcBytes,
            expectedSha256: params.manifest.arc.sha256,
            expectedVersion: params.manifest.arc.version,
            allowOrigin: params.allowOrigin,
          });
          if (!verifiedArc.ok) {
            noteError(verifiedArc.kind, verifiedArc.reason);
            return false;
          }
          verifiedArcBytesToWrite = arcBytes;
        }
      }
    }

    // Commit verified arc-version.json first, then verified latest.json + .sig + .etag,
    // so a failed verification never clobbers the last good cached state.
    if (verifiedArcBytesToWrite !== null) {
      try {
        writeVerifiedCachedArcVersion(getUpdatesDir(), verifiedArcBytesToWrite);
      } catch (err) {
        log.warn(`[updates] could not cache arc-version.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (params.onCommitLatest) {
      try {
        params.onCommitLatest();
      } catch (err) {
        noteError("invalid", `Could not cache updates manifest: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }

    const freshState = loadState();
    const nextFeedRevision = Math.max(freshState.lastVerifiedFeedRevision ?? 0, params.manifest.revision);
    if (params.noticesOnly) {
      saveState({
        ...freshState,
        lastVerifiedFeedRevision: nextFeedRevision,
        ...(policy.modelsLockedByEnv ? { lastCheckedAt: new Date(now()).toISOString() } : {}),
      });
      return true;
    }
    clearErrorAndRecordChecked(freshState, {
      currentModelsPublishedAt: nextCurrentModelsPublishedAt,
      currentModelsRevision: nextCurrentModelsRevision,
      manualNoticeFeedRevision:
        params.manual && !policy.needsChoice ? params.manifest.revision : freshState.manualNoticeFeedRevision,
      lastVerifiedFeedRevision: nextFeedRevision,
    });
    return true;
  }

  function hasHostedDirectCatalogueOverride(isHosted: boolean): boolean {
    return isHosted && !env[UPDATES_URL_ENV]?.trim() && Boolean(env[MODEL_CATALOGUE_URL_ENV]?.trim());
  }

  async function runCheckInternal(manual: boolean): Promise<UpdatesStatusSnapshot> {
    const statusBefore = buildStatus();
    // Before the owner chooses, only fetch when model updates are on (never under env off).
    if (statusBefore.needsChoice && statusBefore.policy.models === "off") {
      return statusBefore;
    }
    if (!manual && !statusBefore.policy.pollingEnabled) {
      return statusBefore;
    }

    checking = true;
    broadcastIfChanged();
    try {
      const hasExplicitUpdatesUrl = Boolean(env[UPDATES_URL_ENV]?.trim());
      const noticesOnly = hasHostedDirectCatalogueOverride(statusBefore.isHosted);
      if (noticesOnly && !statusBefore.policy.modelsLockedByEnv) {
        let directOverride: { url: string; allowOrigin?: string } | null = null;
        try {
          directOverride = resolveHostedDirectCatalogueOverride(env);
        } catch (err) {
          noteError("invalid", err instanceof Error ? err.message : String(err));
        }
        if (directOverride) {
          await runHostedDirectCatalogueCheck({
            indexUrl: directOverride.url,
            allowOrigin: directOverride.allowOrigin,
          });
        }
      }
      const failFeed = (kind: UpdatesErrorKind, reason: string) => {
        if (noticesOnly) {
          log.warn(`[updates] notices feed skipped: ${reason}`);
        } else {
          noteError(kind, reason);
        }
      };

      let feedUrl: string;
      let allowOrigin: string | undefined;
      try {
        const resolved = resolveFeedConfig();
        feedUrl = resolved.url;
        allowOrigin = resolved.allowOrigin;
      } catch (err) {
        failFeed("invalid", err instanceof Error ? err.message : String(err));
        return broadcastIfChanged();
      }

      const publicKey = resolvePublicKey();
      const state = loadState();
      const persistedFloor = state.lastVerifiedFeedRevision ?? 0;
      const cached = readVerifiedCachedLatest(getUpdatesDir(), publicKey, {
        allowOrigin,
        minRevision: persistedFloor > 0 ? persistedFloor : undefined,
      });
      const minRevision = Math.max(cached.ok ? cached.manifest.revision : 0, persistedFloor);

      // Hosted-only fallback while updates.1p.dev is unavailable or rolling out
      // (never used on self-hosted installs or when PLAYER_ONE_UPDATES_URL is set).
      const canFallbackHostedToModels =
        statusBefore.isHosted && !hasExplicitUpdatesUrl && !noticesOnly && !statusBefore.policy.modelsLockedByEnv;
      const shouldFallbackHostedResponse = (resp: FeedFetchResponse): boolean =>
        (!resp.ok && resp.kind === "network") || (resp.ok && (resp.status === 404 || resp.status >= 500));

      const latestResp = await fetchFeedResource({
        fetch: fetchFn,
        url: feedUrl,
        ifNoneMatch: cached.ok ? cached.etag : undefined,
        allowOrigin,
        timeoutMs: deps.timeoutMs,
        maxBytes: MAX_LATEST_MANIFEST_BYTES,
      });

      if (canFallbackHostedToModels && shouldFallbackHostedResponse(latestResp)) {
        await runHostedDirectCatalogueCheck({
          indexUrl: MODEL_CATALOGUE_INDEX_URL,
          allowOrigin: undefined,
        });
        return broadcastIfChanged();
      }

      if (!latestResp.ok) {
        failFeed(latestResp.kind, latestResp.reason);
        return broadcastIfChanged();
      }

      if (latestResp.status === 304) {
        if (!cached.ok || !cached.etag) {
          failFeed("invalid", "Server answered 304 Not Modified without a verified cached latest.json ETag.");
          return broadcastIfChanged();
        }
        await processVerifiedManifest({ manifest: cached.manifest, allowOrigin, manual, noticesOnly });
        await syncManifestNotices(cached.manifest, allowOrigin);
        return broadcastIfChanged();
      }

      if (latestResp.status !== 200) {
        failFeed("network", `Updates feed answered HTTP ${latestResp.status}.`);
        return broadcastIfChanged();
      }

      const rawBytes = await latestResp.text();
      const sigResp = await fetchFeedResource({
        fetch: fetchFn,
        url: `${feedUrl}.sig`,
        allowOrigin,
        timeoutMs: deps.timeoutMs,
        maxBytes: MAX_SIGNATURE_BYTES,
      });
      if (canFallbackHostedToModels && shouldFallbackHostedResponse(sigResp)) {
        await runHostedDirectCatalogueCheck({
          indexUrl: MODEL_CATALOGUE_INDEX_URL,
          allowOrigin: undefined,
        });
        return broadcastIfChanged();
      }
      if (!sigResp.ok) {
        failFeed(sigResp.kind, sigResp.reason);
        return broadcastIfChanged();
      }
      if (sigResp.status !== 200) {
        failFeed("network", `Updates signature answered HTTP ${sigResp.status}.`);
        return broadcastIfChanged();
      }
      const signature = await sigResp.text();

      const verified = verifyLatestManifestBytes({
        rawBytes,
        signature,
        publicKey,
        minRevision: minRevision > 0 ? minRevision : undefined,
        allowOrigin,
      });
      if (!verified.ok) {
        failFeed(verified.kind, verified.reason);
        return broadcastIfChanged();
      }

      await processVerifiedManifest({
        manifest: verified.manifest,
        allowOrigin,
        manual,
        noticesOnly,
        onCommitLatest: () => {
          writeVerifiedCachedLatest(getUpdatesDir(), {
            rawBytes,
            signature,
            etag: latestResp.etag,
          });
        },
      });
      await syncManifestNotices(verified.manifest, allowOrigin);
      return broadcastIfChanged();
    } catch (err) {
      noteError("network", err instanceof Error ? err.message : String(err));
      return broadcastIfChanged();
    } finally {
      checking = false;
      const finalStatus = broadcastIfChanged();
      void notifyStatusUpdated(finalStatus);
    }
  }

  function checkNow(opts?: { manual?: boolean }): Promise<UpdatesStatusSnapshot> {
    const manual = opts?.manual === true;
    const statusBefore = buildStatus();
    if (statusBefore.needsChoice && statusBefore.policy.models === "off") {
      return Promise.resolve(statusBefore);
    }
    if (!manual && !statusBefore.policy.pollingEnabled) {
      return Promise.resolve(statusBefore);
    }
    inFlightCheck ??= runCheckInternal(manual).finally(() => {
      inFlightCheck = null;
    });
    return inFlightCheck;
  }

  function syncMaintenanceRegistration(): void {
    if (!active) {
      return;
    }
    const status = buildStatus();
    if (status.policy.pollingEnabled) {
      if (!unregisterJob) {
        try {
          unregisterJob = registerMaintenanceJob({
            name: UPDATES_MAINTENANCE_JOB_NAME,
            label: "Updates check",
            description:
              "Checks updates.1p.dev for signed Arc version and model list updates when enabled by the owner.",
            intervalMs: deps.intervalMs ?? UPDATES_CHECK_INTERVAL_MS,
            initialDelayMs: deps.initialDelayMs ?? UPDATES_CHECK_INITIAL_DELAY_MS,
            // Never escalate Background Tasks "Run now" into a policy-overriding manual check.
            run: async () => {
              const result = await checkNow({ manual: false });
              if (result.lastError) {
                throw new Error(result.lastError);
              }
            },
            onError: () => {},
          });
        } catch (err) {
          log.warn(
            `[updates] could not register updates-check job: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else if (unregisterJob) {
      const dispose = unregisterJob;
      unregisterJob = null;
      dispose();
    }
  }

  function dismissChoicePrompt(): UpdatesStatusSnapshot {
    const state = loadState();
    const nextSnooze = applyChoicePromptDismissal(
      {
        choicePromptDismissedCount: state.choicePromptDismissedCount,
        choicePromptHiddenUntil: state.choicePromptHiddenUntil,
      },
      now(),
    );
    saveState({
      ...state,
      ...nextSnooze,
    });
    return broadcastIfChanged();
  }

  function reloadPolicy(opts?: { triggerCheckIfEnabled?: boolean; clearSnooze?: boolean }): UpdatesStatusSnapshot {
    const state = loadState();
    const cfg = readCfg();
    const isHosted = resolveIsHosted();
    const installKind = resolveInstallKind(isHosted);
    const nextPolicy = resolveUpdatePolicy({
      cfg,
      env,
      isHosted,
      helperInstalled: installKind === "compose" ? resolveHelperInstalled() : false,
      snooze: {
        choicePromptDismissedCount: state.choicePromptDismissedCount,
        choicePromptHiddenUntil: state.choicePromptHiddenUntil,
      },
      nowMs: now(),
      allowInVitest: deps.allowInVitest,
    });
    const nextState: UpdatesPersistedState = {
      ...state,
      manualNoticeFeedRevision: null,
      ...(opts?.clearSnooze || !nextPolicy.needsChoice
        ? { choicePromptDismissedCount: 0, choicePromptHiddenUntil: null }
        : {}),
    };
    saveState(nextState);
    syncMaintenanceRegistration();
    const status = broadcastIfChanged();
    void notifyStatusUpdated(status);
    if (opts?.triggerCheckIfEnabled && status.policy.pollingEnabled) {
      void checkNow({ manual: false });
    }
    return status;
  }

  async function previewModels(): Promise<PreviewPendingModelsOutcome> {
    const status = buildStatus();
    if (status.needsChoice) {
      return {
        ok: false,
        kind: "invalid",
        code: "choice_required",
        reason: "Choose your update settings before previewing model list updates.",
      };
    }
    if (status.policy.modelsLockedByEnv) {
      return {
        ok: false,
        kind: "invalid",
        code: "env_disabled",
        reason: "Model list updates are disabled by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off.",
      };
    }
    if (status.isHosted) {
      return {
        ok: false,
        kind: "invalid",
        code: "no_pending_update",
        reason: "Hosted installation model lists update automatically.",
      };
    }
    if (status.policy.models === "off" && !status.pendingModels) {
      return {
        ok: false,
        kind: "invalid",
        code: "models_disabled",
        reason: "Model list updates are turned off. Enable model checks or run Check now first.",
      };
    }
    let allowOrigin: string | undefined;
    try {
      allowOrigin = resolveFeedConfig().allowOrigin;
    } catch (err) {
      return { ok: false, kind: "invalid", reason: err instanceof Error ? err.message : String(err) };
    }
    const state = loadState();
    const publicKey = resolvePublicKey();
    const cached = readVerifiedCachedLatest(getUpdatesDir(), publicKey, {
      allowOrigin,
      minRevision: state.lastVerifiedFeedRevision ?? undefined,
    });
    if (!cached.ok) {
      return {
        ok: false,
        kind: "invalid",
        code: "no_pending_update",
        reason: "No verified updates manifest is cached yet. Run Check now first.",
      };
    }
    return await previewPendingModels({
      pointer: cached.manifest.models,
      current: readCurrentCatalogue(),
      bundled: readBundledCatalogue(),
      publicKey,
      fetch: fetchFn,
      connectedProviders: getConnectedProviders(),
      currentModelsDate: status.currentModelsDate,
      allowOrigin,
      runtimeVersion: resolveCurrentVersion(),
      timeoutMs: deps.timeoutMs,
    });
  }

  async function applyModels(): Promise<ApplyModelsOutcome> {
    const statusBefore = buildStatus();
    if (statusBefore.needsChoice) {
      return {
        ok: false,
        code: "choice_required",
        reason: "Choose your update settings before applying model list updates.",
        status: statusBefore,
      };
    }
    if (statusBefore.policy.modelsLockedByEnv) {
      return {
        ok: false,
        code: "env_disabled",
        reason: "Model list updates are disabled by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off.",
        status: statusBefore,
      };
    }
    if (statusBefore.isHosted) {
      return {
        ok: false,
        code: "no_pending_update",
        reason: "Hosted installation model lists update automatically.",
        status: statusBefore,
      };
    }
    if (statusBefore.policy.models === "off" && !statusBefore.pendingModels) {
      return {
        ok: false,
        code: "models_disabled",
        reason: "Model list updates are turned off. Enable model checks or run Check now first.",
        status: statusBefore,
      };
    }
    let allowOrigin: string | undefined;
    try {
      allowOrigin = resolveFeedConfig().allowOrigin;
    } catch (err) {
      return {
        ok: false,
        code: "invalid",
        reason: err instanceof Error ? err.message : String(err),
        status: statusBefore,
      };
    }
    const stateBefore = loadState();
    const publicKey = resolvePublicKey();
    const cached = readVerifiedCachedLatest(getUpdatesDir(), publicKey, {
      allowOrigin,
      minRevision: stateBefore.lastVerifiedFeedRevision ?? undefined,
    });
    if (!cached.ok) {
      return {
        ok: false,
        code: "no_pending_update",
        reason: "No verified model list update is available to apply. Run Check now first.",
        status: statusBefore,
      };
    }
    const pointer = cached.manifest.models;
    const previousRevision = readCurrentCatalogue().revision;
    if (pointer.revision <= previousRevision) {
      const status = broadcastIfChanged();
      void notifyStatusUpdated(status);
      return {
        ok: true,
        applied: false,
        revision: previousRevision,
        previousRevision,
        changedProviders: [],
        status,
      };
    }

    applyingModels = true;
    broadcastIfChanged();
    try {
      const outcome = await applyVerifiedCatalogue({
        indexUrl: pointer.url,
        expectedIndexSha256: pointer.sha256,
        allowOrigin,
      });
      if (!outcome.ok) {
        noteError(outcome.kind, outcome.reason);
        const status = broadcastIfChanged();
        return {
          ok: false,
          code: outcome.kind,
          reason: outcome.reason,
          status,
        };
      }
      const updatedRevision = outcome.change?.revision ?? readCurrentCatalogue().revision;
      if (updatedRevision < pointer.revision) {
        const reason = `Model list update did not advance to verified revision ${pointer.revision}.`;
        noteError("invalid", reason);
        const status = broadcastIfChanged();
        return {
          ok: false,
          code: "invalid",
          reason,
          status,
        };
      }
      const state = loadState();
      clearErrorAndRecordChecked(state, {
        currentModelsPublishedAt: pointer.publishedAt,
        currentModelsRevision: updatedRevision,
      });
      const status = broadcastIfChanged();
      return {
        ok: true,
        applied: outcome.applied,
        revision: updatedRevision,
        previousRevision,
        changedProviders: outcome.change?.providers ?? [],
        status,
      };
    } finally {
      applyingModels = false;
      const finalStatus = broadcastIfChanged();
      void notifyStatusUpdated(finalStatus);
    }
  }

  function start(): void {
    active = true;
    unregisterConfigReload?.();
    unregisterConfigReload = registerUpdatesConfigReloadListener(() => {
      reloadPolicy({ triggerCheckIfEnabled: true, clearSnooze: true });
    });
    syncMaintenanceRegistration();
    void notifyStatusUpdated(buildStatus());
  }

  function stop(): void {
    active = false;
    if (unregisterConfigReload) {
      const disposeReload = unregisterConfigReload;
      unregisterConfigReload = null;
      disposeReload();
    }
    if (unregisterJob) {
      const dispose = unregisterJob;
      unregisterJob = null;
      dispose();
    }
  }

  return {
    getStatus: buildStatus,
    checkNow,
    dismissChoicePrompt,
    reloadPolicy,
    previewModels,
    applyModels,
    start,
    stop,
  };
}

// ── Process-wide gateway singleton ──────────────────────────────────────────

type GatewayUpdatesSlot = {
  coordinator: UpdatesCoordinator | null;
};

const GATEWAY_UPDATES_SLOT_KEY = Symbol.for("player-one.gateway.updates-coordinator");

function gatewaySlot(): GatewayUpdatesSlot {
  return resolveGlobalSingleton<GatewayUpdatesSlot>(GATEWAY_UPDATES_SLOT_KEY, () => ({ coordinator: null }));
}

/** Returns the active gateway coordinator, or null if the gateway has not started it. */
export function getGatewayUpdatesCoordinator(): UpdatesCoordinator | null {
  return gatewaySlot().coordinator;
}

/** Replaces the active coordinator for tests (returns a restore function). */
export function setGatewayUpdatesCoordinatorForTests(coordinator: UpdatesCoordinator | null): () => void {
  const slot = gatewaySlot();
  const previous = slot.coordinator;
  slot.coordinator = coordinator;
  return () => {
    slot.coordinator = previous;
  };
}

/** Reads the current updates status without touching the network (falls back to
 * an on-demand read-only coordinator when called outside a running gateway).
 */
export function getUpdatesStatusSnapshot(): UpdatesStatusSnapshot {
  const activeCoordinator = gatewaySlot().coordinator;
  if (activeCoordinator) {
    return activeCoordinator.getStatus();
  }
  return createUpdatesCoordinator().getStatus();
}

/**
 * Starts the gateway's single updates coordinator and returns its stop disposer.
 * Never throws; before a choice on self-hosted installations, fetches only
 * signed model updates (never Arc version metadata or notices).
 */
export function startGatewayUpdatesCoordinator(params: {
  broadcast: UpdatesBroadcastFn;
  log: UpdatesLogger;
  env?: NodeJS.ProcessEnv;
  onStatusUpdated?: UpdatesCoordinatorDeps["onStatusUpdated"];
  onNotices?: UpdatesCoordinatorDeps["onNotices"];
}): () => void {
  const slot = gatewaySlot();
  slot.coordinator?.stop();
  const coordinator = createUpdatesCoordinator({
    broadcast: params.broadcast,
    log: params.log,
    env: params.env,
    onCatalogueUpdated: (change) => reloadAfterModelCatalogueChange(change, params.log),
    onStatusUpdated: params.onStatusUpdated,
    onNotices: params.onNotices,
  });
  slot.coordinator = coordinator;
  coordinator.start();
  return () => {
    coordinator.stop();
    if (slot.coordinator === coordinator) {
      slot.coordinator = null;
    }
  };
}
