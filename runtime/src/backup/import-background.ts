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
// Whether an apply is a full restore is read from the PLAN it builds (does it
// apply the `instance` part?), never from the selection, and the planner never
// adds the `instance` part through a dependency. A full restore's apply runs
// the fresh check and the instance part's other checks again, so a preview
// made before the instance changed, or none at all, never lets it through.
// The preview also lists what the restore brings that runs code or grants
// access, what the source left behind, and whether every part was encrypted
// (read from the parts, not the manifest).
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore", "Versions").

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { A2A_CONNECTIONS_PATHS } from "../a2a/contract.js";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { listProjects } from "../projects/store.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { chatKindOf } from "../sessions/session-key-utils.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { VERSION } from "../version.js";
import type { PreparedInstanceRestore } from "./apply-instance.js";
import { hasApplier } from "./apply.js";
import { writeAudit } from "./audit.js";
import { checkFresh, type FreshCheckOwnTraces, type FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_ID,
  INSTANCE_ENTITY_TYPE,
  censusKey,
  type EntityTypeV7,
  type FinishChecklistItem,
  type FreshCheckResult,
  type HeldItem,
  type ImportChatKind,
  type ImportPlanResponse,
  type ImportPreviewSummary,
  type ImportResolutionV7,
  type InstanceBundle,
  type ManifestSummaryV7,
  type PreviewBlocker,
  type PreviewItemProblem,
  type ReplacedBuiltIns,
  type RestoreAccessStore,
} from "./full-contracts.js";
import { StagedArchive, isAgeFile, safeStagingPath } from "./import-archive.js";
import { planAppliesInstance, planImport, wholeRestoreOverwrites } from "./import-plan.js";
import { applyImport, previewImport, type ApplyImportResult } from "./import-run.js";
import {
  countStagedParts,
  importExtractDir,
  importStagingDir,
  isImportEncrypted,
  listStagedPartPaths,
  readMasterManifest,
} from "./import-staging.js";
import type { EntityDiff, ImportDiff, ImportResolution } from "./import-types.js";
import { forgetImportUnlock, isImportUnlocked } from "./import-unlock.js";
import type { VaultImportSummary } from "./instance-vault.js";
import { emitImportEvent } from "./job-events.js";
import { notifyBackupJobEnded } from "./job-notice.js";
import { SUPPORTED_BACKUP_SCHEMA_VERSIONS, isMasterManifestV2, type MasterManifest } from "./manifest.js";
import { expandImportResolution } from "./paging.js";
import type { ImportPlan } from "./planner.js";
import { getImport, setImportStartedBySessionKeyIfUnset, updateImportStatus, type ImportRecord } from "./registry.js";
import { BRINGS_FILES, describeRestoreBrings, workspacePluginNames } from "./restore-brings.js";
import { replacedBuiltIns } from "./restore-builtins.js";
import { bundleCensusProblems } from "./restore-census.js";
import { RestoreHoldCollector, sameA2aOrigin } from "./restore-hold.js";
import {
  appendUnwrittenLeftOut,
  countFullRestoreLeftOut,
  emptyFullRestoreLeftOut,
  resolveFullRestoreLeftOut,
} from "./restore-kept-items.js";
import { requestRestoreRestart } from "./restore-restart.js";
import { resolveRestoreRoots, type RestoreRootDirs } from "./restore-roots.js";
import { patchRestoreState, readRestoreState } from "./restore-state.js";
import { archiveVersionProblems } from "./version-gate.js";

const log = getTaggedLogger("backup-restore");

/** The key of the `instance` singleton in a selection or a plan. */
export const INSTANCE_ENTITY_KEY = `${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_ID}`;

/** True only for the `instance:instance` singleton entity, never a hand-made `instance:<other id>`. */
export function isInstanceSingleton(entity: { type: string; id: string }): boolean {
  return entity.type === INSTANCE_ENTITY_TYPE && entity.id === INSTANCE_ENTITY_ID;
}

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

/** The most left-behind stores a preview names; the rest are counted (`leftBehindCount`). */
export const MAX_LEFT_BEHIND_LISTED = 200;
/** The most items a preview names as ones it cannot restore; the rest are counted (`itemProblemCount`). */
export const MAX_ITEM_PROBLEMS_LISTED = 200;
/** The longest left-behind name a preview keeps, in characters. */
const MAX_LEFT_BEHIND_NAME = 512;

/** A blocker that only stops the `instance` part: Import chosen items without it may still proceed. */
function instanceOnly(blocker: PreviewBlocker): boolean {
  return blocker.detail !== null && blocker.detail.instanceOnly === true;
}

/** The blockers that stop a resolution, given whether it selects the `instance` part. */
export function effectiveBlockers(blockers: readonly PreviewBlocker[], instanceSelected: boolean): PreviewBlocker[] {
  return blockers.filter((blocker) => instanceSelected || !instanceOnly(blocker));
}

/** The version and freshness blockers of an archive's `instance` part. */
export async function instancePartBlockers(params: {
  sourceRuntimeVersion: string;
  fresh: FreshCheckResult;
  runtimeVersion?: string;
  oldestMigrationRelease?: string | null;
}): Promise<PreviewBlocker[]> {
  const { sourceRuntimeVersion } = params;
  const runtimeVersion = params.runtimeVersion ?? VERSION;
  const oldest =
    params.oldestMigrationRelease !== undefined
      ? params.oldestMigrationRelease
      : (await import("../migrations/index.js")).oldestRegisteredMigrationRelease();
  const problems = await archiveVersionProblems({
    sourceRuntimeVersion,
    runtimeVersion,
    oldestMigrationRelease: oldest,
  });
  const blockers: PreviewBlocker[] = problems.map((code) => ({
    code,
    detail:
      code === "too_new"
        ? { instanceOnly: true, sourceRuntimeVersion, runtimeVersion }
        : { instanceOnly: true, sourceRuntimeVersion, oldestSupported: oldest },
  }));
  if (!params.fresh.fresh) {
    blockers.push({ code: "not_fresh", detail: { instanceOnly: true, findings: params.fresh.findings } });
  }
  return blockers;
}

function countUniqueManifestEntities(master: MasterManifest): {
  counts: Partial<Record<EntityTypeV7, number>>;
  restoredBytes: number;
} {
  const counts: Partial<Record<EntityTypeV7, number>> = {};
  const seen = new Set<string>();
  let restoredBytes = 0;
  for (const entity of master.entities) {
    const key = `${entity.type}:${entity.id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    counts[entity.type] = (counts[entity.type] ?? 0) + 1;
    restoredBytes += entity.bytes ?? 0;
  }
  return { counts, restoredBytes };
}

function deriveSummary(master: MasterManifest, hasInstance: boolean): ManifestSummaryV7 {
  // Always derive per-type counts from `master.entities` (each item once)
  // rather than trusting a file's self-reported `summary.counts`.
  const { counts, restoredBytes } = countUniqueManifestEntities(master);
  const withSummary = master as MasterManifest & { summary?: ManifestSummaryV7 };
  if (withSummary.summary) {
    return {
      ...withSummary.summary,
      counts,
      hasInstanceEntity: hasInstance,
    };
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

function readInstanceBundle(extractDir: string, master: MasterManifest): InstanceBundle {
  const entity = master.entities.find(isInstanceSingleton);
  if (!entity) {
    throw new Error("instance bundle entity missing");
  }
  const path = entity.path || INSTANCE_ARCHIVE_PATHS.primary;
  return JSON.parse(readFileSync(safeStagingPath(extractDir, path), "utf-8")) as InstanceBundle;
}

/** True when every staged part is an `age` file: read from the parts themselves, never from the manifest. */
export async function stagedPartsEncrypted(importId: string): Promise<boolean> {
  const parts = listStagedPartPaths(importId);
  if (parts.length === 0) {
    return false;
  }
  for (const part of parts) {
    if (!(await isAgeFile(part.path))) {
      return false;
    }
  }
  return true;
}

/**
 * What stops the `instance` part whatever the instance holds: a bundle that
 * asks for a write the census does not allow, or one that says it carries
 * secrets from an archive that is not encrypted (Player One encrypts every backup
 * with secrets, so such an archive is not one it made).
 *
 * A bundle a newer build made (`fromNewerBuild`) is not held to this build's
 * bundle version or census, which cannot know the stores a later build added:
 * its `too_new` blocker already refuses the restore, and says to update first.
 */
export function instanceIntegrityBlockers(
  bundle: InstanceBundle,
  encrypted: boolean,
  options: { fromNewerBuild: boolean },
): PreviewBlocker[] {
  const problems: string[] = [];
  if (!options.fromNewerBuild) {
    problems.push(
      ...(bundle?.bundleVersion === 1
        ? bundleCensusProblems(bundle, resolveRestoreRoots())
        : ["unsupported bundle version"]),
    );
  }
  if (bundle?.includesSecrets === true && !encrypted) {
    problems.push("the backup says it includes secrets, but its parts are not encrypted");
  }
  return problems.length > 0
    ? [{ code: "integrity", detail: { instanceOnly: true, problems: problems.slice(0, 10) } }]
    : [];
}

/** Reads one small JSON entry of the staged parts, or null. */
async function readArchivedJson(archive: StagedArchive, name: string | undefined): Promise<unknown> {
  if (!name || !archive.has(name)) {
    return null;
  }
  try {
    return JSON.parse((await archive.readBuffer(name, 16 * 1024 * 1024)).toString("utf-8")) as unknown;
  } catch {
    return null;
  }
}

/** The executable and access-granting stores a full restore brings (restore-brings.ts). */
async function readRestoreBrings(
  importId: string,
  exportId: string | null,
  bundle: InstanceBundle,
  roots: RestoreRootDirs,
): Promise<RestoreAccessStore[]> {
  const archivePathOf = (file: { root: string; path: string }): string | undefined =>
    bundle.files.find((entry) => entry.root === file.root && entry.path === file.path)?.archivePath;
  const archive = await StagedArchive.open(importId, listStagedPartPaths(importId), exportId);
  try {
    return describeRestoreBrings({
      bundle,
      roots,
      config: await readArchivedJson(archive, bundle.configKeys.length > 0 ? INSTANCE_ARCHIVE_PATHS.config : undefined),
      siteMounts: await readArchivedJson(archive, archivePathOf(BRINGS_FILES.siteMounts)),
      execApprovals: await readArchivedJson(archive, archivePathOf(BRINGS_FILES.execApprovals)),
      a2aSameOrigin: sameA2aOrigin(bundle.sourceA2aOrigin, resolveA2aExpectedOrigin()),
      workspacePlugins: workspacePluginNames(archive.entries("workspaces/")),
    });
  } finally {
    archive.close();
  }
}

/** Every blocker of a full restore's `instance` part, read fresh: versions, freshness and integrity. */
async function freshInstanceBlockers(
  importId: string,
  options: {
    freshSources?: Partial<FreshCheckSources>;
    ownTraces?: FreshCheckOwnTraces;
    runtimeVersion?: string;
    oldestMigrationRelease?: string | null;
  },
): Promise<{ fresh: FreshCheckResult; blockers: PreviewBlocker[]; bundle: InstanceBundle; encrypted: boolean }> {
  const stagingDir = importStagingDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) {
    throw new Error("master manifest missing");
  }
  const bundle = readInstanceBundle(importExtractDir(importId), master);
  const encrypted = await stagedPartsEncrypted(importId);
  const fresh = await checkFresh(options.freshSources, undefined, options.ownTraces);
  const partBlockers = await instancePartBlockers({
    sourceRuntimeVersion: bundle.sourceRuntimeVersion,
    fresh,
    runtimeVersion: options.runtimeVersion,
    oldestMigrationRelease: options.oldestMigrationRelease,
  });
  const fromNewerBuild = partBlockers.some((blocker) => blocker.code === "too_new");
  const blockers = [...partBlockers, ...instanceIntegrityBlockers(bundle, encrypted, { fromNewerBuild })];
  return { fresh, blockers, bundle, encrypted };
}

/** Items the preview cannot restore, as kept on the import: names and ids from the archive cut to a bounded length. */
function boundedItemProblems(items: readonly PreviewItemProblem[]): PreviewItemProblem[] {
  return items.map((item) => ({
    ...item,
    id: item.id.slice(0, MAX_LEFT_BEHIND_NAME),
    name: item.name.slice(0, MAX_LEFT_BEHIND_NAME),
  }));
}

/** Builds the preview summary of a previewed import. */
export async function buildPreviewSummary(
  importId: string,
  diff: ImportDiff,
  options: {
    freshSources?: Partial<FreshCheckSources>;
    ownTraces?: FreshCheckOwnTraces;
    runtimeVersion?: string;
    oldestMigrationRelease?: string | null;
  } = {},
): Promise<ImportPreviewSummary> {
  const stagingDir = importStagingDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) {
    throw new Error("master manifest missing");
  }
  const fullRestore = master.entities.some(isInstanceSingleton);
  const blockers: PreviewBlocker[] = [];
  if (!diff.schemaVersionOk && diff.schemaVersion > NEWEST_SUPPORTED_SCHEMA) {
    blockers.push({
      code: "too_new",
      detail: { schemaVersion: diff.schemaVersion, newestSupported: NEWEST_SUPPORTED_SCHEMA },
    });
  }
  let fresh: FreshCheckResult | null = null;
  let brings: RestoreAccessStore[] = [];
  let leftBehind: string[] = [];
  let leftBehindCount = 0;
  let replacesBuiltIns: ReplacedBuiltIns | null = null;
  let encrypted: boolean;
  // The `instance` part itself cannot be read: the backup cannot be restored
  // whole, and Import chosen items, which leaves that part out, still can.
  const instanceProblem = diff.itemProblems.find(isInstanceSingleton);
  if (instanceProblem) {
    encrypted = await stagedPartsEncrypted(importId);
    blockers.push({
      code: "integrity",
      detail: { instanceOnly: true, problems: [`the instance settings cannot be read (${instanceProblem.problem})`] },
    });
  } else if (fullRestore) {
    const checked = await freshInstanceBlockers(importId, options);
    fresh = checked.fresh;
    encrypted = checked.encrypted;
    blockers.push(...checked.blockers);
    const bundle = checked.bundle;
    const unclassified = Array.isArray(bundle.unclassified)
      ? bundle.unclassified.filter((item): item is string => typeof item === "string")
      : [];
    // Kept on the import and sent on every poll: a few hundred names, and the count.
    leftBehind = unclassified.slice(0, MAX_LEFT_BEHIND_LISTED).map((item) => item.slice(0, MAX_LEFT_BEHIND_NAME));
    leftBehindCount = unclassified.length;
    // Read only from a bundle this build has checked: a newer build's is not.
    if (!blockers.some((blocker) => blocker.code === "integrity" || blocker.code === "too_new")) {
      brings = await readRestoreBrings(importId, master.exportId ?? null, bundle, resolveRestoreRoots());
    }
    // What the restore writes over of this instance's built-in items, from
    // the plan it will run: the review lists it before the operator confirms.
    if (isMasterManifestV2(master)) {
      replacesBuiltIns = replacedBuiltIns(wholeRestoreOverwrites(master, diff.entities, importExtractDir(importId)));
    }
  } else {
    encrypted = await stagedPartsEncrypted(importId);
  }
  const chatKindCounts: Record<ImportChatKind, number> = { cron: 0, helper: 0, user: 0 };
  const orphanAgentCounts: Partial<Record<EntityTypeV7, number>> = {};
  for (const entity of diff.entities) {
    if (entity.type === "chat") {
      chatKindCounts[entity.chatKind ?? chatKindOf(entity.id)] += 1;
    }
    if ((entity.orphanAgents?.length ?? 0) > 0) {
      orphanAgentCounts[entity.type] = (orphanAgentCounts[entity.type] ?? 0) + 1;
    }
  }
  return {
    summary: { ...deriveSummary(master, fullRestore), hasInstanceEntity: fullRestore, encrypted },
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
    brings,
    leftBehind,
    leftBehindCount,
    // Kept on the import and sent on every poll, like the left-behind list: the first names, and the count.
    itemProblems: boundedItemProblems(diff.itemProblems.slice(0, MAX_ITEM_PROBLEMS_LISTED)),
    itemProblemCount: diff.itemProblems.length,
    replacesBuiltIns,
    chatKindCounts,
    ...(Object.keys(orphanAgentCounts).length > 0 ? { orphanAgentCounts } : {}),
  };
}

// ---------------------------------------------------------------------------
// The v7 resolution and the plan digest
// ---------------------------------------------------------------------------

/**
 * Turns the v7 resolution (a default collision rule with exceptions and a
 * selection mode) into the workbench's resolution, against the previewed diff,
 * so nothing the client sends scales with the archive. The expansion is the
 * paged lists' (`expandImportResolution`, paging.ts): the default goes to every
 * entity the target already holds, mapped and missing-dependency collisions
 * included. Refusals answer `invalid_resolution`.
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
  let expanded: ImportResolution;
  try {
    expanded = expandImportResolution(resolution, diff);
  } catch (error) {
    throw new RestoreRequestError("invalid_resolution", error instanceof Error ? error.message : String(error));
  }
  if (resolution.selection.mode === "some") {
    const known = new Set(diff.map((entity) => `${entity.type}:${entity.id}`));
    const unknown = expanded.selectedEntityKeys?.find((key) => !known.has(key));
    if (unknown !== undefined) {
      throw new RestoreRequestError("invalid_resolution", `selected entity not in the archive: ${unknown}`);
    }
  }
  // Only `instance:instance` is the instance part. Any other entity of its
  // type (a hand-made archive's `instance:<other id>`) is left out of every
  // selection, a merge's or a full restore's, never planned as an ordinary
  // item for its applier to fail on mid-apply.
  if (expanded.selectedEntityKeys) {
    expanded.selectedEntityKeys = expanded.selectedEntityKeys.filter(
      (key) => key === INSTANCE_ENTITY_KEY || !key.startsWith(`${INSTANCE_ENTITY_TYPE}:`),
    );
  }
  return expanded;
}

/** Digest of the server-held plan: what apply must present, so a drifted target is refused. */
export function planDigestOf(plan: ImportPlan | null, resolution: ImportResolution): string {
  return createHash("sha256").update(JSON.stringify({ plan, resolution })).digest("hex");
}

function diffOf(rec: ImportRecord): EntityDiff[] {
  return rec.diffJson ? (JSON.parse(rec.diffJson) as EntityDiff[]) : [];
}

export function requirePreviewed(importId: string): ImportRecord {
  const rec = getImport(importId);
  if (!rec) {
    throw new RestoreRequestError("not_found", "import not found");
  }
  if (rec.status !== "previewed") {
    throw new RestoreRequestError("not_previewed", `import not previewed: ${rec.status}`);
  }
  return rec;
}

function throwIfBlocked(
  blockers: readonly PreviewBlocker[],
  fullRestore: boolean,
  options: { skipCachedNotFresh?: boolean } = {},
): void {
  const filtered = options.skipCachedNotFresh
    ? blockers.filter((blocker) => !(blocker.code === "not_fresh" && instanceOnly(blocker)))
    : blockers;
  const blocking = effectiveBlockers(filtered, fullRestore);
  if (blocking.length > 0) {
    throw new RestoreRequestError(
      blocking[0].code,
      `the restore is blocked: ${blocking.map((b) => b.code).join(", ")}`,
    );
  }
}

/** Refuses an import whose preview never finished: a restart during the preview leaves none. */
function requirePreviewSummary(rec: ImportRecord): ImportPreviewSummary {
  const preview = readRestoreState(rec).preview;
  if (!preview) {
    throw new RestoreRequestError("not_previewed", "the import has no preview; preview it again");
  }
  return preview;
}

/** `backup.import.plan`: builds and keeps the plan, and returns its digest and counts. */
export function planImportV7(importId: string, resolutionV7: ImportResolutionV7): ImportPlanResponse {
  return planImportV7WithOperations(importId, resolutionV7).response;
}

/**
 * `planImportV7`, with each entity's operation as well: what the agent's
 * confirm card names by kind (`backup/agent-tools/import-confirm-card.ts`), so
 * the operator sees which kinds of thing a press adds or replaces.
 */
export function planImportV7WithOperations(
  importId: string,
  resolutionV7: ImportResolutionV7,
  options: { skipCachedNotFresh?: boolean } = {},
): {
  response: ImportPlanResponse;
  operations: Array<{ sourceKey: string; operation: string; targetId: string }>;
  projects: Array<{ sourceProjectId: string; targetProjectId: string; create: boolean; matchedByName?: true }>;
  excludedDependencyConflicts: Array<{ excludedKey: string; requiredBy: string[] }>;
  fullRestore: boolean;
  flowScheduleCount: number;
  activeJobCount: number;
  scheduledTaskDeliveryChannels: Record<string, number>;
} {
  const rec = requirePreviewed(importId);
  const preview = requirePreviewSummary(rec);
  const diff = diffOf(rec);
  const resolution = resolveV7Resolution(resolutionV7, diff);
  const plan = planImport(importId, resolution);
  const fullRestore = planAppliesInstance(plan, diff);
  throwIfBlocked(preview.blockers, fullRestore, options);
  const planDigest = planDigestOf(plan, resolution);
  patchRestoreState(importId, { plan: { digest: planDigest, resolution: resolutionV7 } });
  const counts = { create: 0, overwrite: 0, keep: 0, skip: 0 };
  for (const entity of plan?.entities ?? []) {
    counts[entity.operation]++;
  }
  const response: ImportPlanResponse = {
    planDigest,
    counts: {
      ...counts,
      memberships: plan?.memberships.length ?? 0,
      foldSourceConnections: plan?.foldSourceConnections.length ?? 0,
    },
    warnings: plan?.warnings ?? [],
    createdProjects: (plan?.projects ?? [])
      .filter((project) => project.create)
      .map((project) => project.sourceProjectId),
    ...(plan?.accountPools ? { accountPools: plan.accountPools } : {}),
    ...(plan?.excludedChatKinds ? { excludedChatKinds: plan.excludedChatKinds } : {}),
    ...(plan ? {} : { wholeBackup: true as const }),
  };
  const operations = (plan?.entities ?? []).map((entity) => ({
    sourceKey: entity.sourceKey,
    operation: entity.operation,
    targetId: entity.targetId,
  }));
  const projects = (plan?.projects ?? []).map((project) => ({
    sourceProjectId: project.sourceProjectId,
    targetProjectId: project.targetProjectId,
    create: project.create,
    ...(project.matchedByName ? { matchedByName: true as const } : {}),
  }));
  return {
    response,
    operations,
    projects,
    excludedDependencyConflicts: plan?.excludedDependencyConflicts ?? [],
    fullRestore,
    flowScheduleCount: plan?.flowScheduleCount ?? 0,
    activeJobCount: plan?.activeJobCount ?? 0,
    scheduledTaskDeliveryChannels: plan?.scheduledTaskDeliveryChannels ?? {},
  };
}

// ---------------------------------------------------------------------------
// Background preview and apply
// ---------------------------------------------------------------------------

/** Work still running in this process, so a second request for the same import is refused rather than doubled. */
function runningMap(): Map<string, Promise<void>> {
  return resolveGlobalMap<string, Promise<void>>(Symbol.for("player-one.backup.import-background.running"));
}

/** True while this process runs a preview or an apply for the import. */
export function hasBackgroundWork(importId: string): boolean {
  return runningMap().has(importId);
}

/** Awaits an import's background work, if any: for tests and the restart path. */
export async function settledBackgroundWork(importId: string): Promise<void> {
  await runningMap().get(importId);
}

function runInBackground(importId: string, work: () => Promise<void>): void {
  const running = runningMap();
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
    ownTraces?: FreshCheckOwnTraces;
    runtimeVersion?: string;
    oldestMigrationRelease?: string | null;
  } = {},
): void {
  const rec = getImport(importId);
  if (!rec) {
    throw new RestoreRequestError("not_found", "import not found");
  }
  if (runningMap().has(importId) || rec.status === "previewing" || rec.status === "applying") {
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
  // An encrypted import whose passphrase this process does not hold (a
  // restart forgets it) cannot be read: refused before it is touched, and
  // `backup.import.status` says `passphrase_required`.
  if (isImportEncrypted(importId) && !isImportUnlocked(importId)) {
    throw new RestoreRequestError(
      "passphrase_required",
      "this backup is encrypted and its passphrase is not held here; enter it again",
    );
  }
  const previous = rec.status;
  updateImportStatus(importId, "previewing", { error: null, diffJson: null });
  patchRestoreState(importId, { phase: "previewing", preview: null, plan: null, itemProblems: [] });
  runInBackground(importId, async () => {
    try {
      const diff = await previewImport(importId, { commit: false });
      if (getImport(importId)?.status !== "previewing") {
        return;
      }
      const preview = await buildPreviewSummary(importId, diff, options);
      const current = getImport(importId);
      if (!current || current.status !== "previewing") {
        return;
      }
      const nextState = {
        ...readRestoreState(current),
        phase: "previewing" as const,
        preview,
        itemProblems: boundedItemProblems(diff.itemProblems),
        v: 1 as const,
      };
      updateImportStatus(importId, "previewed", {
        diffJson: JSON.stringify(diff.entities),
        restoreJson: JSON.stringify(nextState),
      });
      writeAudit(current.createdBy, "import.preview", importId, {
        entities: diff.entities.length,
        ...(diff.itemProblems.length > 0 ? { unrestorable: diff.itemProblems.length } : {}),
      });
      emitImportEvent({ kind: "settled", importId, status: "previewed", phase: "previewing" });
    } catch (error) {
      if (getImport(importId)?.status !== "previewing") {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const fallbackStatus = previous === "uploading" ? "uploading" : "staged";
      updateImportStatus(importId, fallbackStatus, { error: message });
      patchRestoreState(importId, { phase: "checking", preview: null });
      emitImportEvent({ kind: "settled", importId, status: fallbackStatus, phase: "checking" });
      throw error;
    }
  });
}

/** Census keys of the API key stores, which the checklist asks to reissue when they stay behind. */
const API_KEY_STORES: ReadonlySet<string> = new Set([
  censusKey({ kind: "table", database: "1p.db", table: "api_keys" }),
  censusKey({ kind: "table", database: "1p.db", table: "api_key_usage" }),
]);

/** Census keys of the webhook stores, which the checklist asks to create again when they stay behind. */
const WEBHOOK_STORES: ReadonlySet<string> = new Set([
  censusKey({ kind: "table", database: "orchestration.db", table: "webhook_endpoints" }),
  censusKey({ kind: "table", database: "orchestration.db", table: "webhook_registrations" }),
]);

/** Census key of the hosted-site registry, whose site ids are access links: it stays behind without secrets. */
const HOSTED_SITES_STORE = censusKey({ kind: "path", root: "state", path: "site-mounts.json" });

/**
 * Census keys of the A2A identity and the share link secret (sharing ruling 7):
 * private keys, so a backup without secrets leaves them behind, and the target
 * mints its own. One checklist line says what that costs.
 */
const SHARING_IDENTITY_STORES: ReadonlySet<string> = new Set([
  censusKey({ kind: "path", root: "state", path: "a2a/identity.json" }),
  censusKey({ kind: "path", root: "state", path: "sharing/link-secret" }),
]);

/** The projects whose allowed account pools can't be read and must be chosen, by name. */
function projectsWithoutReadablePools(): string[] {
  try {
    return listProjects()
      .filter((project) => project.allowedPoolsUnreadable)
      .map((project) => project.name);
  } catch (error) {
    // The restore is committed by now: a line missing from its checklist must not stop it.
    log.warn(
      { evt: "restore-checklist-projects-unread", error: String(error) },
      "projects not read for the restore checklist",
    );
    return [];
  }
}

/** What the Finish setting up checklist starts with after a full restore. */
export function buildFinishChecklist(params: {
  importId: string;
  held: readonly HeldItem[];
  includesSecrets: boolean;
  omitted: InstanceBundle["omitted"];
  vaultSkipped?: readonly VaultImportSummary["skippedItems"][number][];
  /** API keys that arrived revoked, by name. */
  revokedApiKeys?: readonly string[];
  /** True when the source's A2A pairings stayed behind. */
  a2aLeftBehind?: boolean;
  /** Hosted apps' public addresses, which stay with the source. */
  hostedAppAddresses?: readonly string[];
  /** Projects whose allowed account pools can't be read, by name. */
  projectsWithoutPools?: readonly string[];
}): FinishChecklistItem[] {
  const items: FinishChecklistItem[] = [];
  if (params.held.length > 0) {
    items.push({
      kind: "goLive",
      label: "Make sure the old Arc is stopped, then press Go live",
      link: `/admin/backups/restore?import=${params.importId}`,
      done: false,
      detail: `${params.held.length} item(s) are paused until Go live.`,
    });
  }
  for (const name of params.projectsWithoutPools ?? []) {
    items.push({
      kind: "chooseAccountPools",
      label: `Choose the account pools of ${name}`,
      link: null,
      done: false,
      detail:
        "The backup doesn't say which account pools this project allows, because they couldn't be read when it was made. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself. Open the project's Advanced tab, then Account pools.",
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
    const omitted = params.omitted.secretStores;
    if (omitted.some((key) => API_KEY_STORES.has(key))) {
      items.push({ kind: "reissueApiKey", label: "Issue new API keys", link: null, done: false, detail: null });
    }
    if (omitted.some((key) => WEBHOOK_STORES.has(key))) {
      items.push({
        kind: "webhookUrl",
        label: "Webhooks were not included; create them again.",
        link: null,
        done: false,
        detail: null,
      });
    }
    if (omitted.includes(HOSTED_SITES_STORE)) {
      items.push({
        kind: "customDomain",
        label: "Host your sites and apps again",
        link: null,
        done: false,
        detail: "A hosted site's link lets anyone in, so hosted sites travel only in a backup with secrets.",
      });
    }
    if (omitted.some((key) => SHARING_IDENTITY_STORES.has(key))) {
      items.push({
        kind: "rePairA2a",
        label: "Rotate your share links, and ask members and paired instances to connect again",
        link: A2A_CONNECTIONS_PATHS.sharedByYou,
        done: false,
        detail:
          "This backup was made without secrets, so the A2A identity and the share link secret stayed behind: every share's link shows as unavailable until you rotate it, and its members and paired instances know a key this instance no longer holds.",
      });
    }
    if (
      omitted.some(
        (key) =>
          !API_KEY_STORES.has(key) &&
          !WEBHOOK_STORES.has(key) &&
          key !== HOSTED_SITES_STORE &&
          !SHARING_IDENTITY_STORES.has(key),
      )
    ) {
      items.push({
        kind: "reconnectAccount",
        label: "Reconnect provider accounts",
        link: null,
        done: false,
        detail: null,
      });
    }
  }
  for (const name of params.revokedApiKeys ?? []) {
    items.push({
      kind: "reissueApiKey",
      label: `Issue a new key in place of "${name}"`,
      link: null,
      done: false,
      detail: "It arrived revoked: a key from a backup never opens this instance.",
    });
  }
  if (params.a2aLeftBehind) {
    items.push({
      kind: "rePairA2a",
      label: "Pair with your A2A partners again",
      link: null,
      done: false,
      detail: "This instance has another address, so the old pairings stayed behind.",
    });
  }
  for (const address of params.hostedAppAddresses ?? []) {
    items.push({
      kind: "customDomain",
      label: `Give the hosted app at ${address} a public address here`,
      link: null,
      done: false,
      detail: "The address stays with the old instance until it is moved.",
    });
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
  /** Where a full restore's repeated checks read (default: the live stores and this build). */
  checks?: {
    freshSources?: Partial<FreshCheckSources>;
    ownTraces?: FreshCheckOwnTraces;
    runtimeVersion?: string;
    oldestMigrationRelease?: string | null;
  };
}

/**
 * `backup.import.apply`: checks the plan digest and the blockers, starts the
 * apply and returns; progress lands in `backup.import.status`. The password
 * check runs in the RPC handler, before this. A full restore (the plan applies
 * the `instance` part) runs its checks again here, the fresh check among them.
 */
export async function startApply(
  importId: string,
  request: {
    resolution: ImportResolutionV7;
    planDigest: string;
    actor?: string;
    startedBySessionKey?: string;
    approvingTurn?: TurnOrigin;
    /** Set only by an agent's verified full-restore apply; ignored on merge and never set by the page. */
    autoGoLive?: boolean;
  },
  options: StartApplyOptions = {},
): Promise<void> {
  if (runningMap().has(importId)) {
    throw new RestoreRequestError("busy", "import is busy");
  }
  const rec = requirePreviewed(importId);
  const preview = requirePreviewSummary(rec);
  const diff = diffOf(rec);
  const resolution = resolveV7Resolution(request.resolution, diff);
  const plan = planImport(importId, resolution);
  const fullRestore = planAppliesInstance(plan, diff);
  // When the agent path supplies trusted `ownTraces`, cached preview `not_fresh`
  // (computed without `ownTraces` so the page's view stays strict) is skipped here
  // and live `freshInstanceBlockers(..., ownTraces)` enforces freshness right below.
  throwIfBlocked(preview.blockers, fullRestore, { skipCachedNotFresh: Boolean(options.checks?.ownTraces) });
  if (planDigestOf(plan, resolution) !== request.planDigest) {
    throw new RestoreRequestError("plan_changed", "the import target changed after review; rebuild the import plan");
  }
  if (fullRestore) {
    const { blockers } = await freshInstanceBlockers(importId, options.checks ?? {});
    throwIfBlocked(blockers, true);
    if (runningMap().has(importId) || getImport(importId)?.status !== "previewed") {
      throw new RestoreRequestError("busy", "import is busy");
    }
  }
  if (request.startedBySessionKey) {
    setImportStartedBySessionKeyIfUnset(importId, request.startedBySessionKey);
  }
  const now = options.now ?? (() => new Date());
  const isCountedEntity = (entity: { type: EntityTypeV7 }) =>
    entity.type !== INSTANCE_ENTITY_TYPE && hasApplier(entity.type);
  const total = plan
    ? plan.entities.filter(
        (entity) => isCountedEntity(entity) && entity.operation !== "skip" && entity.operation !== "keep",
      ).length
    : diff.filter(isCountedEntity).length;
  const storedState = readRestoreState(rec);
  const itemProblems = storedState.itemProblems ?? preview.itemProblems ?? [];
  const plannedLeftOut = fullRestore
    ? plan
      ? resolveFullRestoreLeftOut({ entities: plan.entities, diff, itemProblems })
      : emptyFullRestoreLeftOut()
    : null;
  patchRestoreState(importId, {
    phase: "applying",
    progress: { entitiesDone: 0, entitiesTotal: total },
    ...(fullRestore ? { fullRestoreBegan: true as const } : {}),
  });
  const hold = fullRestore ? new RestoreHoldCollector() : undefined;
  // Set once the transaction committed and the instance part is staged: from
  // then on what the appliers held is live, whatever happens to the restart.
  const staging: { staged: PreparedInstanceRestore | null } = { staged: null };
  const recordHold = (staged: PreparedInstanceRestore): void => {
    staging.staged = staged;
    const held = [...(hold?.items ?? []), ...staged.held];
    patchRestoreState(importId, {
      hold: { importId, createdAt: now().toISOString(), items: held, releasedAt: null },
      ...(fullRestore && request.autoGoLive ? { autoGoLive: { actor: request.actor ?? rec.createdBy } } : {}),
      checklist: buildFinishChecklist({
        importId,
        held,
        includesSecrets: staged.includesSecrets, // secret-scan-ok: a flag field, not a credential
        omitted: staged.omitted,
        vaultSkipped: staged.vaultSkipped,
        revokedApiKeys: staged.revokedApiKeys, // secret-scan-ok: key names, not credentials
        a2aLeftBehind: staged.a2aLeftBehind,
        hostedAppAddresses: staged.hostedAppAddresses,
        projectsWithoutPools: projectsWithoutReadablePools(),
      }),
    });
  };
  runInBackground(importId, async () => {
    let result: ApplyImportResult;
    let partsReadForApply = false;
    let succeeded = false;
    try {
      result = await applyImport(
        importId,
        { ...resolution, ...(plan ? { expectedPlan: plan } : {}) },
        {
          hold,
          recordHold,
          recordExistingProjects: (existingProjects) => {
            patchRestoreState(importId, { existingProjects });
          },
          recordItemsSaved: () => {
            patchRestoreState(importId, { itemsSaved: true });
          },
          ...(request.actor ? { actor: request.actor } : {}),
          ...(request.approvingTurn ? { approvingTurn: request.approvingTurn } : {}),
          onArchiveOpened: () => {
            partsReadForApply = true;
          },
          onProgress: (entitiesDone) => {
            patchRestoreState(importId, { progress: { entitiesDone, entitiesTotal: total } });
          },
        },
      );
      succeeded = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const current = getImport(importId);
      const finalStatus = current?.status === "needs_attention" ? "needs_attention" : "failed";
      // Throws before `applyImport` marks `applying`/`failed` leave the row at
      // `previewed` with `error: null`. Persist the real error so the row,
      // `backup_status` and the end notice all report the true cause.
      let recordedError = current?.error?.trim() ? current.error : message;
      if (current && current.status !== "failed" && current.status !== "needs_attention") {
        updateImportStatus(importId, "failed", { error: message });
        writeAudit(request.actor ?? rec.createdBy, "import.failed", importId, { error: message });
        recordedError = message;
      } else if (current && !current.error?.trim()) {
        updateImportStatus(importId, finalStatus, { error: message });
        recordedError = message;
      }
      if (staging.staged) {
        keepLiveHoldOnly(importId, hold?.items ?? [], staging.staged, now);
      }
      patchRestoreState(importId, { phase: "done" });
      emitImportEvent({ kind: "settled", importId, status: finalStatus, phase: "done" });
      void notifyBackupJobEnded({
        kind: "import",
        id: importId,
        outcome: finalStatus === "needs_attention" ? "needs_attention" : "failed",
        error: recordedError,
      });
      throw error;
    } finally {
      // Forget the passphrase once apply succeeded or actually opened archive
      // parts; a failure before reading parts keeps the unlock intact.
      if (succeeded || partsReadForApply) {
        forgetImportUnlock(importId);
      }
    }
    const staged = result.instanceRestore;
    if (!staged) {
      const applyResult = { applied: result.applied, skipped: result.skipped };
      patchRestoreState(importId, { phase: "done", applyResult });
      emitImportEvent({ kind: "settled", importId, status: "applied", phase: "done" });
      void notifyBackupJobEnded({ kind: "import", id: importId, outcome: "completed" });
      return;
    }
    const notRestored = plannedLeftOut
      ? appendUnwrittenLeftOut(plannedLeftOut, result.unwrittenKeys ?? [], diff)
      : undefined;
    // Include items preview marked unrestorable (`itemProblems`) in `skipped`
    // so `backup_status` and the finish notice match the finished page's counts.
    const skipped = notRestored !== undefined ? countFullRestoreLeftOut(notRestored) : result.skipped;
    const applyResult = { applied: result.applied, skipped };
    patchRestoreState(importId, {
      phase: "restarting",
      progress: { entitiesDone: result.applied, entitiesTotal: total },
      applyResult,
      ...(notRestored !== undefined ? { notRestored } : {}),
    });
    emitImportEvent({ kind: "settled", importId, status: "awaiting_restart", phase: "restarting" });
    const mode = await (options.requestRestart ?? requestRestoreRestart)(importId);
    const held = (hold?.items.length ?? 0) + staged.held.length;
    writeAudit(request.actor ?? rec.createdBy, "import.restart", importId, { held, mode });
  });
}

/**
 * A full restore whose instance part was staged but could not be scheduled
 * (applyImport has marked it needs_attention and removed the marker): what the
 * appliers held is live and still waits for Go live, and so do the plugins and
 * hooks kept aside; the rest of the hold named stores that never arrive. The
 * projects are restored too, so the lines on their account pools stay.
 * Best-effort: the import already says what went wrong.
 */
function keepLiveHoldOnly(
  importId: string,
  applierHeld: readonly HeldItem[],
  staged: PreparedInstanceRestore,
  now: () => Date,
): void {
  const items = [...applierHeld, ...staged.held.filter((item) => item.kind === "installedCode")];
  try {
    patchRestoreState(importId, (state) => ({
      ...state,
      hold: items.length > 0 ? { importId, createdAt: now().toISOString(), items, releasedAt: null } : null,
      checklist: state.checklist.filter(
        (item) => item.kind === "chooseAccountPools" || (item.kind === "goLive" && items.length > 0),
      ),
    }));
  } catch (error) {
    log.warn({ evt: "restore-hold-settle-failed", importId, error: String(error) }, "could not settle the hold");
  }
}
