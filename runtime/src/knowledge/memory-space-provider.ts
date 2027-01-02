import { statSync } from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { relativeWithin } from "../canon/paths.js";
import { resolveMemorySystemFoldSourceId } from "../context-sources/service.js";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import type { MemoryProviderId } from "../memory-providers/types.js";
import { listInstanceMemorySpaces } from "../memory-space-registry/registry.js";
import {
  MEMORY_SPACE_BASELINE_LOCK_PATHS,
  canonicalMemorySpaceRoot,
  maintainMemorySpaceBaseline,
  memorySpaceRootFingerprint,
} from "../memory-spaces/baseline.js";
import { MemorySpacePermanentFaultError, MemorySpaceTransientFaultError } from "../memory-spaces/provider.js";
import type {
  MemorySpaceDescriptor,
  MemorySpacePendingInputs,
  MemorySpacePendingOptions,
  MemorySpaceProvider,
  MemorySpaceSelector,
  MemorySpaceSnapshot,
} from "../memory-spaces/provider.js";
import type { WorkspaceRef } from "../orchestration/types.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { getGlobalMemoryConnection } from "../projects/memory-connections.js";
import { handleSearchWithHits } from "../search/context-search.js";
import {
  createWorkspaceDirectory,
  deleteWorkspaceDirectory,
  deleteWorkspaceFile,
  inspectWorkspaceTree,
  listWorkspaceDirectory,
  moveWorkspaceFile,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
} from "../workspaces/files.js";
import { workspaceList } from "../workspaces/manager.js";
import { repairMemorySpaceContainer } from "./memory-space-container.js";
import { memorySystemPendingWork, pendingWorkSnapshot, type PendingWork } from "./memory-space-pending-work.js";
import { memorySpaceProjectAssociations } from "./memory-space-projects.js";
import { spaceLocalUnreadableFault } from "./memory-space-unreadable-fault.js";
import {
  getMemorySystem,
  listMemorySystems,
  memorySystemInboxPath,
  memorySystemRootIsLink,
  readMemorySystemSleepContract,
  readOptionalMemorySystemSleepNotes,
  readOptionalMemorySystemSleepRecall,
  readOptionalMemorySystemSleepSummary,
  readSettingsForSleep,
  readSettingsForSleepAsync,
  resolveNestedMemorySystemRoots,
  resolveZones,
  type MemorySystemRow,
} from "./memory-systems.js";

const TEXT_MIME_PREFIXES = [
  "text/",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/toml",
  "application/x-sh",
];

function isTextMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return TEXT_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Through the canon API: `workspaces.localPath` and `memory_systems.system_root`
 * are two INDEPENDENTLY persisted columns for one tree. Raw, a Space whose row
 * was written under the other spelling reported
 * `memory_workspace_not_registered` and Sleep refused to run.
 */
function rowForSelector(selector: MemorySpaceSelector): MemorySystemRow | null {
  if ("slug" in selector) {
    return getMemorySystem(selector.slug);
  }
  return listMemorySystems().find((row) => row.memory_id === selector.id) ?? null;
}

function requireRow(selector: MemorySpaceSelector): MemorySystemRow {
  const row = rowForSelector(selector);
  if (!row) {
    const value = "slug" in selector ? selector.slug : selector.id;
    throw new Error(`memory_space_not_found:${value}`);
  }
  return row;
}

/**
 * What Player One seeds a Space's sleep settings from when it first sees the Space:
 * the Space's own `system/settings.json`, which is what its create (or its
 * restore) asked for. The registry's `memory_systems.sleep_enabled` is a mirror
 * of that file and is not consulted: tenants that went through the emergency
 * sleep disable of 2026-07-21 still carry a `memory_sleep_emergency_disable`
 * trigger that pins every registry row to 0, so reading the mirror seeded each
 * new Space with sleep off although it was created with sleep on (v0.3.280
 * and v0.3.282 shakedowns on tenant-1a2b3c4e). A Space Player One already knows keeps
 * its coordinator row; this seed never changes it.
 */
const LIST_SPACES_SLICE_MS = 16;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function legacySleepFallback(row: MemorySystemRow, error: unknown): NonNullable<MemorySpaceDescriptor["legacySleep"]> {
  return {
    enabled: false,
    thresholdFiles: row.threshold_files,
    thresholdMinutes: row.threshold_minutes,
    lastCompletedAt: row.last_sleep_at,
    lastStartedAt: row.last_sleep_started_at,
    faultAt: row.sleep_fault_at,
    faultReason: error instanceof Error ? error.message : String(error),
  };
}

function legacySleepFromSettings(
  row: MemorySystemRow,
  settings: ReturnType<typeof readSettingsForSleep>,
): NonNullable<MemorySpaceDescriptor["legacySleep"]> {
  return {
    enabled: settings.sleep.enabled,
    thresholdFiles: settings.sleep.threshold_files,
    thresholdMinutes: settings.sleep.threshold_minutes,
    lastCompletedAt: row.last_sleep_at,
    lastStartedAt: row.last_sleep_started_at,
    faultAt: row.sleep_fault_at,
    faultReason: row.sleep_fault_reason,
  };
}

function legacySleep(row: MemorySystemRow): NonNullable<MemorySpaceDescriptor["legacySleep"]> {
  try {
    return legacySleepFromSettings(row, readSettingsForSleep(row.system_root, row.workspace_path));
  } catch (error) {
    return legacySleepFallback(row, error);
  }
}

async function legacySleepAsync(row: MemorySystemRow): Promise<NonNullable<MemorySpaceDescriptor["legacySleep"]>> {
  try {
    return legacySleepFromSettings(row, await readSettingsForSleepAsync(row.system_root, row.workspace_path));
  } catch (error) {
    return legacySleepFallback(row, error);
  }
}

function buildDescriptor(
  row: MemorySystemRow,
  sleep: NonNullable<MemorySpaceDescriptor["legacySleep"]>,
  provider?: MemoryProviderId,
): MemorySpaceDescriptor {
  return {
    id: row.memory_id,
    bindingVersion: row.binding_version,
    ...(provider ? { provider } : {}),
    slug: row.slug,
    title: row.title,
    kind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    audience: row.audience,
    purpose: row.purpose,
    summary: row.summary,
    categories: [...row.categories],
    projectAssociations: memorySpaceProjectAssociations(row),
    globallyAvailable: getGlobalMemoryConnection(row.memory_id) !== null,
    createdAt: row.created_at,
    legacySleep: sleep,
  };
}

function descriptor(row: MemorySystemRow, provider?: MemoryProviderId): MemorySpaceDescriptor {
  return buildDescriptor(row, legacySleep(row), provider);
}

async function descriptorAsync(row: MemorySystemRow, provider?: MemoryProviderId): Promise<MemorySpaceDescriptor> {
  return buildDescriptor(row, await legacySleepAsync(row), provider);
}

function permanentTargetFaultDetails(
  row: MemorySystemRow,
  error: unknown,
): ConstructorParameters<typeof MemorySpacePermanentFaultError>[0] | null {
  const osCode = (error as NodeJS.ErrnoException | undefined)?.code;
  let registeredRootUnavailable = false;
  if (osCode === "ENOENT" || osCode === "ENOTDIR") {
    try {
      registeredRootUnavailable = !statSync(row.system_root).isDirectory();
    } catch (rootError) {
      const rootCode = (rootError as NodeJS.ErrnoException | undefined)?.code;
      registeredRootUnavailable = rootCode === "ENOENT" || rootCode === "ENOTDIR";
    }
  }
  if (registeredRootUnavailable) {
    return {
      category: "target_access",
      code: "memory_space_root_missing",
      reason: `The registered root for Memory Space ${row.slug} is missing or is not a directory.`,
      remediation: "Restore or re-register the Memory Space root, then re-enable Sleep.",
    };
  }
  // Its readers refuse a root that is itself a link (or has a linked ancestor
  // under its workspace), each under its own code (`memory-space-safe-open.ts`);
  // say what is wrong once, whichever ran first.
  if (memorySystemRootIsLink(row.system_root, row.workspace_path)) {
    return {
      category: "target_access",
      code: "memory_space_root_link",
      reason: `The registered root for Memory Space ${row.slug} is a link, which Sleep does not follow.`,
      remediation:
        "Replace the link with the directory it names, or register that directory instead, then re-enable Sleep.",
    };
  }
  // These helpers expose stable leading machine codes. Translate only that
  // exact token; never infer fault scope or permanence from human prose.
  const machineCode = error instanceof Error ? error.message.split(":", 1)[0] : "";
  if (machineCode === "engram_sleep_contract_missing") {
    return {
      category: "contract",
      code: "memory_contract_missing",
      reason: `Memory Space ${row.slug} is missing a required sleep contract.`,
      remediation: "Restore README.md, READ.md and WRITE.md as regular files, then re-enable Sleep.",
    };
  }
  if (machineCode === "engram_sleep_contract_unsafe") {
    return {
      category: "contract",
      code: "memory_contract_unsafe",
      reason: `Memory Space ${row.slug} has a required contract outside its safe file boundary.`,
      remediation:
        "Replace the unsafe contract with a regular file inside the Memory Space root, then re-enable Sleep.",
    };
  }
  if (
    machineCode === "engram_sleep_settings_unsafe" ||
    machineCode === "engram_sleep_settings_invalid_json" ||
    machineCode === "engram_sleep_settings_invalid" ||
    machineCode.startsWith("engram_sleep_zones_")
  ) {
    return {
      category: "configuration",
      code: "memory_settings_invalid",
      reason: `Memory Space ${row.slug} has an invalid or unsafe settings contract.`,
      remediation: "Repair system/settings.json and its zone definitions, then re-enable Sleep.",
    };
  }
  if (
    machineCode === "engram_pending_zone_path_invalid" ||
    machineCode === "engram_pending_zone_unsafe" ||
    machineCode === "engram_pending_zone_entry_unsafe" ||
    machineCode === "engram_pending_manifest_unsafe" ||
    machineCode === "engram_pending_manifest_invalid" ||
    machineCode === "engram_pending_inbox_unsafe" ||
    machineCode === "engram_pending_inbox_entry_unsafe"
  ) {
    return {
      category: "pending_input",
      code: "memory_pending_layout_unsafe",
      reason: `Memory Space ${row.slug} has an unsafe pending-work layout or entry.`,
      remediation: "Repair the unsafe path, link or manifest inside the Memory Space, then re-enable Sleep.",
    };
  }
  // `physicalMemorySystemRoot` catches the original filesystem error and rethrows
  // this bare token, so it carries no `code` and the stat branch above cannot see
  // it. It is only ever raised for the target's OWN registered root -- a stale
  // candidate row is absorbed by the nested-root scan -- so it is the same
  // permanent target fault as a missing root. Left untranslated it reaches the
  // coordinator unclassified and trips the GLOBAL Engram circuit, which safety-
  // locked every Memory Space on a live tenant for three weeks (issue #342).
  if (machineCode === "memory_system_physical_root_unavailable") {
    return {
      category: "target_access",
      code: "memory_space_root_missing",
      reason: `The registered root for Memory Space ${row.slug} could not be resolved on disk.`,
      remediation: "Restore or re-register the Memory Space root, then re-enable Sleep.",
    };
  }
  if (machineCode === "memory_system_physical_root_ambiguous") {
    const conflicting = error instanceof Error ? error.message.slice(machineCode.length + 1).trim() : "";
    return {
      category: "configuration",
      code: "memory_space_root_ambiguous",
      reason: conflicting
        ? `Memory Space ${row.slug} resolves to the same physical root as ${conflicting}.`
        : `Memory Space ${row.slug} resolves to the same physical root as another registered Space.`,
      remediation: "Remove or re-register the duplicate Memory Space so each root resolves once, then re-enable Sleep.",
    };
  }
  if (
    machineCode === "memory_space_inbox_outside_target" ||
    machineCode === "memory_space_indexed_root_outside_target" ||
    machineCode === "memory_space_root_not_directory"
  ) {
    return {
      category: "configuration",
      code: "memory_layout_invalid",
      reason: `Memory Space ${row.slug} has an invalid registered layout.`,
      remediation: "Repair or re-register the Memory Space layout, then re-enable Sleep.",
    };
  }
  return null;
}

/** Classify what a target-local operation throws: permanent, Space-local and transient (`memory-space-unreadable-fault.ts`), or left for the global path. */
async function withTargetFaultBoundary<T>(row: MemorySystemRow, operation: () => T | PromiseLike<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof MemorySpacePermanentFaultError || error instanceof MemorySpaceTransientFaultError) {
      throw error;
    }
    const details = permanentTargetFaultDetails(row, error);
    if (details) {
      throw new MemorySpacePermanentFaultError(details);
    }
    throw spaceLocalUnreadableFault(row.slug, error) ?? error;
  }
}

function pendingInputs(row: MemorySystemRow, pending: PendingWork): MemorySpacePendingInputs {
  const inboxPath = path
    .relative(row.system_root, memorySystemInboxPath(row))
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  if (!inboxPath || inboxPath === ".." || inboxPath.startsWith("../")) {
    throw new Error("memory_space_inbox_outside_target");
  }
  return {
    hasWork: pending.hasWork,
    inboxPath,
    inboxFiles: pending.inboxFiles,
    inboxEntries: pending.inboxEntries.map((entry) => ({ ...entry })),
    organizeOnce: pending.organizeOnce.map((zone) => ({
      zone: zone.zone,
      newFiles: [...zone.newFiles],
    })),
    pendingKeys: pendingWorkSnapshot(pending),
    ...(pending.cleanupHasContent !== undefined ? { cleanupHasContent: pending.cleanupHasContent } : {}),
  };
}

async function containingWorkspace(target: string): Promise<{ id: string; relative: string } | null> {
  // The match and the remainder come from ONE call. Computing the relative
  // separately against the row's own spelling gives a correct match and a
  // `../../.1p/...` basePath.
  const workspaces = await workspaceList();
  const match = workspaces
    .map((candidate) => ({ candidate, relative: relativeWithin(candidate.localPath, target) }))
    .filter((entry) => entry.relative !== null)
    .toSorted((left, right) => right.candidate.localPath.length - left.candidate.localPath.length)[0];
  return match ? { id: match.candidate.id, relative: match.relative as string } : null;
}

async function workspaceAddress(row: MemorySystemRow): Promise<{
  id: string;
  basePath: string | null;
}> {
  const target = path.resolve(row.system_root);
  let match = await containingWorkspace(target);
  if (!match) {
    // An intact Space whose folder only lost its workspace row is repaired,
    // not turned off for good (old tracker #901); anything else stays the
    // permanent fault it always was, now saying what to register.
    const repair = await repairMemorySpaceContainer(row);
    if (!repair.repaired) {
      throw new MemorySpacePermanentFaultError({
        category: "target_access",
        code: "memory_workspace_not_registered",
        reason: repair.reason,
        remediation: repair.remediation,
      });
    }
    match = await containingWorkspace(target);
    if (!match) {
      throw new MemorySpacePermanentFaultError({
        category: "target_access",
        code: "memory_workspace_not_registered",
        reason: `Memory Space ${row.slug} is not inside a registered workspace, even after its folder was registered.`,
        remediation: `Check that the workspace registered for ${row.workspace_path} contains ${row.system_root}, then re-enable Sleep.`,
      });
    }
  }
  const relative = match.relative.replaceAll("\\", "/");
  return { id: match.id, basePath: relative || null };
}

function indexedRoot(row: MemorySystemRow): string {
  const relative = path
    .relative(row.system_root, path.dirname(memorySystemInboxPath(row)))
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  // path-comparison-allow: `system_root` against a path built from that same
  // row in this call (`memorySystemInboxPath(row)`); one string, one route.
  if (relative === ".." || relative.startsWith("../") || relative.startsWith("/")) {
    throw new Error("memory_space_indexed_root_outside_target");
  }
  return relative || ".";
}

async function snapshot(row: MemorySystemRow, options: MemorySpacePendingOptions = {}): Promise<MemorySpaceSnapshot> {
  const settings = readSettingsForSleep(row.system_root, row.workspace_path);
  const nestedRoots = resolveNestedMemorySystemRoots(row);
  const pending = pendingInputs(
    row,
    await memorySystemPendingWork(row, nestedRoots, { admittedPendingKeys: options.admittedPendingKeys }),
  );
  const address = await workspaceAddress(row);
  const foldSourceId = resolveMemorySystemFoldSourceId(row);
  if (!foldSourceId) {
    throw new MemorySpacePermanentFaultError({
      category: "fold",
      code: "memory_fold_source_missing",
      reason: `Memory Space ${row.slug} is not attached to a Fold source.`,
      remediation: "Attach the Memory Space to Fold, then re-enable Sleep.",
    });
  }
  const indexedRootPath = indexedRoot(row);
  const resolvedZones = resolveZones(settings);
  // Some upgraded legacy spaces lifted their inbox to the indexed root but
  // retained an engram/ subtree. Keep this compatibility zone stable even
  // after cleanup removes the directory so the frozen run binding still holds.
  const zones =
    row.is_legacy_engram &&
    settings.zones === null &&
    indexedRootPath === "." &&
    !resolvedZones.some((zone) => zone.path.replaceAll("\\", "/") === "engram")
      ? [...resolvedZones, { path: "engram", policy: "curated" as const }]
      : resolvedZones;
  return {
    ...descriptor(row),
    identity: {
      id: row.memory_id,
      bindingVersion: row.binding_version,
      rootFingerprint: memorySpaceRootFingerprint(row.system_root, row.workspace_path),
    },
    workspace: {
      ...address,
      canonicalRoot: canonicalMemorySpaceRoot(row.system_root, row.workspace_path),
    },
    layout: row.is_legacy_engram ? "legacy" : "two-zone",
    indexedRoot: indexedRootPath,
    nestedRoots,
    zoneRootsExplicit: settings.zones !== null,
    zones: zones.map((zone) => ({
      path: zone.path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, ""),
      policy: zone.mount ? "untouched" : zone.policy,
      mount: zone.mount ?? null,
    })),
    contracts: {
      readme: readMemorySystemSleepContract(row.system_root, "README.md", row.workspace_path),
      summary: readOptionalMemorySystemSleepSummary(row.system_root, row.workspace_path),
      recall: readOptionalMemorySystemSleepRecall(row.system_root, row.workspace_path),
      read: readMemorySystemSleepContract(row.system_root, "READ.md", row.workspace_path),
      write: readMemorySystemSleepContract(row.system_root, "WRITE.md", row.workspace_path),
      notes: readOptionalMemorySystemSleepNotes(row.system_root, row.workspace_path),
      // Retained on the SDK shape for deployment compatibility. Legacy
      // memory_write_skill settings are inert and are never injected.
      writeSkill: null,
    },
    fold: {
      sourceId: foldSourceId,
      projectSlug: row.fold_project,
      projectId: row.fold_project_id,
      endpointUrl: row.fold_endpoint_url,
    },
    pending,
  };
}

function normalizedTargetPath(value: string | undefined): string {
  const normalized = (value ?? ".").replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.replace(/^\/+|\/+$/g, "") || ".";
}

function pathIsNested(relativePath: string, nestedRoots: readonly string[]): boolean {
  const target = normalizedTargetPath(relativePath).toLowerCase();
  return nestedRoots.some((root) => {
    const normalizedRoot = normalizedTargetPath(root).toLowerCase();
    // path-comparison-allow: two already-relative, already-normalised
    // target-root strings; neither is an absolute host path.
    return target === normalizedRoot || target.startsWith(`${normalizedRoot}/`);
  });
}

function assertTargetPathAvailable(relativePath: string, nestedRoots: readonly string[]): void {
  if (pathIsNested(relativePath, nestedRoots)) {
    throw new Error("memory_space_path_belongs_to_nested_space");
  }
}

function refFor(row: MemorySystemRow): WorkspaceRef {
  return { provider: "local", uri: row.system_root };
}

function commitCallback(beforeCommit: (() => void | PromiseLike<void>) | undefined): () => Promise<void> {
  return async () => void (await beforeCommit?.());
}

const mutationLocks = new Map<string, Promise<void>>();

function mutationLockKey(row: MemorySystemRow, relativePath: string): string {
  const key = path.resolve(row.system_root, relativePath);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

async function withMutationLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = mutationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  mutationLocks.set(key, next);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (mutationLocks.get(key) === next) {
      mutationLocks.delete(key);
    }
  }
}

async function withMutationLocks<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(keys)].toSorted((left, right) => left.localeCompare(right));
  const acquire = async (index: number): Promise<T> => {
    const key = ordered[index];
    if (!key) {
      return await operation();
    }
    return await withMutationLock(key, () => acquire(index + 1));
  };
  return await acquire(0);
}

export function createMemorySpaceProvider(): MemorySpaceProvider {
  return {
    // The instance's own spaces, as the one registry lists them, each with the provider that keeps it.
    async listSpaces() {
      const spaces = listInstanceMemorySpaces();
      const descriptors: MemorySpaceDescriptor[] = [];
      let sliceStartedAt = performance.now();
      for (let index = 0; index < spaces.length; index += 1) {
        if (index > 0 && performance.now() - sliceStartedAt >= LIST_SPACES_SLICE_MS) {
          await yieldToEventLoop();
          sliceStartedAt = performance.now();
        }
        const space = spaces[index];
        descriptors.push(await descriptorAsync(space.system, space.provider));
      }
      return descriptors;
    },
    async getSnapshot(selector, options) {
      const row = rowForSelector(selector);
      return row ? await withTargetFaultBoundary(row, () => snapshot(row, options)) : null;
    },
    async maintainBaseline(request) {
      const row = requireRow(request.selector);
      return await withTargetFaultBoundary(row, () =>
        withMutationLocks(
          MEMORY_SPACE_BASELINE_LOCK_PATHS.map((relativePath) => mutationLockKey(row, relativePath)),
          () => maintainMemorySpaceBaseline(row, request.expectedIdentity),
        ),
      );
    },
    async inspectPending(selector, options) {
      const row = requireRow(selector);
      return await withTargetFaultBoundary(row, async () => {
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        return pendingInputs(
          row,
          await memorySystemPendingWork(row, nestedRoots, {
            signal: options?.signal,
            admittedPendingKeys: options?.admittedPendingKeys,
          }),
        );
      });
    },
    async searchContext(selector, request) {
      const row = requireRow(selector);
      const sourceId = resolveMemorySystemFoldSourceId(row);
      if (!sourceId) {
        throw new MemorySpacePermanentFaultError({
          category: "fold",
          code: "memory_fold_source_missing",
          reason: `Memory Space ${row.slug} is not attached to a Fold source.`,
          remediation: "Attach the Memory Space to Fold, then re-enable Sleep.",
        });
      }
      const limit =
        typeof request.limit === "number" && Number.isFinite(request.limit)
          ? Math.max(1, Math.min(20, Math.floor(request.limit)))
          : 5;
      const result = await handleSearchWithHits(
        "memory-space-provider",
        {
          query: request.query,
          ...(request.query2 ? { query2: request.query2 } : {}),
          sources: [sourceId],
          limit,
          providers: {
            fold: limit,
            fts5: 0,
            skills: 0,
            tools: 0,
            flows: 0,
            triggers: 0,
            forge_templates: 0,
            agents: 0,
          },
        },
        undefined,
        undefined,
        { kind: "operator_memory", sourceId },
      );
      return {
        text: result.text,
        hits: result.hits.map((hit) => ({
          provider: hit.provider,
          ...(hit.type ? { type: hit.type } : {}),
          path: hit.path,
          ...(hit.file_path ? { filePath: hit.file_path } : {}),
          ...(hit.line_start !== undefined ? { lineStart: hit.line_start } : {}),
          ...(hit.line_end !== undefined ? { lineEnd: hit.line_end } : {}),
          ...(hit.score !== undefined ? { score: hit.score } : {}),
          snippet: hit.snippet,
          ...(hit.sections ? { sections: hit.sections } : {}),
          ...(hit.angle !== undefined ? { angle: hit.angle } : {}),
          ...(hit.angles ? { angles: hit.angles } : {}),
          ...(hit.query_scores
            ? {
                queryScores: hit.query_scores.map((entry) => ({
                  angle: entry.angle,
                  score: entry.score,
                })),
              }
            : {}),
        })),
      };
    },
    files: {
      async inspect({ selector, path: relativePath }) {
        const row = requireRow(selector);
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        assertTargetPathAvailable(relativePath ?? ".", nestedRoots);
        const result = await inspectWorkspaceTree(refFor(row), relativePath, {
          allowEntry: (entry) => !pathIsNested(entry, nestedRoots),
        });
        return {
          path: result.path,
          counts: result.counts,
          removableEmptyDirectories: result.removableEmptyDirectories,
          truncated: result.truncated,
          emptyDirectoriesTruncated: result.emptyDirectoriesTruncated,
          limits: result.limits,
        };
      },
      async list({ selector, path: relativePath }) {
        const row = requireRow(selector);
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        assertTargetPathAvailable(relativePath ?? ".", nestedRoots);
        const result = await listWorkspaceDirectory(refFor(row), relativePath, false, {
          enforcePhysicalContainment: true,
          allowEntry: (entry) => !pathIsNested(entry, nestedRoots),
        });
        return { path: result.path, entries: result.entries };
      },
      async search({ selector, query, path: relativePath, limit }) {
        const row = requireRow(selector);
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        assertTargetPathAvailable(relativePath ?? ".", nestedRoots);
        const result = await searchWorkspace(refFor(row), query, relativePath, limit, {
          enforcePhysicalContainment: true,
          allowEntry: (entry) => !pathIsNested(entry, nestedRoots),
        });
        return { path: result.path, query: result.query, hits: result.hits };
      },
      async read({ selector, path: relativePath }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        const result = await readWorkspaceFileForDownload(refFor(row), relativePath, {
          enforcePhysicalContainment: true,
        });
        const text = isTextMime(result.mimeType);
        return {
          path: result.path,
          fileName: result.fileName,
          mimeType: result.mimeType,
          size: result.size,
          encoding: text ? "utf-8" : "base64",
          content: text ? Buffer.from(result.contentBase64, "base64").toString("utf8") : result.contentBase64,
        };
      },
      async write({ selector, path: relativePath, content, overwrite = true, beforeCommit }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        return await withMutationLocks([mutationLockKey(row, relativePath)], () =>
          writeWorkspaceFileFromBase64(
            refFor(row),
            relativePath,
            Buffer.from(content, "utf8").toString("base64"),
            overwrite,
            commitCallback(beforeCommit),
          ),
        );
      },
      async edit({ selector, path: relativePath, oldString, newString, replaceAll = false, beforeCommit }) {
        if (!oldString) {
          throw new Error("memory_space_edit_old_string_empty");
        }
        if (oldString === newString) {
          throw new Error("memory_space_edit_noop");
        }
        const row = requireRow(selector);
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        assertTargetPathAvailable(relativePath, nestedRoots);
        const ref = refFor(row);
        return await withMutationLocks([mutationLockKey(row, relativePath)], async () => {
          const currentFile = await readWorkspaceFileForDownload(ref, relativePath, {
            enforcePhysicalContainment: true,
          });
          const current = decodeUtf8ForEdit(Buffer.from(currentFile.contentBase64, "base64"), relativePath);
          let occurrences = 0;
          for (let offset = 0; ; ) {
            const found = current.indexOf(oldString, offset);
            if (found === -1) {
              break;
            }
            occurrences += 1;
            offset = found + oldString.length;
          }
          if (occurrences === 0) {
            throw new Error("memory_space_edit_old_string_not_found");
          }
          if (occurrences > 1 && !replaceAll) {
            throw new Error(`memory_space_edit_old_string_not_unique:${occurrences}`);
          }
          // The replacement is a function because `replace` expands `$'`, `$&`
          // and `$$` in a replacement string; the new text is written as given.
          const updated = replaceAll
            ? current.split(oldString).join(newString)
            : current.replace(oldString, () => newString);
          const result = await writeWorkspaceFileFromBase64(
            ref,
            relativePath,
            Buffer.from(updated, "utf8").toString("base64"),
            true,
            commitCallback(beforeCommit),
          );
          return { ...result, replacements: replaceAll ? occurrences : 1 };
        });
      },
      async move({ selector, path: relativePath, destinationPath, beforeCommit }) {
        const row = requireRow(selector);
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        assertTargetPathAvailable(relativePath, nestedRoots);
        assertTargetPathAvailable(destinationPath, nestedRoots);
        return await withMutationLocks(
          [mutationLockKey(row, relativePath), mutationLockKey(row, destinationPath)],
          () => moveWorkspaceFile(refFor(row), relativePath, destinationPath, commitCallback(beforeCommit)),
        );
      },
      async delete({ selector, path: relativePath, beforeCommit }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        return await withMutationLocks([mutationLockKey(row, relativePath)], () =>
          deleteWorkspaceFile(refFor(row), relativePath, commitCallback(beforeCommit)),
        );
      },
      async createDirectory({ selector, path: relativePath, beforeCommit }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        const parentPath = path.dirname(relativePath);
        return await withMutationLocks([mutationLockKey(row, parentPath), mutationLockKey(row, relativePath)], () =>
          createWorkspaceDirectory(refFor(row), relativePath, commitCallback(beforeCommit)),
        );
      },
      async deleteDirectory({ selector, path: relativePath, beforeCommit }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        const parentPath = path.dirname(relativePath);
        return await withMutationLocks([mutationLockKey(row, parentPath), mutationLockKey(row, relativePath)], () =>
          deleteWorkspaceDirectory(refFor(row), relativePath, commitCallback(beforeCommit)),
        );
      },
    },
  };
}

export function createMemorySpaceProviderService(api: PlayerOnePluginApi) {
  let unregister: (() => void) | undefined;
  return {
    id: "memory-space-provider",
    async start() {
      unregister = api.runtime.memorySpaces.registerProvider(createMemorySpaceProvider());
      api.logger.info("[memory-spaces] provider registered");
    },
    async stop() {
      unregister?.();
      unregister = undefined;
    },
  };
}
