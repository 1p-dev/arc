// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Memory Spaces, contact lists and scheduled tasks: the three packers whose
// content comes from a service rather than from the orchestration store
// alone.

import { realpathSync } from "node:fs";
import { posix } from "node:path";
import { relativeWithin } from "../canon/paths.js";
import { listContactLists } from "../flowdown/runtime/contacts.js";
import { getMemorySystem, listMemorySystems } from "../knowledge/memory-systems.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { packContactListPictures } from "./contact-list-pictures.js";
import { depId } from "./manifest.js";
import { leftOutAsSecret, walkFilesAsync } from "./pack-files.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { UncarriableEntityError, type EntityPacker } from "./pack-types.js";
import { countFromAll, listPageFromAll } from "./paging.js";
import { redactSecrets } from "./redact.js";
import { getScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import { sha256Buffer } from "./zip-stream.js";

// ---------------------------------------------------------------------------
// Memory Spaces: portable contracts, settings and durable content. Absolute
// source paths and live Fold credentials never enter the archive.
// ---------------------------------------------------------------------------

export type MemorySystemBundle = {
  slug: string;
  workspaceId: string;
  rootRelativeToWorkspace: string;
  isLegacyEngram: boolean;
  spaceKind: "agent" | "shared";
  ownerAgentId: string | null;
  foldBinding: { existed: boolean; projectName: string | null; disconnected: true };
};

export const MEMORY_EXCLUDED_SEGMENTS = new Set([
  ".trash",
  "trash",
  ".cache",
  "cache",
  ".fold",
  "indexes",
  "node_modules",
]);

export function includeMemoryFile(relPath: string): boolean {
  const parts = relPath.split("/");
  if (parts.some((part) => MEMORY_EXCLUDED_SEGMENTS.has(part.toLowerCase()))) {
    return false;
  }
  const filename = parts.at(-1)?.toLowerCase();
  return filename !== "scan-state.json" && filename !== "index.sqlite";
}

/** The registered Workspace a Memory Space's folder is, or null when no Workspace row names that folder. */
function registeredMemoryWorkspace(row: { workspace_path: string }): { id: string; localPath: string } | null {
  const workspace = getDb()
    .prepare("SELECT id, localPath FROM workspaces WHERE localPath = ? LIMIT 1")
    .get(...sqlParams(row.workspace_path)) as { id: string; localPath: string } | undefined;
  return workspace ?? null;
}

export function memoryWorkspace(row: { slug?: string; workspace_path: string; system_root: string }): {
  id: string;
  rootRelativeToWorkspace: string;
} {
  const workspace = registeredMemoryWorkspace(row);
  if (!workspace) {
    // Nothing to restore it into: left out of the backup and listed, never
    // failing the rest (an instance whose default agent is not in its config
    // provisions that agent's Space in a folder no Workspace row names).
    throw new UncarriableEntityError(
      "memorySystem",
      row.slug ?? row.workspace_path,
      `memory space workspace is not registered: ${row.workspace_path}`,
    );
  }
  // Two independently PERSISTED columns for one tree: `workspaces.localPath`
  // and `memory_systems.system_root`, written at different times and so
  // possibly under different spellings of the config home. Raw, the backup
  // threw "memory space root is outside its workspace" and failed. The packed
  // remainder must come from the same call as the containment answer.
  const matched = relativeWithin(workspace.localPath, row.system_root);
  // The canon's containment: null is outside the Workspace, "" is the
  // Workspace folder itself. A Space whose folder IS its Workspace (the core
  // agents' own Memory, `coordinator-mem` and `general-mem`) is inside it, and
  // travels with a root of "": reading "" as outside left those Spaces out of
  // every backup.
  if (matched === null) {
    throw new Error(`memory space root is outside its workspace: ${row.system_root}`);
  }
  const rel = matched.split("\\").join("/");
  // path-comparison-allow: `rel` is the remainder `relativeWithin` already
  // measured against the spelling that matched; these are shape checks on it.
  if (rel === "." || rel === ".." || rel.startsWith("../") || rel.includes("/../") || rel.startsWith("/")) {
    throw new Error(`memory space root is outside its workspace: ${row.system_root}`);
  }
  assertRootPhysicallyWithin(workspace.localPath, row.system_root);
  return { id: workspace.id, rootRelativeToWorkspace: rel };
}

/**
 * The Space's folder must be inside its Workspace on disk, not only by name:
 * the walk follows a linked root, so a root that is a link inside the
 * Workspace pointing elsewhere would carry files from anywhere into the
 * backup. A root that does not exist has nothing to read.
 */
function assertRootPhysicallyWithin(workspaceRoot: string, systemRoot: string): void {
  let realWorkspace: string;
  let realRoot: string;
  try {
    realWorkspace = realpathSync(workspaceRoot);
    realRoot = realpathSync(systemRoot);
  } catch {
    return;
  }
  if (relativeWithin(realWorkspace, realRoot, { realpath: false }) === null) {
    throw new Error(`memory space root leaves its workspace through a link: ${systemRoot}`);
  }
}

export const memorySystemPacker: EntityPacker = {
  type: "memorySystem",
  list(selection) {
    const rows = listMemorySystems();
    const wanted = selection === "all" ? null : new Set(selection);
    return rows
      .filter((row) => !wanted || wanted.has(row.slug))
      .map((row) => ({ id: row.slug, name: row.title ?? row.slug }));
  },
  listPage: (request, context) => listPageFromAll(memorySystemPacker, request, context),
  count: (context) => countFromAll(memorySystemPacker, context),
  async deps(id) {
    const row = getMemorySystem(id);
    // A Space whose folder is no registered Workspace depends on none; its pack leaves it out.
    const workspace = row ? registeredMemoryWorkspace(row) : null;
    return workspace ? [depId("workspace", workspace.id)] : [];
  },
  async pack(id, ctx) {
    const row = getMemorySystem(id);
    if (!row) {
      throw new Error(`memory space not found: ${id}`);
    }
    const workspace = memoryWorkspace(row);
    const segment = flowArchiveSegment(id);
    const bundle: MemorySystemBundle = {
      slug: row.slug,
      workspaceId: workspace.id,
      rootRelativeToWorkspace: workspace.rootRelativeToWorkspace,
      isLegacyEngram: row.is_legacy_engram,
      spaceKind: row.space_kind,
      ownerAgentId: row.owner_agent_id,
      foldBinding: {
        existed: Boolean(row.fold_project || row.fold_project_id || row.fold_endpoint_url),
        projectName: row.fold_project,
        disconnected: true,
      },
    };
    const buf = Buffer.from(JSON.stringify(bundle, null, 2), "utf-8");
    const path = `memorySystems/${segment}/metadata.json`;
    await ctx.writer.append(path, buf);
    for await (const file of walkFilesAsync(row.system_root)) {
      if (!includeMemoryFile(file.relPath)) {
        continue;
      }
      // The same name rule as a Workspace's files, on the same path, from the
      // Workspace's root: a Space inside a Workspace must not carry what the
      // Workspace left out, even when the Space's own folder carries the name
      // (`credentials/`, `.docker/`, `devices/`).
      const archivePath = `memorySystems/${segment}/files/${file.relPath}`;
      if (leftOutAsSecret(ctx, posix.join(workspace.rootRelativeToWorkspace, file.relPath), archivePath)) {
        continue;
      }
      await ctx.writer.appendFile(file.absPath, archivePath);
    }
    return {
      type: "memorySystem",
      id,
      name: row.title ?? row.slug,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id, { projectIds: ctx.projectIds }),
      partNumber: ctx.writer.openPartNumber,
      logicalKey: row.slug,
    };
  },
};

// ---------------------------------------------------------------------------
// Contact lists: one bundle owns its list row, contacts and channel rows, and
// its contacts' own pictures travel beside it.
// ---------------------------------------------------------------------------

export const contactListPacker: EntityPacker = {
  type: "contactList",
  list(selection) {
    const rows = listContactLists();
    const wanted = selection === "all" ? null : new Set(selection);
    return rows.filter((row) => !wanted || wanted.has(row.id)).map((row) => ({ id: row.id, name: row.name }));
  },
  listPage: (request, context) => listPageFromAll(contactListPacker, request, context),
  count: (context) => countFromAll(contactListPacker, context),
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const db = getDb();
    const list = db.prepare("SELECT * FROM contact_lists WHERE id = ?").get(...sqlParams(id)) as
      | Record<string, unknown>
      | undefined;
    if (!list) {
      throw new Error(`contact list not found: ${id}`);
    }
    const contacts = db.prepare("SELECT * FROM contacts WHERE listId = ? ORDER BY id").all(...sqlParams(id)) as Record<
      string,
      unknown
    >[];
    const channels = db
      .prepare("SELECT * FROM contact_channels WHERE listId = ? ORDER BY id")
      .all(...sqlParams(id)) as Record<string, unknown>[];
    const portableChannels = channels.map((channel) => ({ ...channel, account: null }));
    const bundleDir = `contactLists/${flowArchiveSegment(id)}`;
    // Each contact's own picture travels beside the bundle (contact-list-pictures.ts).
    const pictures = await packContactListPictures(contacts, bundleDir, ctx.writer);
    const payload = ctx.includeSecrets
      ? { list, contacts, channels: portableChannels, pictures }
      : redactSecrets({ list, contacts, channels: portableChannels, pictures });
    const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf-8");
    const path = `${bundleDir}/bundle.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "contactList",
      id,
      name: textFromUnknown(list.name ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
      logicalKey: id,
    };
  },
};

// ---------------------------------------------------------------------------
// Scheduled tasks: definitions through the live gateway cron service. Runtime
// timing state and target-owned delivery account credentials never travel.
// ---------------------------------------------------------------------------

export function portableScheduledTask(source: Record<string, unknown>): {
  job: Record<string, unknown>;
  requiresDeliveryReconnect: boolean;
} {
  const job = structuredClone(source);
  const state = job.state && typeof job.state === "object" ? (job.state as Record<string, unknown>) : {};
  job.state = typeof state.attemptCount === "number" ? { attemptCount: state.attemptCount } : {};
  let requiresDeliveryReconnect = false;
  const stripAccount = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      return;
    }
    const row = value as Record<string, unknown>;
    if (typeof row.accountId === "string" && row.accountId) {
      requiresDeliveryReconnect = true;
    }
    delete row.accountId;
  };
  stripAccount(job.delivery);
  if (job.delivery && typeof job.delivery === "object") {
    stripAccount((job.delivery as Record<string, unknown>).failureDestination);
  }
  stripAccount(job.failureAlert);
  if (requiresDeliveryReconnect) {
    job.enabled = false;
  }
  return { job, requiresDeliveryReconnect };
}

export const scheduledTaskPacker: EntityPacker = {
  type: "scheduledTask",
  async list(selection) {
    const rows = await getScheduledTaskAdapter().list({ includeDisabled: true });
    const wanted = selection === "all" ? null : new Set(selection);
    return rows.filter((row) => !wanted || wanted.has(row.id)).map((row) => ({ id: row.id, name: row.name ?? row.id }));
  },
  listPage: (request, context) => listPageFromAll(scheduledTaskPacker, request, context),
  count: (context) => countFromAll(scheduledTaskPacker, context),
  deps(id) {
    const row = getScheduledTaskAdapter().getJob(id);
    return row && typeof row.agentId === "string" && row.agentId ? [depId("agent", row.agentId)] : [];
  },
  async pack(id, ctx) {
    const row = getScheduledTaskAdapter().getJob(id);
    if (!row) {
      throw new Error(`scheduled task not found: ${id}`);
    }
    const payload = portableScheduledTask(row);
    const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf-8");
    const path = `scheduledTasks/${flowArchiveSegment(id)}/task.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "scheduledTask",
      id,
      name: row.name ?? id,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
      logicalKey: id,
    };
  },
};
