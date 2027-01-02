// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// Preview and apply: the two halves of running a staged import.
//
// The `schemaVersion` branching inside these two functions is deliberately
// left inline. It is interleaved with the work rather than separable, and
// extracting it would be a refactor a characterisation test would have to
// cover -- not something to do inside a split. The DISCRETE version readers
// are in import-legacy-shapes.ts.

import { readFileSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import { getContextSourceResourceSourceIds } from "../context-sources/service.js";
import { addProjectFoldSource } from "../context-sources/store.js";
import { resolveCronDeliveryPlan } from "../cron/delivery-plan.js";
import type { CronJob } from "../cron/types.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { bringAllInstanceMemorySpacesLevel } from "../memory-space-registry/level.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { installImportedProjectAvatar } from "../projects/avatars.js";
import { ensureProjectEntityLinked } from "../projects/entity-links.js";
import { parseProjectSkillEntityId, projectSkillEntityId } from "../projects/skills-store.js";
import {
  DEFAULT_PROJECT_ID,
  applyProjectGraph,
  type ProjectGraphDroppedMembership,
  exportProjectsBackupState,
  getProject,
  listPinnedProjectIds,
  listProjects,
  restoreProjectsBackupState,
  setProjectDefaultWorkspace,
} from "../projects/store.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { chatKindOf } from "../sessions/session-key-utils.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { inspectOperatorParticipationDump } from "../sidebar/operator-participation.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { canonicalAgentTargets, isWritableAgentId } from "./agent-target-id.js";
import {
  commitPreparedInstanceRestore,
  peekPreparedInstanceRestore,
  type PreparedInstanceRestore,
} from "./apply-instance.js";
import { getApplier, hasApplier } from "./apply.js";
import { writeAudit } from "./audit.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_TYPE,
  isSafeRelativePath,
  type ImportExistingProject,
  type InstanceBundle,
} from "./full-contracts.js";
import { MAX_MANIFEST_BYTES, StagedArchive, isStagingOwnName, safeStagingPath } from "./import-archive.js";
import { withAdmittedConnectedMemories } from "./import-connected-memories.js";
import {
  defaultWorkspacesToWrite,
  describeExistingProjects,
  importedGlobalLinkAccess,
  importedMembershipAccess,
  keptItemKeys,
  readExistingProjects,
} from "./import-existing-projects.js";
import { mapImportedKnowledgeSettings, reportDroppedKnowledgeSettings } from "./import-knowledge-settings.js";
import {
  provisionLegacyImportedProjectDefaults,
  validateV6ProjectDefaultWorkspacePlan,
} from "./import-legacy-shapes.js";
import { countDeclaredFlowScheduleTriggers, isImportedActiveJobBundle } from "./import-origin.js";
import {
  bootDefaultWorkspaceTargets,
  buildPlanForApply,
  planAppliesInstance,
  restorableManifest,
} from "./import-plan.js";
import { mapImportedProjectParents, reportDroppedParents } from "./import-project-parents.js";
import {
  countStagedParts,
  discardStagingOfApplied,
  importExtractDir,
  importStagingDir,
  listStagedPartPaths,
  markPartsConsumed,
  readMasterManifest,
  writeStagedManifest,
} from "./import-staging.js";
import type { EntityDiff, ImportDiff, ImportResolution } from "./import-types.js";
import {
  validateExistingProjectDefaultWorkspaceTargets,
  validatePlannedGlobalLinkTargets,
  validatePlannedProjectDefaultWorkspaceTargets,
  validateProjectAvatarAssets,
  validateResolutionProjectIds,
  validateStagedExport,
} from "./import-validate.js";
import {
  isMasterManifestV2,
  isSupportedBackupSchemaVersion,
  parseDepId,
  readableDependencyReason,
  type EntityType,
  type ManifestEntity,
  type MasterManifest,
} from "./manifest.js";
import { knownTargetAgentIdsForManifest } from "./orphan-agent-target.js";
import { isSoftOrphanAgentDep } from "./orphan-agent.js";
import { flowArchiveSegment } from "./pack.js";
import { proposeProjectMappings, type ImportPlan, type PlannedMembership } from "./planner.js";
import { assertPlacedFolders, type FlowIdFacts, previewFlowIdFacts, previewItemsHere } from "./preview-items-here.js";
import { getImport, updateImportStatus } from "./registry.js";
import type { RestoreHoldCollector } from "./restore-hold.js";
import { PROJECT_TYPE_BY_ENTITY_TYPE } from "./scope.js";
import { assertWholeBackupChoices } from "./whole-backup-import.js";

/** Compute the diff for a staged import. Pass `commit: false` when the caller saves status and summary together. */
export async function previewImport(importId: string, options: { commit?: boolean } = {}): Promise<ImportDiff> {
  const rec = getImport(importId);
  if (!rec) {
    throw new Error(`import not found: ${importId}`);
  }

  const stagingDir = importStagingDir(importId);
  const extractDir = importExtractDir(importId);

  // Self-heal: if every part is physically present but the status never flipped
  // to "staged" (e.g. parts arrived out of order), promote in place rather than
  // refusing the preview.
  let status = rec.status;
  if (status === "uploading" && rec.partCount != null) {
    const present = countStagedParts(stagingDir);
    if (present >= rec.partCount) {
      updateImportStatus(importId, "staged", { partsReceived: present });
      status = "staged";
    }
  }
  // `previewing`: the background preview (import-background.ts) marks the
  // import before it calls this.
  if (status !== "staged" && status !== "previewed" && status !== "previewing") {
    throw new Error(`import not staged: ${status}`);
  }

  // 1. Read the parts in place. Only the manifest and each entity's primary
  //    file are extracted, for the checks below; the rest stays in the parts
  //    until the apply reads it.
  // 2. Read the master manifest. Prefer the sidecar file if present
  //    (carries correct part checksums); otherwise read the in-zip copy.
  const { master, flowScheduleCounts, flowIdFacts } = await readStagedForPreview(
    importId,
    rec.exportId,
    stagingDir,
    extractDir,
  );
  const partsPresent = countStagedParts(stagingDir);
  if (master.schemaVersion === 1 && master.entities.some((entity) => entity.type === "projects")) {
    throw new Error(
      "legacy Projects-table snapshots cannot be applied through project-aware import; use a V2 Project bundle",
    );
  }

  // 2b. Completeness + integrity: every declared part present (fail closed),
  //     and every entity's primary file present and matching its recorded
  //     checksum. An entity whose file is not is one item that cannot be
  //     restored: it is left out of the diff, so no plan or apply ever reaches
  //     it, and named, so the operator sees what the restore leaves behind.
  const problems = validateStagedExport(master, extractDir, partsPresent);
  validateProjectAvatarAssets(master, extractDir);
  const unrestorable = new Set(problems.map(({ entity }) => `${entity.type}:${entity.id}`));

  // 3. Validate schema / platform.
  const schemaVersionOk = isSupportedBackupSchemaVersion(master.schemaVersion);
  const platformVersionOk = true; // permissive for v1

  const projectMappings = isMasterManifestV2(master)
    ? proposeProjectMappings(master.projects, listProjects(), DEFAULT_PROJECT_ID)
    : [];
  const previewProjectIdMap = Object.fromEntries(
    projectMappings.flatMap((mapping) =>
      mapping.targetProjectId ? [[mapping.sourceProjectId, mapping.targetProjectId]] : [],
    ),
  );

  // 4. Build diff. A boot-default Workspace is the target's own (the plan maps it).
  const bootDefaultTargets = bootDefaultWorkspaceTargets(master, extractDir);
  const agentTargets = canonicalAgentTargets(master.entities);
  // An item that cannot be restored is not in the archive as far as its
  // dependants are concerned: they need it from this instance or a mapping.
  const archivedKeys = new Set(master.entities.map((e) => `${e.type}:${e.id}`));
  const presentIds = new Set(master.entities.map((e) => `${e.type}:${e.id}`).filter((key) => !unrestorable.has(key)));
  const found = previewItemsHere({ master, extractDir, restorableKeys: presentIds, projectIdMap: previewProjectIdMap });
  const knownTargetAgentIds = knownTargetAgentIdsForManifest(master.entities);
  const diff: EntityDiff[] = [];
  const seenDiffKeys = new Set<string>();
  for (const entity of master.entities) {
    const key = `${entity.type}:${entity.id}`;
    if (seenDiffKeys.has(key) || unrestorable.has(key)) {
      continue;
    }
    seenDiffKeys.add(key);
    const provenance = isMasterManifestV2(master)
      ? {
          addedBy: entity.addedBy,
          ...(entity.dependencyReason
            ? { dependencyReason: readableDependencyReason(entity.dependencyReason, master.projects) }
            : {}),
        }
      : {};
    if (!hasApplier(entity.type)) {
      const chatMeta = entity.type === "chat" ? previewChatMeta(entity, extractDir) : null;
      diff.push({
        type: entity.type,
        id: entity.id,
        name: entity.name,
        action: "new",
        ...(entity.type === "chat" ? { chatKind: chatKindOf(entity.id) } : {}),
        ...(chatMeta && chatMeta.chatTitle !== undefined ? { chatTitle: chatMeta.chatTitle } : {}),
        ...(chatMeta?.projectId ? { projectId: chatMeta.projectId } : {}),
        ...provenance,
      });
      continue;
    }
    const applier = getApplier(entity.type);
    const entityKey = `${entity.type}:${entity.id}`;
    let previewTargetId =
      bootDefaultTargets[entityKey] ?? agentTargets[entityKey] ?? found.targets[entityKey] ?? entity.id;
    if (entity.type === "projectSkill") {
      const source = parseProjectSkillEntityId(entity.id);
      const targetProjectId = previewProjectIdMap[source.projectId];
      if (targetProjectId) {
        previewTargetId = projectSkillEntityId({ ...source, projectId: targetProjectId });
      }
    }
    const isHere = applier.exists(previewTargetId) || found.here.has(entityKey);
    const action = isHere && !found.emptied.has(entityKey) ? "collision" : "new";
    // Missing deps: any dep not present in the export itself that also
    // does not exist live. A valid non-reserved agent absent from both the
    // archive manifest and this target Arc is recorded as a soft orphan agent
    // so the item still restores as-is instead of being blocked or dropped.
    const missing: string[] = [];
    const orphanAgents: string[] = [];
    for (const dep of entity.deps) {
      if (presentIds.has(dep)) {
        continue;
      }
      // Use parseDepId (splits on the FIRST colon) so flow deps
      // `flow:<workspaceId>::<flowName>` resolve to the full id, not a truncated
      // one — a manual dep.split(":") would corrupt the id.
      const parsed = parseDepId(dep);
      if (!parsed || !hasApplier(parsed.type)) {
        continue;
      }
      if (!getApplier(parsed.type).exists(parsed.id)) {
        if (isSoftOrphanAgentDep(dep, { archivedKeys, knownTargetAgentIds })) {
          orphanAgents.push(dep);
        } else {
          missing.push(dep);
        }
      }
    }
    const flowSchedules = entity.type === "flow" ? (flowScheduleCounts.get(entity.id) ?? 0) : 0;
    const activeJob = entity.type === "job" && previewJobIsActive(entity, extractDir);
    const chatMeta = entity.type === "chat" ? previewChatMeta(entity, extractDir) : null;
    const deliveryChannel =
      entity.type === "scheduledTask" ? previewScheduledTaskDeliveryChannel(entity, extractDir) : undefined;
    diff.push({
      type: entity.type,
      id: entity.id,
      name: entity.name,
      action: missing.length > 0 ? "missing_dep" : action,
      ...(missing.length > 0 ? { missing } : {}),
      ...(orphanAgents.length > 0 ? { orphanAgents } : {}),
      ...(entity.type === "chat" ? { chatKind: chatKindOf(entity.id) } : {}),
      ...(chatMeta && chatMeta.chatTitle !== undefined ? { chatTitle: chatMeta.chatTitle } : {}),
      ...(chatMeta?.projectId ? { projectId: chatMeta.projectId } : {}),
      ...(flowSchedules > 0 ? { flowScheduleCount: flowSchedules } : {}),
      ...(activeJob ? { activeJob: true } : {}),
      ...(deliveryChannel ? { deliveryChannel } : {}),
      ...(entity.type === "flow" ? flowIdFacts.get(entity.id) : {}),
      ...provenance,
    });
  }

  if (options.commit !== false) {
    updateImportStatus(importId, "previewed", {
      diffJson: JSON.stringify(diff),
    });
    writeAudit(rec.createdBy, "import.preview", importId, {
      entities: diff.length,
      ...(problems.length > 0 ? { unrestorable: problems.length } : {}),
    });
  }

  const requiresTargetProject =
    master.schemaVersion === 1 &&
    master.entities.some((entity) => ["agent", "workspace", "job", "flow"].includes(entity.type));

  return {
    itemProblems: problems.map(({ entity, problem }) => ({
      type: entity.type,
      id: textFromUnknown(entity.id),
      name: textFromUnknown(entity.name ?? entity.id),
      problem,
    })),
    platformVersionOk,
    schemaVersionOk,
    exportId: master.exportId,
    partCount: master.partCount,
    entities: diff,
    schemaVersion: master.schemaVersion,
    projectMappings,
    requiresTargetProject,
    projects: isMasterManifestV2(master) ? master.projects : [],
  };
}

/** Inspect a previewed job's already-extracted primary bundle to see if it is active. */
function previewJobIsActive(entity: ManifestEntity, extractDir: string): boolean {
  if (typeof entity.path !== "string" || !extractableEntityPath(entity.path, extractDir)) {
    return false;
  }
  try {
    const raw = JSON.parse(readFileSync(safeStagingPath(extractDir, entity.path), "utf-8")) as unknown;
    return isImportedActiveJobBundle(raw);
  } catch {
    return false;
  }
}

/**
 * Read only a previewed chat's explicit title and source project id from its
 * already-extracted `chat.json` primary bundle. Never reads `catalogue`,
 * `firstText`, `runtime`, `attachments` or `transcript.jsonl`.
 */
function previewChatMeta(
  entity: ManifestEntity,
  extractDir: string,
): { chatTitle?: string | null; projectId?: string } {
  if (typeof entity.path !== "string" || !extractableEntityPath(entity.path, extractDir)) {
    return {};
  }
  try {
    const raw = JSON.parse(readFileSync(safeStagingPath(extractDir, entity.path), "utf-8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    const record = raw as Record<string, unknown>;
    const chatTitle =
      typeof record.title === "string" && record.title.trim().length > 0
        ? record.title
        : record.title === null || typeof record.title === "string"
          ? null
          : undefined;
    const projectId =
      typeof record.projectId === "string" && record.projectId.trim().length > 0 ? record.projectId.trim() : undefined;
    return {
      ...(chatTitle !== undefined ? { chatTitle } : {}),
      ...(projectId ? { projectId } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Extract the explicit external delivery channel from a scheduled task bundle
 * (`{ job }`), or undefined when the task does not deliver to a named channel
 * (mode `none`, `chat`, `webhook`, or unnamed/`last`). Pure.
 */
export function scheduledTaskDeliveryChannelFromBundle(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const job = (raw as { job?: unknown }).job;
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    return undefined;
  }
  const payload = (job as { payload?: unknown }).payload;
  const normalizedJob = {
    ...(job as Record<string, unknown>),
    payload:
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { kind: "systemEvent", text: "" },
  } as CronJob;
  const plan = resolveCronDeliveryPlan(normalizedJob);
  if (!plan.requested) {
    return undefined;
  }
  const channel = plan.channel?.trim().toLowerCase();
  if (!channel || channel === "last" || channel === INTERNAL_MESSAGE_CHANNEL) {
    return undefined;
  }
  return channel;
}

/** Inspect a previewed scheduled task's already-extracted bundle for an explicit delivery channel. */
function previewScheduledTaskDeliveryChannel(entity: ManifestEntity, extractDir: string): string | undefined {
  if (typeof entity.path !== "string" || !extractableEntityPath(entity.path, extractDir)) {
    return undefined;
  }
  try {
    const raw = JSON.parse(readFileSync(safeStagingPath(extractDir, entity.path), "utf-8")) as unknown;
    return scheduledTaskDeliveryChannelFromBundle(raw);
  } catch {
    return undefined;
  }
}

/**
 * Count declared schedule triggers for each flow entity directly from its
 * staged `FLOW.md` inside the open archive (same source `listFlows` /
 * `apply-flows` uses on apply; never reads `build.json`).
 */
async function readFlowScheduleCountsFromArchive(
  archive: StagedArchive,
  master: MasterManifest,
  extractDir: string,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const entity of master.entities) {
    if (entity.type !== "flow") {
      continue;
    }
    const seg = flowArchiveSegment(entity.id);
    let relFlowFile = "FLOW.md";
    if (typeof entity.path === "string" && extractableEntityPath(entity.path, extractDir)) {
      try {
        const meta = JSON.parse(readFileSync(safeStagingPath(extractDir, entity.path), "utf-8")) as {
          flowPathRel?: unknown;
          flowDirRel?: unknown;
        };
        const flowPathRel = typeof meta.flowPathRel === "string" ? meta.flowPathRel.split("\\").join("/") : "";
        const flowDirRel = typeof meta.flowDirRel === "string" ? meta.flowDirRel.split("\\").join("/") : "";
        if (flowPathRel && flowDirRel) {
          const candidate = posix.relative(flowDirRel, flowPathRel);
          if (candidate && isSafeRelativePath(candidate)) {
            relFlowFile = candidate;
          }
        }
      } catch {
        // fall back to FLOW.md
      }
    }
    const archivePath = `flows/${seg}/source/${relFlowFile}`;
    if (!archive.has(archivePath)) {
      continue;
    }
    try {
      const content = (await archive.readBuffer(archivePath, MAX_MANIFEST_BYTES)).toString("utf-8");
      const count = countDeclaredFlowScheduleTriggers(content);
      if (count > 0) {
        counts.set(entity.id, count);
      }
    } catch {
      // unreadable FLOW.md stays 0
    }
  }
  return counts;
}

/** Open the parts, keep the manifest beside them, extract the primary files, and return the master manifest. */
async function readStagedForPreview(
  importId: string,
  exportId: string | null,
  stagingDir: string,
  extractDir: string,
): Promise<{ master: MasterManifest; flowScheduleCounts: Map<string, number>; flowIdFacts: Map<string, FlowIdFacts> }> {
  const archive = await StagedArchive.open(importId, listStagedPartPaths(importId), exportId);
  try {
    if (archive.has("manifest.json")) {
      await writeStagedManifest(importId, await archive.readBuffer("manifest.json", MAX_MANIFEST_BYTES));
    }
    const master = readMasterManifest(stagingDir);
    if (!master) {
      throw new Error("master manifest not found in staged parts");
    }
    await extractPrimaryFiles(archive, master, extractDir);
    const flowScheduleCounts = await readFlowScheduleCountsFromArchive(archive, master, extractDir);
    const flowIdFacts = await previewFlowIdFacts(archive, master);
    return { master, flowScheduleCounts, flowIdFacts };
  } finally {
    archive.close();
  }
}

/**
 * What the preview's checks read: each entity's primary file and each project
 * avatar, extracted from the parts into the import's extraction folder. Paths
 * come from a possibly hostile manifest; `extractTo` holds them inside it.
 */
async function extractPrimaryFiles(archive: StagedArchive, master: MasterManifest, extractDir: string): Promise<void> {
  for (const entity of master.entities) {
    if (
      hasApplier(entity.type) &&
      typeof entity.path === "string" &&
      archive.has(entity.path) &&
      extractableEntityPath(entity.path, extractDir)
    ) {
      await archive.extractTo(entity.path, extractDir);
    }
  }
  if (isMasterManifestV2(master)) {
    for (const project of master.projects) {
      const path = project.avatarAsset?.path;
      if (typeof path === "string" && archive.has(path)) {
        await archive.extractTo(path, extractDir);
      }
    }
  }
}

/**
 * True when an entity's primary file may be extracted: it stays inside the
 * extraction folder and is not named like the staging folder's own files.
 * One that is not is left where it is, and the validation names that entity as
 * one that cannot be restored, rather than the whole preview failing on it.
 */
function extractableEntityPath(path: string, extractDir: string): boolean {
  try {
    safeStagingPath(extractDir, path);
  } catch {
    return false;
  }
  return !isStagingOwnName(path.split("/")[0] ?? "");
}

/**
 * The archive directory an entity's files live under: its primary file's first
 * two directories (`agents/<id>/`, `chats/<segment>/`, `projectSkills/<project>/`),
 * or its only directory for a flat one (`flowProviders/`, `instance/`). Every
 * packer writes an entity's supporting files beside its primary file.
 */
export function entityArchiveGroup(primaryPath: string): string {
  const segments = primaryPath.split("/");
  if (segments.length <= 1) {
    return primaryPath;
  }
  return `${segments.slice(0, Math.min(2, segments.length - 1)).join("/")}/`;
}

/**
 * Reads the parts in place during an apply. Before an entity's applier runs,
 * its archive group is extracted into the extraction folder (unless the applier
 * reads the archive itself); after it, the group's extracted files are
 * removed, and every part none of whose entries is still needed is deleted.
 */
class InPlaceReader {
  private readonly pendingByGroup = new Map<string, number>();
  private readonly pendingGroupsByPart = new Map<number, Set<string>>();
  private readonly materialised = new Set<string>();

  constructor(
    private readonly importId: string,
    readonly archive: StagedArchive,
    private readonly extractDir: string,
    work: ManifestEntity[],
  ) {
    for (const entity of work) {
      const group = entityArchiveGroup(entity.path);
      this.pendingByGroup.set(group, (this.pendingByGroup.get(group) ?? 0) + 1);
    }
    for (const [name, partNumber] of archive.entryParts()) {
      const group = this.groupOfEntry(name);
      if (group) {
        const groups = this.pendingGroupsByPart.get(partNumber) ?? new Set<string>();
        groups.add(group);
        this.pendingGroupsByPart.set(partNumber, groups);
      }
    }
    for (const partNumber of archive.partNumbers) {
      if (!this.pendingGroupsByPart.has(partNumber)) {
        this.pendingGroupsByPart.set(partNumber, new Set());
      }
    }
  }

  /** The pending group an entry belongs to: its two-directory prefix, its one-directory prefix, or itself. */
  private groupOfEntry(name: string): string | null {
    const segments = name.split("/");
    const candidates = [
      ...(segments.length > 2 ? [`${segments[0]}/${segments[1]}/`] : []),
      ...(segments.length > 1 ? [`${segments[0]}/`] : []),
      name,
    ];
    return candidates.find((candidate) => this.pendingByGroup.has(candidate)) ?? null;
  }

  /** Make an entity's files readable from the extraction folder. */
  async before(entity: ManifestEntity, readsArchive: boolean): Promise<void> {
    const group = entityArchiveGroup(entity.path);
    if (readsArchive || this.materialised.has(group)) {
      return;
    }
    await this.archive.extractPrefix(group, this.extractDir);
    this.materialised.add(group);
  }

  /** The entity is applied (or refused): release its group, and delete the parts nothing else needs. */
  async after(entity: ManifestEntity): Promise<void> {
    const group = entityArchiveGroup(entity.path);
    const left = (this.pendingByGroup.get(group) ?? 1) - 1;
    if (left > 0) {
      this.pendingByGroup.set(group, left);
      return;
    }
    this.pendingByGroup.delete(group);
    if (this.materialised.delete(group)) {
      rmSync(safeStagingPath(this.extractDir, group), { recursive: true, force: true });
    }
    for (const groups of this.pendingGroupsByPart.values()) {
      groups.delete(group);
    }
    await this.releaseConsumedParts();
  }

  /** Delete every part whose entries are all applied, staged or not needed. */
  async releaseConsumedParts(): Promise<void> {
    const consumed: number[] = [];
    for (const [partNumber, groups] of this.pendingGroupsByPart) {
      if (groups.size === 0) {
        this.archive.closePart(partNumber);
        consumed.push(partNumber);
      }
    }
    for (const partNumber of consumed) {
      this.pendingGroupsByPart.delete(partNumber);
    }
    await markPartsConsumed(this.importId, consumed);
  }

  close(): void {
    this.archive.close();
  }
}

/** Apply the import using the supplied per-entity resolution. */
/**
 * A membership whose entity is not present once the entities have been written
 * is dropped rather than applied, because writing it would recreate the
 * dangling row that inflates project counts (old tracker #240). The plan is
 * filtered at plan time, so anything landing here is an entity whose write was
 * skipped or failed afterwards -- worth a line, never worth failing the import.
 */
/**
 * An archive names a Memory Space in a link by its slug, its portable id, and
 * this instance by its registry id (section 10, "One id in every link"), so the
 * links an import just wrote, and those of an older archive, are rewritten to
 * the registry ids of the spaces it brought. The registry's level does it, and
 * records the spaces the import registered (their register leaves 1p.db alone
 * inside the import's transaction); one that fails here is done by the next
 * boot's.
 */
function bringImportedMemoryLinksLevel(): void {
  try {
    bringAllInstanceMemorySpacesLevel();
  } catch (error) {
    getTaggedLogger("backup-import").warn(
      { evt: "memory-links-level-failed", error: error instanceof Error ? error.message : String(error) },
      "the imported Memory Space links keep their slugs until the next boot",
    );
  }
}

/** Project links the plan carried for a connected memory whose row the archive's dump did not hold, or that names one of the instance's own spaces. */
function reportDroppedConnectedMemoryPlaces(dropped: readonly PlannedMembership[]): void {
  if (dropped.length === 0) {
    return;
  }
  getTaggedLogger("backup-import").warn(
    { evt: "connected-memory-places-dropped", count: dropped.length },
    "project links for connected memories the restore does not bring were not written",
  );
}

export function reportDroppedMemberships(dropped: ProjectGraphDroppedMembership[]): void {
  if (dropped.length === 0) {
    return;
  }
  getTaggedLogger("backup-import").warn(
    {
      evt: "membership-entity-missing",
      count: dropped.length,
      entities: dropped
        .slice(0, 10)
        .map((membership) => `${membership.entityType}:${membership.entityId}`)
        .join(","),
    },
    "skipped project memberships whose entity is not present after import",
  );
}

/** What an apply did; `instanceRestore` is present when it staged a full restore's `instance` part. */
export interface ApplyImportResult {
  applied: number;
  skipped: number;
  /** Keys (`<type>:<id>`) of non-instance items whose applier returned `wrote = false`. */
  unwrittenKeys?: string[];
  instanceRestore?: PreparedInstanceRestore;
}

/** Optional parts of an apply, used by the background apply of a full restore. */
export interface ApplyImportOptions {
  /** Present only for a full restore: the appliers record what they hold until Go live. */
  hold?: RestoreHoldCollector;
  /** Called after each entity with the number handled so far. */
  onProgress?: (entitiesDone: number) => void;
  /** Called once staged archive parts are actually opened for apply (never on pre-apply validation throws). */
  onArchiveOpened?: () => void;
  /** Who applied (the password's owner), for the audit; the import's creator otherwise. */
  actor?: string;
  /**
   * A full restore's hold, recorded once its instance part is staged and
   * before the hold marker is written, so a marker never outlives its record.
   */
  recordHold?: (prepared: PreparedInstanceRestore) => void;
  /** The projects already here that an import of chosen items reached, recorded inside its transaction. */
  recordExistingProjects?: (projects: ImportExistingProject[]) => void;
  /** A full restore's items are about to be saved: recorded inside their transaction, so it holds exactly when they do. */
  recordItemsSaved?: () => void;
  /** The turn that approved this import (`import-origin.ts`). Absent fails closed. */
  approvingTurn?: TurnOrigin;
}

export async function applyImport(
  importId: string,
  resolution: ImportResolution,
  options: ApplyImportOptions = {},
): Promise<ApplyImportResult> {
  validateResolutionProjectIds(resolution);
  const rec = getImport(importId);
  if (!rec) {
    throw new Error(`import not found: ${importId}`);
  }
  if (rec.status !== "previewed") {
    throw new Error(`import not previewed: ${rec.status}`);
  }
  const unsupportedResolution = Object.values(resolution.perEntity).find(
    (value) => value !== "overwrite" && value !== "skip",
  );
  if (unsupportedResolution) {
    throw new Error(`unsupported collision resolution: ${textFromUnknown(unsupportedResolution)}`);
  }
  if (resolution.missingDeps !== "abort" && resolution.missingDeps !== "skip") {
    throw new Error(`unsupported missing-dependency resolution: ${String(resolution.missingDeps)}`);
  }

  const stagingDir = importStagingDir(importId);
  const extractDir = importExtractDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) {
    throw new Error("master manifest missing");
  }

  // Re-validate integrity right before mutating (preview may have been a while
  // ago, and apply is the destructive step). The items the preview already
  // left out stay out (`restorableManifest`); one it was going to restore whose
  // file has changed since stops the apply.
  const diff: EntityDiff[] = rec.diffJson ? (JSON.parse(rec.diffJson) as EntityDiff[]) : [];
  const previewed = new Set(diff.map((item) => `${item.type}:${item.id}`));
  const changed = validateStagedExport(master, extractDir, countStagedParts(stagingDir)).find(({ entity }) =>
    previewed.has(`${entity.type}:${entity.id}`),
  );
  if (changed) {
    throw new Error(
      `the backup changed after its preview (${changed.entity.type}:${changed.entity.id}: ${changed.problem}); preview it again`,
    );
  }
  validateProjectAvatarAssets(master, extractDir);

  const v2Master = isMasterManifestV2(master) ? master : null;
  const plan = v2Master
    ? buildPlanForApply(v2Master, diff, resolution, bootDefaultWorkspaceTargets(v2Master, extractDir), extractDir)
    : null;
  if (!plan) {
    assertWholeBackupChoices(resolution, diff, master.entities);
  }
  const plannedApplyKeys = plan
    ? new Set(
        plan.entities
          .filter((entity) => entity.operation !== "skip" && entity.operation !== "keep")
          .map((entity) => entity.sourceKey),
      )
    : null;

  // Honour the missing-dependency policy using the diff computed at preview,
  // scoped to what the plan actually applies so items left out by `select`,
  // `except` or `exceptChatKinds` never abort the apply. Soft orphaned-agent
  // deps are excluded here too (defense in depth for previews made before
  // `orphanAgents` was separated from `missing`).
  const archivedKeys = new Set(master.entities.map((entity) => `${entity.type}:${entity.id}`));
  const knownTargetAgentIds = knownTargetAgentIdsForManifest(
    master.entities,
    diff.flatMap((item) => item.missing ?? []),
  );
  const unresolvedMissingDepKeys = new Set(
    diff
      .filter(
        (item) =>
          item.action === "missing_dep" &&
          (!plannedApplyKeys || plannedApplyKeys.has(`${item.type}:${item.id}`)) &&
          (item.missing ?? []).some((dependency) => {
            if (
              isSoftOrphanAgentDep(dependency, {
                archivedKeys,
                knownTargetAgentIds,
                liveDependencyIdByKey: resolution.entityIdMap,
              })
            ) {
              return false;
            }
            const targetId = resolution.entityIdMap?.[dependency];
            const parsed = parseDepId(dependency);
            return !targetId || !parsed || !hasApplier(parsed.type) || !getApplier(parsed.type).exists(targetId);
          }),
      )
      .map((item) => `${item.type}:${item.id}`),
  );
  if (unresolvedMissingDepKeys.size > 0) {
    if (resolution.missingDeps === "abort") {
      throw new Error(`missing dependencies: ${[...unresolvedMissingDepKeys].join(", ")}`);
    }
    // "skip": entities whose deps are missing are excluded from the loop below.
  }
  if (plan?.excludedDependencyConflicts && plan.excludedDependencyConflicts.length > 0) {
    const conflicts = plan.excludedDependencyConflicts
      .map(({ excludedKey, requiredBy }) => `${excludedKey} (needed by ${requiredBy.join(", ")})`)
      .join("; ");
    throw new Error(`excluded items are needed by kept items: ${conflicts}`);
  }
  const blockingWarnings = plan?.warnings.filter((warning) => warning.blocking) ?? [];
  if (blockingWarnings.length > 0) {
    throw new Error(`import plan has blockers: ${blockingWarnings.map((warning) => warning.code).join(", ")}`);
  }
  if (plan && resolution.expectedPlan && JSON.stringify(plan) !== JSON.stringify(resolution.expectedPlan)) {
    throw new Error("import target changed after review; rebuild the import plan");
  }
  const fullRestore = planAppliesInstance(plan, diff);
  const { projectInputs, pinOnlyProjectInputs } =
    plan && v2Master
      ? (() => {
          const usedSourceProjectIds = new Set(plan.memberships.map((membership) => membership.sourceProjectId));
          for (const entity of plan.entities) {
            if (entity.type !== "projectSkill" || entity.operation === "skip") {
              continue;
            }
            usedSourceProjectIds.add(parseProjectSkillEntityId(entity.sourceId).projectId);
          }
          for (const connection of plan.foldSourceConnections) {
            usedSourceProjectIds.add(connection.sourceProjectId);
          }
          // A project the plan creates is created, even when every item of it
          // that came is one kept as it is here and left unlinked.
          for (const project of plan.projects) {
            if (project.create) {
              usedSourceProjectIds.add(project.sourceProjectId);
            }
          }
          const projects = v2Master.projects
            .filter((source) => usedSourceProjectIds.has(source.sourceId))
            .map((source) => {
              const targetId = plan.projectIdMap[source.sourceId];
              if (!targetId) {
                throw new Error(`source project is not mapped: ${source.sourceId}`);
              }
              const create = getProject(targetId) === null;
              // The pools decide who pays: a project already here keeps its own,
              // unless the whole instance is being restored.
              const carryPoolBindings = create || fullRestore;
              return {
                sourceId: source.sourceId,
                targetId,
                name: resolution.projectCreateNames?.[source.sourceId]?.trim() || source.name,
                description: source.description,
                avatar:
                  source.avatar ??
                  (source.icon
                    ? { kind: "icon" as const, value: `lucide:${source.icon}` }
                    : { kind: "default" as const }),
                create,
                ...(carryPoolBindings && source.allowedPools !== undefined
                  ? { allowedPools: source.allowedPools }
                  : {}),
                ...(carryPoolBindings && source.allowedPoolsUnreadable === true
                  ? { allowedPoolsUnreadable: true as const }
                  : {}),
                ...(carryPoolBindings && source.defaultPoolId !== undefined
                  ? { defaultPoolId: source.defaultPoolId }
                  : {}),
                ...(fullRestore && source.isPinned !== undefined ? { isPinned: source.isPinned } : {}),
              };
            });
          // When a full restore carries no items for Default Project itself but
          // changes its pin state, pass only `isPinned` so we never overwrite
          // target pool bindings or trigger default-workspace checks.
          const pinOnly = fullRestore
            ? (() => {
                const pinnedHere = new Set(listPinnedProjectIds());
                return v2Master.projects.flatMap((source) => {
                  const targetId = plan.projectIdMap[source.sourceId];
                  if (
                    !source.isDefault ||
                    source.isPinned === undefined ||
                    !targetId ||
                    usedSourceProjectIds.has(source.sourceId) ||
                    source.isPinned === pinnedHere.has(targetId)
                  ) {
                    return [];
                  }
                  const existing = getProject(targetId);
                  if (!existing) {
                    return [];
                  }
                  return [
                    {
                      targetId,
                      name: existing.name,
                      description: existing.description,
                      create: false as const,
                      isPinned: source.isPinned,
                    },
                  ];
                });
              })()
            : [];
          return { projectInputs: projects, pinOnlyProjectInputs: pinOnly };
        })()
      : { projectInputs: [], pinOnlyProjectInputs: [] };
  if (plan) {
    validateExistingProjectDefaultWorkspaceTargets(plan);
  }
  if (plan && v2Master) {
    validateV6ProjectDefaultWorkspacePlan(v2Master, plan, projectInputs);
  }
  const existingProjects = readExistingProjects(projectInputs, fullRestore);
  // Only a project this import creates takes the archive's parent; one that
  // is already here keeps its own.
  const importedParents =
    plan && v2Master
      ? mapImportedProjectParents(v2Master.projects, projectInputs, plan.projectIdMap)
      : { parentTargets: new Map<string, string>(), dropped: [] };
  if (
    master.schemaVersion === 1 &&
    master.entities.some((entity) => ["agent", "workspace", "job", "flow"].includes(entity.type)) &&
    !resolution.targetProjectId
  ) {
    throw new Error("target project is required for legacy V1 project-linked entities");
  }

  if (plan) {
    assertPlacedFolders(plan.entities);
  }
  updateImportStatus(importId, "applying", {
    resolutionJson: JSON.stringify(plan ?? resolution),
  });

  const db = getDb();
  // Filesystem writes are not covered by the SQLite transaction, so collect
  // undo closures (run in reverse on rollback) and cleanup closures (run after
  // a successful commit, e.g. to drop snapshot backups).
  const fsUndo: Array<() => void | Promise<void>> = [];
  const fsCleanup: Array<() => void | Promise<void>> = [];
  const projectsBefore = exportProjectsBackupState();
  let projectGraphApplied = false;

  let applied = 0;
  let skipped = 0;
  const unwrittenKeys: string[] = [];
  let reader: InPlaceReader | null = null;
  const v1Memberships: Array<{
    targetProjectId: string;
    entityType: NonNullable<(typeof PROJECT_TYPE_BY_ENTITY_TYPE)[EntityType]>;
    targetEntityId: string;
    mode: "add" | "set";
  }> = [];
  try {
    // Inside the try so a BEGIN failure (e.g. a stray open transaction) lands in
    // the catch and the import goes to "failed" rather than being stranded at
    // "applying".
    db.exec("BEGIN");
    if (plan && v2Master && (projectInputs.length > 0 || pinOnlyProjectInputs.length > 0)) {
      for (const projectInput of projectInputs) {
        if (!projectInput.create || projectInput.avatar.kind !== "image") {
          continue;
        }
        const source = v2Master.projects.find((project) => project.sourceId === projectInput.sourceId);
        if (!source?.avatarAsset) {
          throw new Error("project avatar asset is missing");
        }
        fsUndo.push(
          await installImportedProjectAvatar(join(extractDir, source.avatarAsset.path), projectInput.targetId),
        );
      }
      // Create/map project containers before project-owned filesystem entities.
      const created = applyProjectGraph({
        projects: [
          ...projectInputs.map((project) => {
            const parentTargetId = importedParents.parentTargets.get(project.targetId);
            return parentTargetId === undefined ? project : { ...project, parentTargetId };
          }),
          ...pinOnlyProjectInputs,
        ],
        memberships: [],
      });
      reportDroppedParents([...importedParents.dropped, ...created.droppedParents]);
      projectGraphApplied = true;
    }
    const entityByKey = new Map(master.entities.map((entity) => [`${entity.type}:${entity.id}`, entity]));
    const inPlanOrder = plan
      ? plan.entities.flatMap((planned) => {
          const entity = entityByKey.get(planned.sourceKey);
          return entity ? [entity] : [];
        })
      : restorableManifest(master, diff).entities;
    // A V1 archive has no plan, which is what maps an agent id this instance
    // would not write, or leaves that agent out (`import-plan.ts`).
    const unplannedAgentTargets = plan ? {} : canonicalAgentTargets(inPlanOrder);
    const unplannedEntityIdMap = Object.keys(unplannedAgentTargets).length > 0 ? unplannedAgentTargets : undefined;
    // The `instance` part goes last: it stages files for the boot step, and
    // its vault items follow the entities, as the plan orders a full restore.
    const isInstance = (entity: (typeof inPlanOrder)[number]) => (entity.type as string) === INSTANCE_ENTITY_TYPE;
    const entitiesToApply = [...inPlanOrder.filter((entity) => !isInstance(entity)), ...inPlanOrder.filter(isInstance)];
    let handled = 0;
    const plannedByKey = new Map(plan?.entities.map((entity) => [entity.sourceKey, entity]) ?? []);
    const work: Array<{ entity: ManifestEntity; key: string; planned: ImportPlan["entities"][number] | undefined }> =
      [];
    for (const entity of entitiesToApply) {
      const key = `${entity.type}:${entity.id}`;
      const planned = plan ? plannedByKey.get(key) : undefined;
      if (plan && !planned) {
        continue;
      }
      if (!hasApplier(entity.type)) {
        if (!isInstance(entity)) {
          skipped++;
        }
        continue;
      }
      if (plan && (planned!.operation === "skip" || planned!.operation === "keep")) {
        if (!isInstance(entity)) {
          skipped++;
        }
        continue;
      }
      if (!plan && entity.type === "agent" && !isWritableAgentId(unplannedAgentTargets[key] ?? entity.id)) {
        skipped++;
        unwrittenKeys.push(key);
        continue;
      }
      if (resolution.missingDeps === "skip" && unresolvedMissingDepKeys.has(key)) {
        if (!isInstance(entity)) {
          skipped++;
          unwrittenKeys.push(key);
        }
        continue;
      }
      work.push({ entity, key, planned });
    }
    const applying: ReadonlySet<string> = new Set(work.map((item) => item.key));
    const archive = await StagedArchive.open(importId, listStagedPartPaths(importId), rec.exportId);
    options.onArchiveOpened?.();
    reader = new InPlaceReader(
      importId,
      archive,
      extractDir,
      work.map((item) => item.entity),
    );
    // Parts holding nothing this apply writes go now.
    await reader.releaseConsumedParts();
    const instanceWork = work.find((item) => (item.entity.type as string) === INSTANCE_ENTITY_TYPE);
    const isFullRestore = Boolean(instanceWork);
    let instanceOperatorParticipation:
      | { mode: "skip-all" }
      | { mode: "skip-keys"; coveredSessionKeys: ReadonlySet<string> }
      | undefined;
    if (instanceWork) {
      // Read the instance bundle with the same size limit and failure rules as
      // `apply-instance.ts` so a corrupted bundle never falls back silently and
      // produces duplicate participation entries from both transcript and dump.
      const instancePath = instanceWork.entity.path || INSTANCE_ARCHIVE_PATHS.primary;
      const bundle = JSON.parse((await archive.readBuffer(instancePath)).toString("utf-8")) as Partial<InstanceBundle>;
      const participationDump = bundle.rows?.find(
        (row) => row.database === "1p.db" && row.table === "session_operator_last",
      );
      if (participationDump) {
        const dumpRows = (await archive.readBuffer(participationDump.archivePath))
          .toString("utf-8")
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const inspected = inspectOperatorParticipationDump(dumpRows, getPlayerOneDb());
        instanceOperatorParticipation = inspected.isMultiPerson
          ? { mode: "skip-all" }
          : { mode: "skip-keys", coveredSessionKeys: inspected.coveredSessionKeys };
      }
    }
    for (const { entity, key, planned } of work) {
      const chosen = plan ? "overwrite" : (resolution.perEntity[key] ?? "overwrite");
      const applier = getApplier(entity.type);
      await reader.before(entity, applier.readsArchive === true);
      const wrote = await applier.apply(entity, {
        stagingDir: extractDir,
        resolution: chosen,
        includeSecrets: master.flags.includeSecrets,
        ...(plan ? {} : { unplanned: true }),
        entityIdMap: plan?.entityIdMap ?? unplannedEntityIdMap,
        projectIdMap: plan?.projectIdMap,
        targetId: planned?.targetId ?? unplannedAgentTargets[key],
        ownerless: planned?.ownerless,
        workspaceFiles: planned?.workspaceFiles,
        onlyMissing: planned?.onlyMissing,
        folder: planned?.folder,
        leaves: planned?.leaves,
        agentHere: planned?.agentHere,
        agentsStay: planned?.agentsStay,
        applying,
        inTransaction: true,
        fsUndo,
        fsCleanup,
        ...(applier.readsArchive ? { archive: reader.archive } : {}),
        importId,
        ...(options.hold ? { hold: options.hold } : {}),
        ...(options.approvingTurn ? { approvingTurn: options.approvingTurn } : {}),
        ...(options.actor ? { actor: options.actor } : {}),
        ...(isFullRestore ? { isFullRestore: true } : {}),
        ...(instanceOperatorParticipation ? { instanceOperatorParticipation } : {}),
      });
      await reader.after(entity);
      // The `instance` settings singleton is staged beside the items rather than
      // counted as one of them, matching `summary.counts` without `instance`.
      if (!isInstance(entity)) {
        if (wrote) {
          applied++;
        } else {
          skipped++;
          unwrittenKeys.push(key);
        }
        options.onProgress?.(++handled);
      }
      if (!plan && resolution.targetProjectId) {
        const projectType = PROJECT_TYPE_BY_ENTITY_TYPE[entity.type];
        if (projectType && (wrote || resolution.linkExistingToProjects?.includes(key))) {
          v1Memberships.push({
            targetProjectId: resolution.targetProjectId,
            entityType: projectType,
            targetEntityId: unplannedAgentTargets[key] ?? entity.id,
            mode: wrote ? "set" : "add",
          });
        }
      }
    }
    if (plan && v2Master) {
      // An agent's Workspace is in no project of its own. Brought in without
      // its agent it stands alone, so it gets one, as every such Workspace does.
      for (const { entity, planned } of work) {
        if (planned?.ownerless && entity.type === "workspace") {
          projectGraphApplied = true;
          ensureProjectEntityLinked("workspace", planned.targetId);
        }
      }
      // A connected memory's places, only for a row the `instance` part admitted
      // from the archive's own dump and brings at the next boot; its
      // every-project link is checked as every other is.
      const admitted = new Set(peekPreparedInstanceRestore(importId)?.connectedMemoryIds ?? []);
      const connected = withAdmittedConnectedMemories(plan, admitted);
      reportDroppedConnectedMemoryPlaces(connected.dropped);
      const graphPlan = connected.plan;
      validatePlannedGlobalLinkTargets(graphPlan.globalLinks, new Set(graphPlan.connectedMemoryIds ?? []));
      const importedSettings = mapImportedKnowledgeSettings(v2Master.knowledgeSettings ?? [], graphPlan, projectInputs);
      const kept: ReadonlySet<string> = fullRestore ? new Set() : keptItemKeys(plan);
      const graphResult = applyProjectGraph({
        projects: projectInputs.map((project) => ({ ...project, create: false })),
        memberships: graphPlan.memberships.map((membership) => ({
          targetProjectId: membership.targetProjectId,
          entityType: membership.entityType,
          targetEntityId: membership.targetEntityId,
          mode: membership.mode,
          access: importedMembershipAccess(membership, kept),
        })),
        globalLinks: graphPlan.globalLinks.map((link) => ({
          entityType: link.entityType,
          targetEntityId: link.targetEntityId,
          access: importedGlobalLinkAccess(link, kept),
        })),
        knowledgeSettings: importedSettings.settings,
      });
      reportDroppedMemberships(graphResult.droppedMemberships);
      reportDroppedKnowledgeSettings([...importedSettings.dropped, ...graphResult.droppedKnowledgeSettings]);
      if (projectInputs.length > 0 || plan.memberships.length > 0 || plan.globalLinks.length > 0) {
        projectGraphApplied = true;
      }
      const projectDefaults = defaultWorkspacesToWrite(plan.projectDefaultWorkspaces, existingProjects, kept);
      validatePlannedProjectDefaultWorkspaceTargets(projectDefaults);
      for (const projectDefault of projectDefaults) {
        setProjectDefaultWorkspace(projectDefault.targetProjectId, projectDefault.targetWorkspaceId);
      }
      if (existingProjects.size > 0) {
        options.recordExistingProjects?.(describeExistingProjects(existingProjects, projectDefaults));
      }
      if (plan.foldSourceConnections.length > 0) {
        projectGraphApplied = true;
        const resourceDerivedSourceIds = getContextSourceResourceSourceIds();
        for (const connection of plan.foldSourceConnections) {
          if (resourceDerivedSourceIds.has(connection.targetSourceId)) {
            throw new Error(
              `Fold source '${connection.targetSourceId}' is now managed through its Memory Space or Workspace`,
            );
          }
          addProjectFoldSource(connection.targetProjectId, connection.targetSourceId, connection.priority);
        }
      }
    } else if (resolution.targetProjectId && v1Memberships.length > 0) {
      const target = getProject(resolution.targetProjectId);
      if (!target) {
        throw new Error(`target project not found: ${resolution.targetProjectId}`);
      }
      reportDroppedMemberships(
        applyProjectGraph({
          projects: [
            {
              targetId: target.id,
              name: target.name,
              description: target.description,
              avatar: target.avatar,
              create: false,
            },
          ],
          memberships: v1Memberships,
        }).droppedMemberships,
      );
      projectGraphApplied = true;
    }
    if (plan && v2Master && v2Master.schemaVersion < 6) {
      await provisionLegacyImportedProjectDefaults(projectInputs, fsUndo);
    }
    if (fullRestore) {
      options.recordItemsSaved?.();
    }
    db.exec("COMMIT");
    bringImportedMemoryLinksLevel();
  } catch (err) {
    const compensationErrors: string[] = [];
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back / no active txn
    }
    for (const undo of fsUndo.toReversed()) {
      try {
        await undo();
      } catch {
        compensationErrors.push("resource compensation failed");
      }
    }
    if (projectGraphApplied) {
      try {
        restoreProjectsBackupState(projectsBefore);
      } catch (restoreError) {
        compensationErrors.push(
          restoreError instanceof Error ? restoreError.message : "project graph compensation failed",
        );
      }
    }
    reader?.close();
    const msg = err instanceof Error ? err.message : String(err);
    const needsAttention = compensationErrors.length > 0;
    updateImportStatus(importId, needsAttention ? "needs_attention" : "failed", {
      error: needsAttention ? `${msg}; ${compensationErrors.join("; ")}` : msg,
    });
    writeAudit(rec.createdBy, needsAttention ? "import.needs_attention" : "import.failed", importId, {
      error: msg,
      ...(needsAttention ? { compensationErrors } : {}),
    });
    throw err;
  }

  // Committed: every part has been read, so none is needed any more.
  if (reader) {
    reader.close();
    await markPartsConsumed(importId, reader.archive.partNumbers);
  }

  // Committed — drop filesystem snapshot backups.
  for (const done of fsCleanup) {
    try {
      await done();
    } catch {
      // best-effort cleanup
    }
  }
  // A full restore's `instance` part is staged; its journal is written only
  // now, after the commit, so a failed apply never leaves a pending restore.
  let instanceRestore: PreparedInstanceRestore | null;
  try {
    instanceRestore = commitPreparedInstanceRestore({
      importId,
      exportId: master.exportId,
      ...(options.recordHold ? { recordHold: options.recordHold } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    updateImportStatus(importId, "needs_attention", { error: `the restore could not be scheduled: ${msg}` });
    writeAudit(rec.createdBy, "import.needs_attention", importId, { error: msg });
    throw err;
  }
  updateImportStatus(importId, instanceRestore ? "awaiting_restart" : "applied", { appliedAt: Date.now() });
  writeAudit(options.actor ?? rec.createdBy, "import.apply", importId, {
    applied,
    skipped,
    fullRestore: instanceRestore !== null,
  });
  // Applied: its staging is read no more. A full restore keeps it through its
  // restart; the applied-staging sweep deletes it once the restart has put
  // everything in place, never in the boot path (`applied-staging-sweep.ts`).
  await discardStagingOfApplied(importId);
  return {
    applied,
    skipped,
    ...(unwrittenKeys.length > 0 ? { unwrittenKeys } : {}),
    ...(instanceRestore ? { instanceRestore } : {}),
  };
}
