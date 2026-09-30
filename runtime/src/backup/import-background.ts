// Preview, plan and apply for the Restore tab: in the background, with the
// full restore's blockers, the v7 resolution and the plan digest.
//
// The browser gives up on a request after 30 seconds (`REQUEST_TIMEOUT_MS`,
// ui/src/gateway/requestError.ts), and a full backup's preview (every part
// read and hashed) and apply (every applier) take minutes. So
// `backup.import.preview` and `backup.import.apply` start the work and return
// at once, and the page follows `backup.import.status`. The apply itself is
// unchanged: one SQLite transaction and the in-memory undo of the existing
// import (import-run.ts); on a fresh, paused instance nothing else competes
// for the lock.
//
// A backup that carries the `instance` entity is a full restore, allowed only
// into a fresh instance (fresh-check.ts). On an instance in use its preview
// says why and the same upload can still go through Import chosen items: the
// merge, with the `instance` entity left out of the selection.
//
// Plan: planning/backup-restore/full-export-import.md ("Restore", "Versions").

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { VERSION } from "../version.js";
import { writeAudit } from "./audit.js";
import { checkFresh, type FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_ID,
  INSTANCE_ENTITY_TYPE,
  type EntityTypeV7,
  type FinishChecklistItem,
  type FreshCheckResult,
  type HeldItem,
  type ImportPlanResponse,
  type ImportPreviewSummary,
  type ImportResolutionV7,
  type InstanceBundle,
  type ManifestSummaryV7,
  type PreviewBlocker,
  type RestoreHold,
} from "./full-contracts.js";
import { readMasterManifest, safeStagingPath } from "./import-archive.js";
import { planImport } from "./import-plan.js";
import { applyImport, previewImport, type ApplyImportResult } from "./import-run.js";
import { countStagedParts, importStagingDir } from "./import-staging.js";
import type { EntityDiff, ImportDiff, ImportResolution } from "./import-types.js";
import type { VaultImportSummary } from "./instance-vault.js";
import { SUPPORTED_BACKUP_SCHEMA_VERSIONS, type MasterManifest } from "./manifest.js";
import type { ImportPlan } from "./planner.js";
import { getImport, updateImportStatus, type ImportRecord } from "./registry.js";
import { RestoreHoldCollector } from "./restore-hold.js";
import { requestRestoreRestart } from "./restore-restart.js";
import { patchRestoreState, readRestoreState } from "./restore-state.js";

const log = getTaggedLogger("backup-restore");

/** The key of the `instance` singleton in a selection or a plan. */
export const INSTANCE_ENTITY_KEY = `${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_ID}`;

/** A refusal an RPC handler turns into its error code. */
export class RestoreRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RestoreRequestError";
  }
}

// ---------------------------------------------------------------------------
// Versions and blockers
// ---------------------------------------------------------------------------

const NEWEST_SUPPORTED_SCHEMA = Math.max(...SUPPORTED_BACKUP_SCHEMA_VERSIONS);

/** A blocker that only stops the `instance` part: Import chosen items without it may still proceed. */
function instanceOnly(blocker: PreviewBlocker): boolean {
  return blocker.detail !== null && blocker.detail.instanceOnly === true;
}

/** The blockers that stop a resolution, given whether it selects the `instance` part. */
export function effectiveBlockers(blockers: readonly PreviewBlocker[], instanceSelected: boolean): PreviewBlocker[] {
  return blockers.filter((blocker) => instanceSelected || !instanceOnly(blocker));
}

async function compareReleases(a: string, b: string): Promise<number> {
  const { compareSemver } = await import("../update-gate/semver.js");
  return compareSemver(a, b);
}

/** The version and freshness blockers of an archive's `instance` part. */
export async function instancePartBlockers(params: {
  sourceRuntimeVersion: string;
  fresh: FreshCheckResult;
  runtimeVersion?: string;
  oldestMigrationRelease?: string | null;
}): Promise<PreviewBlocker[]> {
  const runtimeVersion = params.runtimeVersion ?? VERSION;
  const blockers: PreviewBlocker[] = [];
  if ((await compareReleases(params.sourceRuntimeVersion, runtimeVersion)) > 0) {
    blockers.push({
      code: "too_new",
      detail: { instanceOnly: true, sourceRuntimeVersion: params.sourceRuntimeVersion, runtimeVersion },
    });
  }
  const oldest =
    params.oldestMigrationRelease !== undefined
      ? params.oldestMigrationRelease
      : (await import("../migrations/index.js")).oldestRegisteredMigrationRelease();
  if (oldest && (await compareReleases(params.sourceRuntimeVersion, oldest)) < 0) {
    blockers.push({
      code: "too_old",
      detail: { instanceOnly: true, sourceRuntimeVersion: params.sourceRuntimeVersion, oldestSupported: oldest },
    });
  }
  if (!params.fresh.fresh) {
    blockers.push({ code: "not_fresh", detail: { instanceOnly: true, findings: params.fresh.findings } });
  }
  return blockers;
}

function deriveSummary(master: MasterManifest, hasInstance: boolean): ManifestSummaryV7 {
  const withSummary = master as MasterManifest & { summary?: ManifestSummaryV7 };
  if (withSummary.summary) {
    return withSummary.summary;
  }
  const counts: Partial<Record<EntityTypeV7, number>> = {};
  let restoredBytes = 0;
  for (const entity of master.entities) {
    counts[entity.type as EntityTypeV7] = (counts[entity.type as EntityTypeV7] ?? 0) + 1;
    restoredBytes += entity.bytes ?? 0;
  }
  return {
    sourceRuntimeVersion: master.platformVersion,
    sourceInstanceLabel: null,
    counts,
    restoredBytes,
    hasInstanceEntity: hasInstance,
    includesSecrets: master.flags.includeSecrets, // secret-scan-ok: a flag field, not a credential
    encrypted: false,
  };
}

function readInstanceBundle(stagingDir: string, master: MasterManifest): InstanceBundle {
  const entity = master.entities.find((candidate) => (candidate.type as string) === INSTANCE_ENTITY_TYPE);
  const path = entity?.path || INSTANCE_ARCHIVE_PATHS.primary;
  return JSON.parse(readFileSync(safeStagingPath(stagingDir, path), "utf-8")) as InstanceBundle;
}

/** Builds the preview summary of a previewed import. */
export async function buildPreviewSummary(
  importId: string,
  diff: ImportDiff,
  options: {
    freshSources?: Partial<FreshCheckSources>;
    runtimeVersion?: string;
    oldestMigrationRelease?: string | null;
  } = {},
): Promise<ImportPreviewSummary> {
  const stagingDir = importStagingDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) {
    throw new Error("master manifest missing");
  }
  const fullRestore = master.entities.some((entity) => (entity.type as string) === INSTANCE_ENTITY_TYPE);
  const blockers: PreviewBlocker[] = [];
  if (!diff.schemaVersionOk && diff.schemaVersion > NEWEST_SUPPORTED_SCHEMA) {
    blockers.push({
      code: "too_new",
      detail: { schemaVersion: diff.schemaVersion, newestSupported: NEWEST_SUPPORTED_SCHEMA },
    });
  }
  let fresh: FreshCheckResult | null = null;
  if (fullRestore) {
    fresh = await checkFresh(options.freshSources);
    const bundle = readInstanceBundle(stagingDir, master);
    blockers.push(
      ...(await instancePartBlockers({
        sourceRuntimeVersion: bundle.sourceRuntimeVersion,
        fresh,
        runtimeVersion: options.runtimeVersion,
        oldestMigrationRelease: options.oldestMigrationRelease,
      })),
    );
  }
  return {
    summary: deriveSummary(master, fullRestore),
    fullRestore,
    fresh,
    blockers,
    counts: {
      new: diff.entities.filter((entity) => entity.action === "new").length,
      collision: diff.entities.filter((entity) => entity.action === "collision").length,
      missingDep: diff.entities.filter((entity) => entity.action === "missing_dep").length,
    },
    projectMappings: diff.projectMappings,
    requiresTargetProject: diff.requiresTargetProject,
    projects: diff.projects,
  };
}

// ---------------------------------------------------------------------------
// The v7 resolution and the plan digest
// ---------------------------------------------------------------------------

/**
 * Turns the v7 resolution (a default collision rule with exceptions and a
 * selection mode) into the workbench's resolution, against the previewed diff,
 * so nothing the client sends scales with the archive.
 */
export function resolveV7Resolution(resolution: ImportResolutionV7, diff: readonly EntityDiff[]): ImportResolution {
  const collisionRules = new Set(["overwrite", "skip"]);
  if (!collisionRules.has(resolution.defaultCollision)) {
    throw new RestoreRequestError(
      "invalid_resolution",
      `unsupported collision rule: ${String(resolution.defaultCollision)}`,
    );
  }
  for (const [key, rule] of Object.entries(resolution.collisionExceptions ?? {})) {
    if (!collisionRules.has(rule)) {
      throw new RestoreRequestError("invalid_resolution", `unsupported collision rule for ${key}: ${String(rule)}`);
    }
  }
  const keys = diff.map((entity) => `${entity.type}:${entity.id}`);
  const known = new Set(keys);
  let selectedEntityKeys: string[] | undefined;
  if (resolution.selection.mode === "all") {
    const except = new Set(resolution.selection.except);
    selectedEntityKeys = except.size === 0 ? undefined : keys.filter((key) => !except.has(key));
  } else {
    for (const key of resolution.selection.ids) {
      if (!known.has(key)) {
        throw new RestoreRequestError("invalid_resolution", `selected entity not in the archive: ${key}`);
      }
    }
    selectedEntityKeys = [...new Set(resolution.selection.ids)];
  }
  const perEntity: ImportResolution["perEntity"] = {};
  for (const entity of diff) {
    if (entity.action !== "collision") {
      continue;
    }
    const key = `${entity.type}:${entity.id}`;
    perEntity[key] = resolution.collisionExceptions?.[key] ?? resolution.defaultCollision;
  }
  const {
    defaultCollision: _defaultCollision,
    collisionExceptions: _collisionExceptions,
    selection: _selection,
    ...rest
  } = resolution;
  return { ...rest, perEntity, ...(selectedEntityKeys ? { selectedEntityKeys } : {}) };
}

/** True when a resolution selects the `instance` part. */
export function selectsInstance(resolution: ImportResolution, diff: readonly EntityDiff[]): boolean {
  const inArchive = diff.some((entity) => `${entity.type}:${entity.id}` === INSTANCE_ENTITY_KEY);
  if (!inArchive) {
    return false;
  }
  return resolution.selectedEntityKeys === undefined || resolution.selectedEntityKeys.includes(INSTANCE_ENTITY_KEY);
}

/** Digest of the server-held plan: what apply must present, so a drifted target is refused. */
export function planDigestOf(plan: ImportPlan | null, resolution: ImportResolution): string {
  return createHash("sha256").update(JSON.stringify({ plan, resolution })).digest("hex");
}

function diffOf(rec: ImportRecord): EntityDiff[] {
  return rec.diffJson ? (JSON.parse(rec.diffJson) as EntityDiff[]) : [];
}

function requirePreviewed(importId: string): ImportRecord {
  const rec = getImport(importId);
  if (!rec) {
    throw new RestoreRequestError("not_found", "import not found");
  }
  if (rec.status !== "previewed") {
    throw new RestoreRequestError("not_previewed", `import not previewed: ${rec.status}`);
  }
  return rec;
}

function assertNotBlocked(rec: ImportRecord, resolution: ImportResolution): boolean {
  const preview = readRestoreState(rec).preview;
  const instanceSelected = selectsInstance(resolution, diffOf(rec));
  const blocking = effectiveBlockers(preview?.blockers ?? [], instanceSelected);
  if (blocking.length > 0) {
    throw new RestoreRequestError(
      blocking[0].code,
      `the restore is blocked: ${blocking.map((b) => b.code).join(", ")}`,
    );
  }
  return instanceSelected;
}

/** `backup.import.plan`: builds and keeps the plan, and returns its digest and counts. */
export function planImportV7(importId: string, resolutionV7: ImportResolutionV7): ImportPlanResponse {
  const rec = requirePreviewed(importId);
  const resolution = resolveV7Resolution(resolutionV7, diffOf(rec));
  assertNotBlocked(rec, resolution);
  const plan = planImport(importId, resolution);
  const planDigest = planDigestOf(plan, resolution);
  patchRestoreState(importId, { plan: { digest: planDigest, resolution: resolutionV7 } });
  const counts = { create: 0, overwrite: 0, keep: 0, skip: 0 };
  for (const entity of plan?.entities ?? []) {
    counts[entity.operation]++;
  }
  return {
    planDigest,
    counts: {
      ...counts,
      memberships: plan?.memberships.length ?? 0,
      foldSourceConnections: plan?.foldSourceConnections.length ?? 0,
    },
    warnings: plan?.warnings ?? [],
  };
}

// ---------------------------------------------------------------------------
// Background preview and apply
// ---------------------------------------------------------------------------

/** Work still running in this process, so a second request for the same import is refused rather than doubled. */
const running = new Map<string, Promise<void>>();

/** Awaits an import's background work, if any: for tests and the restart path. */
export async function settledBackgroundWork(importId: string): Promise<void> {
  await running.get(importId);
}

function runInBackground(importId: string, work: () => Promise<void>): void {
  const task = work()
    .catch((error: unknown) => {
      log.warn({ evt: "restore-background-failed", importId, error: String(error) }, "background restore work failed");
    })
    .finally(() => {
      running.delete(importId);
    });
  running.set(importId, task);
}

/** `backup.import.preview`: starts the preview and returns; it lands in `backup.import.status`. */
export function startPreview(
  importId: string,
  options: {
    freshSources?: Partial<FreshCheckSources>;
    runtimeVersion?: string;
    oldestMigrationRelease?: string | null;
  } = {},
): void {
  const rec = getImport(importId);
  if (!rec) {
    throw new RestoreRequestError("not_found", "import not found");
  }
  if (running.has(importId) || rec.status === "previewing" || rec.status === "applying") {
    throw new RestoreRequestError("busy", `import is busy: ${rec.status}`);
  }
  // An upload whose status never flipped to staged may still be complete
  // (parts arrived out of order); the preview promotes it. Anything else
  // incomplete is refused now rather than failing in the background.
  const complete =
    rec.status === "uploading" &&
    rec.partCount !== null &&
    countStagedParts(importStagingDir(importId)) >= rec.partCount;
  if (rec.status !== "staged" && rec.status !== "previewed" && !complete) {
    throw new RestoreRequestError("not_staged", `import not staged: ${rec.status}`);
  }
  const previous = rec.status;
  updateImportStatus(importId, "previewing", { error: null });
  patchRestoreState(importId, { phase: "previewing", preview: null, plan: null });
  runInBackground(importId, async () => {
    try {
      const diff = await previewImport(importId);
      const preview = await buildPreviewSummary(importId, diff, options);
      patchRestoreState(importId, { phase: "previewing", preview });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      updateImportStatus(importId, previous === "uploading" ? "uploading" : "staged", { error: message });
      patchRestoreState(importId, { phase: "checking", preview: null });
      throw error;
    }
  });
}

/** What the Finish setting up checklist starts with after a full restore. */
export function buildFinishChecklist(params: {
  importId: string;
  held: readonly HeldItem[];
  includesSecrets: boolean;
  omitted: InstanceBundle["omitted"];
  vaultSkipped?: readonly VaultImportSummary["skippedItems"][number][];
}): FinishChecklistItem[] {
  const items: FinishChecklistItem[] = [];
  if (params.held.length > 0) {
    items.push({
      kind: "goLive",
      label: "Stop the old instance, then press Go live",
      link: `/admin/backups/restore?import=${params.importId}`,
      done: false,
      detail: `${params.held.length} item(s) are paused until Go live.`,
    });
  }
  for (const item of params.omitted.vaultItems) {
    items.push({
      kind: "reenterVaultItem",
      label: `Re-enter "${item.title}" in the vault`,
      link: null,
      done: false,
      detail: item.kind,
    });
  }
  // Items the vault's own import left out; a platform-managed one is the
  // target's own and needs nothing.
  for (const item of params.vaultSkipped ?? []) {
    if (item.reason !== "managed") {
      items.push({
        kind: "reenterVaultItem",
        label: `Re-enter "${item.title}" in the vault`,
        link: null,
        done: false,
        detail: item.reason,
      });
    }
  }
  if (!params.includesSecrets) {
    for (const held of params.held) {
      if (held.kind === "channelAccount") {
        items.push({
          kind: "reconnectChannel",
          label: `Reconnect ${held.channel} (${held.accountId})`,
          link: null,
          done: false,
          detail: null,
        });
      }
    }
    if (params.omitted.secretStores.some((key) => key.includes("api_keys"))) {
      items.push({ kind: "reissueApiKey", label: "Issue new API keys", link: null, done: false, detail: null });
    }
    if (params.omitted.secretStores.some((key) => !key.includes("api_keys"))) {
      items.push({
        kind: "reconnectAccount",
        label: "Reconnect provider accounts",
        link: null,
        done: false,
        detail: null,
      });
    }
  }
  items.push({
    kind: "reindexing",
    label: "Search and memory indexes are rebuilt after the restart",
    link: null,
    done: false,
    detail: null,
  });
  return items;
}

/** Test seams for the apply's side effects. */
export interface StartApplyOptions {
  /** Asks for the restart that finishes a full restore (default: restore-restart.ts). */
  requestRestart?: (importId: string) => Promise<"restarting" | "manual">;
  now?: () => Date;
}

/**
 * `backup.import.apply`: checks the plan digest and the blockers, starts the
 * apply and returns; progress lands in `backup.import.status`. The password
 * check runs in the RPC handler, before this.
 */
export function startApply(
  importId: string,
  request: { resolution: ImportResolutionV7; planDigest: string; actor?: string },
  options: StartApplyOptions = {},
): void {
  if (running.has(importId)) {
    throw new RestoreRequestError("busy", "import is busy");
  }
  const rec = requirePreviewed(importId);
  const diff = diffOf(rec);
  const resolution = resolveV7Resolution(request.resolution, diff);
  const fullRestore = assertNotBlocked(rec, resolution);
  const plan = planImport(importId, resolution);
  if (planDigestOf(plan, resolution) !== request.planDigest) {
    throw new RestoreRequestError("plan_changed", "the import target changed after review; rebuild the import plan");
  }
  const now = options.now ?? (() => new Date());
  const total = plan
    ? plan.entities.filter((entity) => entity.operation !== "skip" && entity.operation !== "keep").length
    : diff.length;
  patchRestoreState(importId, { phase: "applying", progress: { entitiesDone: 0, entitiesTotal: total } });
  const hold = fullRestore ? new RestoreHoldCollector() : undefined;
  runInBackground(importId, async () => {
    let result: ApplyImportResult;
    try {
      result = await applyImport(
        importId,
        { ...resolution, ...(plan ? { expectedPlan: plan } : {}) },
        {
          hold,
          onProgress: (entitiesDone) => {
            patchRestoreState(importId, { progress: { entitiesDone, entitiesTotal: total } });
          },
        },
      );
    } catch (error) {
      // applyImport already recorded failed or needs_attention and rolled back.
      patchRestoreState(importId, { phase: "done" });
      throw error;
    }
    const staged = result.instanceRestore;
    if (!staged) {
      patchRestoreState(importId, { phase: "done" });
      return;
    }
    const held = [...(hold?.items ?? []), ...staged.held];
    const restoreHold: RestoreHold = { importId, createdAt: now().toISOString(), items: held, releasedAt: null };
    patchRestoreState(importId, {
      phase: "restarting",
      hold: restoreHold,
      checklist: buildFinishChecklist({
        importId,
        held,
        includesSecrets: staged.includesSecrets, // secret-scan-ok: a flag field, not a credential
        omitted: staged.omitted,
        vaultSkipped: staged.vaultSkipped,
      }),
    });
    const mode = await (options.requestRestart ?? requestRestoreRestart)(importId);
    writeAudit(request.actor ?? rec.createdBy, "import.restart", importId, { held: held.length, mode });
  });
}
