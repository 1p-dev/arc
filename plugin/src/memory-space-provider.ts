import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import * as path from "node:path";

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type {
  MemorySpaceDescriptor,
  MemorySpacePendingInputs,
  MemorySpaceProvider,
  MemorySpaceSelector,
  MemorySpaceSnapshot,
} from "openclaw/plugin-sdk/memory-spaces";

import { resolveMemorySystemFoldSourceId } from "./context-sources.js";
import {
  getMemorySystem,
  listMemorySystems,
  memorySystemInboxPath,
  memorySystemPendingWork,
  pendingWorkSnapshot,
  readMemorySystemSleepContract,
  readOptionalMemorySystemSleepNotes,
  readSettingsForSleep,
  resolveNestedMemorySystemRoots,
  resolveZones,
  type MemorySystemRow,
  type PendingWork,
} from "./memory-systems.js";
import {
  getGlobalMemoryConnection,
  listProjectMemoryConnections,
  listProjects,
  listProjectsForEntity,
} from "./projects.js";
import { readCanonicalBundledSkill } from "./skills-sync.js";
import { workspaceList } from "./tools/workspace-manager.js";
import type { WorkspaceRef } from "./types.js";
import {
  deleteWorkspaceFile,
  listWorkspaceDirectory,
  moveWorkspaceFile,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
} from "./workspace.js";
import { handleSearchWithHits } from "./tools/context-search.js";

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

function pathIsWithin(rootValue: string, targetValue: string): boolean {
  const root = path.resolve(rootValue);
  const target = path.resolve(targetValue);
  const relative = path.relative(root, target);
  return relative === "" ||
    (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`) && relative !== "..");
}

function canonicalRoot(systemRoot: string): string {
  const resolved = realpathSync.native(systemRoot);
  if (!statSync(resolved).isDirectory()) throw new Error("memory_space_root_not_directory");
  return resolved;
}

function rootFingerprint(systemRoot: string): string {
  const canonical = canonicalRoot(systemRoot);
  const stat = statSync(canonical, { bigint: true });
  return createHash("sha256")
    .update(JSON.stringify({
      canonicalRoot: process.platform === "win32" ? canonical.toLowerCase() : canonical,
      device: stat.dev.toString(),
      inode: stat.ino.toString(),
      birthtimeNs: stat.birthtimeNs.toString(),
    }))
    .digest("hex");
}

function rowForSelector(selector: MemorySpaceSelector): MemorySystemRow | null {
  if ("slug" in selector) return getMemorySystem(selector.slug);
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

function projectAssociations(row: MemorySystemRow): Array<{ id: string; name: string }> {
  const projects = row.space_kind === "agent" && row.owner_agent_id
    ? listProjectsForEntity("agent", row.owner_agent_id)
    : [
        ...listProjects().filter((project) =>
          listProjectMemoryConnections(project.id).some(
            (connection) => connection.memoryId === row.slug,
          ),
        ),
        ...listProjectsForEntity("memory", row.slug),
      ];
  return [...new Map(projects.map((project) => [project.id, project])).values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(({ id, name }) => ({ id, name }));
}

function legacySleep(row: MemorySystemRow): NonNullable<MemorySpaceDescriptor["legacySleep"]> {
  let settings;
  try {
    settings = readSettingsForSleep(row.system_root);
  } catch (error) {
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
  return {
    enabled: row.sleep_enabled && settings.sleep.enabled,
    thresholdFiles: settings.sleep.threshold_files,
    thresholdMinutes: settings.sleep.threshold_minutes,
    lastCompletedAt: row.last_sleep_at,
    lastStartedAt: row.last_sleep_started_at,
    faultAt: row.sleep_fault_at,
    faultReason: row.sleep_fault_reason,
  };
}

function descriptor(row: MemorySystemRow): MemorySpaceDescriptor {
  return {
    id: row.memory_id,
    slug: row.slug,
    title: row.title,
    kind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    audience: row.audience,
    purpose: row.purpose,
    summary: row.summary,
    categories: [...row.categories],
    projectAssociations: projectAssociations(row),
    globallyAvailable: getGlobalMemoryConnection(row.slug) !== null,
    createdAt: row.created_at,
    legacySleep: legacySleep(row),
  };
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
    inboxEntries: [...pending.inboxEntries],
    organizeOnce: pending.organizeOnce.map((zone) => ({
      zone: zone.zone,
      newFiles: [...zone.newFiles],
    })),
    pendingKeys: pendingWorkSnapshot(pending),
  };
}

async function workspaceAddress(row: MemorySystemRow): Promise<{
  id: string;
  basePath: string | null;
}> {
  const target = path.resolve(row.system_root);
  const workspace = (await workspaceList())
    .filter((candidate) => pathIsWithin(candidate.localPath, target))
    .sort((left, right) => right.localPath.length - left.localPath.length)[0];
  if (!workspace) throw new Error("memory_space_workspace_not_registered");
  const relative = path.relative(workspace.localPath, target).replaceAll("\\", "/");
  return { id: workspace.id, basePath: relative || null };
}

function indexedRoot(row: MemorySystemRow): string {
  const relative = path
    .relative(row.system_root, path.dirname(memorySystemInboxPath(row)))
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  if (relative === ".." || relative.startsWith("../") || relative.startsWith("/")) {
    throw new Error("memory_space_indexed_root_outside_target");
  }
  return relative || ".";
}

async function writeSkill(row: MemorySystemRow, configured: string | null) {
  if (!configured) return null;
  const name = configured.trim();
  if (!/^memory-style-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error(`memory_space_write_skill_invalid:${row.slug}`);
  }
  const body = await readCanonicalBundledSkill(name);
  if (!body) throw new Error(`memory_space_write_skill_unresolved:${row.slug}:${name}`);
  return { name, body };
}

async function snapshot(row: MemorySystemRow): Promise<MemorySpaceSnapshot> {
  const settings = readSettingsForSleep(row.system_root);
  const nestedRoots = resolveNestedMemorySystemRoots(row);
  const pending = pendingInputs(row, memorySystemPendingWork(row, nestedRoots));
  const address = await workspaceAddress(row);
  return {
    ...descriptor(row),
    identity: {
      id: row.memory_id,
      bindingVersion: row.binding_version,
      rootFingerprint: rootFingerprint(row.system_root),
    },
    workspace: {
      ...address,
      canonicalRoot: canonicalRoot(row.system_root),
    },
    layout: row.is_legacy_engram ? "legacy" : "two-zone",
    indexedRoot: indexedRoot(row),
    nestedRoots,
    zones: resolveZones(settings).map((zone) => ({
      path: zone.path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, ""),
      policy: zone.mount ? "untouched" : zone.policy,
      mount: zone.mount ?? null,
    })),
    contracts: {
      read: readMemorySystemSleepContract(row.system_root, "READ.md"),
      write: readMemorySystemSleepContract(row.system_root, "WRITE.md"),
      notes: readOptionalMemorySystemSleepNotes(row.system_root),
      writeSkill: await writeSkill(row, settings.memory_write_skill),
    },
    fold: {
      sourceId: resolveMemorySystemFoldSourceId(row),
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

function commitCallback(
  beforeCommit: (() => void | PromiseLike<void>) | undefined,
): () => Promise<void> {
  return async () => void await beforeCommit?.();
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
    if (mutationLocks.get(key) === next) mutationLocks.delete(key);
  }
}

async function withMutationLocks<T>(
  keys: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(keys)].sort((left, right) => left.localeCompare(right));
  const acquire = async (index: number): Promise<T> => {
    const key = ordered[index];
    if (!key) return await operation();
    return await withMutationLock(key, () => acquire(index + 1));
  };
  return await acquire(0);
}

export function createMemorySpaceProvider(): MemorySpaceProvider {
  return {
    listSpaces: () => listMemorySystems().map(descriptor),
    async getSnapshot(selector) {
      const row = rowForSelector(selector);
      return row ? await snapshot(row) : null;
    },
    inspectPending(selector) {
      const row = requireRow(selector);
      const nestedRoots = resolveNestedMemorySystemRoots(row);
      return pendingInputs(row, memorySystemPendingWork(row, nestedRoots));
    },
    async searchContext(selector, request) {
      const row = requireRow(selector);
      const sourceId = resolveMemorySystemFoldSourceId(row);
      if (!sourceId) throw new Error(`memory_space_fold_source_unavailable:${row.slug}`);
      const limit = typeof request.limit === "number" && Number.isFinite(request.limit)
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
        })),
      };
    },
    files: {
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
        const result = await searchWorkspace(
          refFor(row),
          query,
          relativePath,
          limit,
          {
            enforcePhysicalContainment: true,
            allowEntry: (entry) => !pathIsNested(entry, nestedRoots),
          },
        );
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
          content: text
            ? Buffer.from(result.contentBase64, "base64").toString("utf8")
            : result.contentBase64,
        };
      },
      async write({ selector, path: relativePath, content, overwrite = true, beforeCommit }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        return await withMutationLocks(
          [mutationLockKey(row, relativePath)],
          () => writeWorkspaceFileFromBase64(
            refFor(row),
            relativePath,
            Buffer.from(content, "utf8").toString("base64"),
            overwrite,
            commitCallback(beforeCommit),
          ),
        );
      },
      async edit({
        selector,
        path: relativePath,
        oldString,
        newString,
        replaceAll = false,
        beforeCommit,
      }) {
        if (!oldString) throw new Error("memory_space_edit_old_string_empty");
        if (oldString === newString) throw new Error("memory_space_edit_noop");
        const row = requireRow(selector);
        const nestedRoots = resolveNestedMemorySystemRoots(row);
        assertTargetPathAvailable(relativePath, nestedRoots);
        const ref = refFor(row);
        return await withMutationLocks([mutationLockKey(row, relativePath)], async () => {
          const currentFile = await readWorkspaceFileForDownload(ref, relativePath, {
            enforcePhysicalContainment: true,
          });
          const current = Buffer.from(currentFile.contentBase64, "base64").toString("utf8");
          let occurrences = 0;
          for (let offset = 0; ; ) {
            const found = current.indexOf(oldString, offset);
            if (found === -1) break;
            occurrences += 1;
            offset = found + oldString.length;
          }
          if (occurrences === 0) throw new Error("memory_space_edit_old_string_not_found");
          if (occurrences > 1 && !replaceAll) {
            throw new Error(`memory_space_edit_old_string_not_unique:${occurrences}`);
          }
          const updated = replaceAll
            ? current.split(oldString).join(newString)
            : current.replace(oldString, newString);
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
          () => moveWorkspaceFile(
            refFor(row),
            relativePath,
            destinationPath,
            commitCallback(beforeCommit),
          ),
        );
      },
      async delete({ selector, path: relativePath, beforeCommit }) {
        const row = requireRow(selector);
        assertTargetPathAvailable(relativePath, resolveNestedMemorySystemRoots(row));
        return await withMutationLocks(
          [mutationLockKey(row, relativePath)],
          () => deleteWorkspaceFile(
            refFor(row),
            relativePath,
            commitCallback(beforeCommit),
          ),
        );
      },
    },
  };
}

export function createMemorySpaceProviderService(api: OpenClawPluginApi) {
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
