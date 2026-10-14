// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Memory Spaces, contact lists and scheduled tasks.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { adoptRestoredContactHandle, getContactList } from "../flowdown/runtime/contacts.js";
import {
  applySettingsToRow,
  getMemorySystem,
  readSettings,
  registerMemorySystem,
} from "../knowledge/memory-systems.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { upsertRow } from "./apply-entities.js";
import { assertUnder, mappedId, mergeDirWithUndo, readJsonFromStaging } from "./apply-fs.js";
import type { EntityApplier } from "./apply-types.js";
import { isSafeRelativePath } from "./full-contracts.js";
import { flowArchiveSegment } from "./pack.js";
import { assertNoSymlinkBelow } from "./restore-roots.js";
import { getScheduledTaskAdapter, type PortableScheduledTask } from "./scheduled-task-adapter.js";

// ---------------------------------------------------------------------------
// Memory Space applier
// ---------------------------------------------------------------------------

export type MemorySystemBundle = {
  slug: string;
  workspaceId: string;
  rootRelativeToWorkspace: string;
  isLegacyEngram: boolean;
  /** Added in V5 so Global-link validation cannot mistake primary Memory for shared Memory. */
  spaceKind?: "agent" | "shared";
  ownerAgentId?: string | null;
  foldBinding?: { existed?: boolean; projectName?: string | null; disconnected?: true };
};

/**
 * Where a restored Memory Space's folder goes: its root relative to its
 * Workspace, which is "" for a Space whose folder IS its Workspace (the core
 * agents' own Memory). Only a relative path that stays inside the Workspace
 * is accepted: no absolute path, no `..`, and no link inside the Workspace on
 * the way, because the merge renames and writes through whatever the path
 * names. The Workspace folder itself may be a link (a mounted volume), as for
 * the Workspace's own files.
 */
export function memorySpaceTargetRoot(workspaceRoot: string, rootRelativeToWorkspace: unknown): string {
  if (typeof rootRelativeToWorkspace !== "string") {
    throw new Error("memory space root is missing");
  }
  if (rootRelativeToWorkspace === "") {
    return resolve(workspaceRoot);
  }
  if (!isSafeRelativePath(rootRelativeToWorkspace)) {
    throw new Error(`memory space root escapes its workspace: ${rootRelativeToWorkspace}`);
  }
  const targetRoot = assertUnder(workspaceRoot, rootRelativeToWorkspace);
  // The last segment too: the merge renames the folder aside and copies it
  // back, and copying a link's folder would read wherever it points.
  assertNoSymlinkBelow(workspaceRoot, join(targetRoot, "_"));
  return targetRoot;
}

export const memorySystemApplier: EntityApplier = {
  type: "memorySystem",
  exists(id) {
    return getMemorySystem(id) !== null;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (targetId !== entity.id) {
      throw new Error(`renamed memory space restore is not supported: ${entity.id} -> ${targetId}`);
    }
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }
    const segment = flowArchiveSegment(entity.id);
    const bundle = readJsonFromStaging<MemorySystemBundle>(ctx.stagingDir, `memorySystems/${segment}/metadata.json`);
    if (bundle.slug !== entity.id) {
      throw new Error(`memory space id mismatch: ${entity.id}`);
    }
    const targetWorkspaceId = mappedId(ctx, "workspace", bundle.workspaceId) ?? bundle.workspaceId;
    const workspace = getDb()
      .prepare("SELECT id, localPath FROM workspaces WHERE id = ?")
      .get(...sqlParams(targetWorkspaceId)) as { id: string; localPath: string } | undefined;
    if (!workspace) {
      throw new Error(`memory space target workspace not found: ${targetWorkspaceId}`);
    }
    const targetRoot = memorySpaceTargetRoot(workspace.localPath, bundle.rootRelativeToWorkspace);
    const stagedFiles = join(ctx.stagingDir, "memorySystems", segment, "files");
    mergeDirWithUndo(ctx, targetRoot, stagedFiles);
    const settings = readSettings(targetRoot);
    if (
      bundle.spaceKind !== undefined &&
      (bundle.spaceKind !== settings.space_kind || (bundle.ownerAgentId ?? null) !== settings.owner_agent_id)
    ) {
      throw new Error(`memory space identity mismatch: ${entity.id}`);
    }
    for (const relPath of ["access.json", "system/access.json"]) {
      const accessPath = assertUnder(targetRoot, relPath);
      if (!existsSync(accessPath)) {
        continue;
      }
      const access = JSON.parse(readFileSync(accessPath, "utf-8")) as Record<string, unknown>;
      if (Array.isArray(access.owners)) {
        access.owners = access.owners.map((id) => mappedId(ctx, "agent", id) ?? id);
      }
      if (access.agents && typeof access.agents === "object" && !Array.isArray(access.agents)) {
        access.agents = Object.fromEntries(
          Object.entries(access.agents as Record<string, unknown>).map(([id, value]) => [
            id === "*" ? id : (mappedId(ctx, "agent", id) ?? id),
            value,
          ]),
        );
      }
      writeFileSync(accessPath, `${JSON.stringify(access, null, 2)}\n`, "utf-8");
    }
    registerMemorySystem({
      slug: bundle.slug,
      workspace_path: workspace.localPath,
      system_root: targetRoot,
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
      is_legacy_engram: bundle.isLegacyEngram,
    });
    applySettingsToRow(bundle.slug);
    return true;
  },
};

// ---------------------------------------------------------------------------
// Contact-list applier
// ---------------------------------------------------------------------------

export type ContactListBundle = {
  list: Record<string, unknown>;
  contacts: Record<string, unknown>[];
  channels: Record<string, unknown>[];
};

export const contactListApplier: EntityApplier = {
  type: "contactList",
  exists(id) {
    return getContactList(id) !== null;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (targetId !== entity.id) {
      throw new Error(`renamed contact-list restore is not supported: ${entity.id} -> ${targetId}`);
    }
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }
    const bundle = readJsonFromStaging<ContactListBundle>(
      ctx.stagingDir,
      `contactLists/${flowArchiveSegment(entity.id)}/bundle.json`,
    );
    if (textFromUnknown(bundle.list.id ?? "") !== entity.id) {
      throw new Error(`contact list id mismatch: ${entity.id}`);
    }
    const db = getDb();
    const contactIdMap = new Map<string, string>();
    const channelIdMap = new Map<string, string>();
    const targetAccountByChannelId = new Map<string, unknown>();
    for (const contact of bundle.contacts) {
      const sourceId = textFromUnknown(contact.id ?? "");
      const existing = db.prepare("SELECT listId FROM contacts WHERE id = ?").get(...sqlParams(sourceId)) as
        | { listId: string }
        | undefined;
      contactIdMap.set(sourceId, existing && existing.listId !== targetId ? randomUUID() : sourceId);
    }
    for (const channel of bundle.channels) {
      const sourceId = textFromUnknown(channel.id ?? "");
      const existing = db
        .prepare("SELECT listId, account FROM contact_channels WHERE id = ?")
        .get(...sqlParams(sourceId)) as { listId: string; account?: unknown } | undefined;
      channelIdMap.set(sourceId, existing && existing.listId !== targetId ? randomUUID() : sourceId);
      if (existing?.listId === targetId) {
        targetAccountByChannelId.set(sourceId, existing.account ?? null);
      }
    }
    db.prepare("DELETE FROM contact_channels WHERE listId = ?").run(...sqlParams(targetId));
    db.prepare("DELETE FROM contacts WHERE listId = ?").run(...sqlParams(targetId));
    upsertRow("contact_lists", { ...bundle.list, id: targetId });
    for (const contact of bundle.contacts) {
      const sourceId = textFromUnknown(contact.id ?? "");
      upsertRow("contacts", {
        ...contact,
        id: contactIdMap.get(sourceId) ?? sourceId,
        listId: targetId,
        handle: adoptRestoredContactHandle(contact.handle),
        // A merged contact lives in its target's list, so its pointer names a
        // contact of this same bundle and follows that contact's new id.
        ...(typeof contact.mergedInto === "string"
          ? { mergedInto: contactIdMap.get(contact.mergedInto) ?? contact.mergedInto }
          : {}),
      });
    }
    for (const channel of bundle.channels) {
      const sourceId = textFromUnknown(channel.id ?? "");
      const sourceContactId = textFromUnknown(channel.contactId ?? "");
      upsertRow("contact_channels", {
        ...channel,
        id: channelIdMap.get(sourceId) ?? sourceId,
        contactId: contactIdMap.get(sourceContactId) ?? sourceContactId,
        listId: targetId,
        account: targetAccountByChannelId.get(sourceId) ?? null,
        notifyVia: null,
      });
    }
    for (const channel of bundle.channels) {
      if (typeof channel.notifyVia === "string" && channel.notifyVia) {
        db.prepare("UPDATE contact_channels SET notifyVia = ? WHERE id = ?").run(
          ...sqlParams(
            channelIdMap.get(channel.notifyVia) ?? channel.notifyVia,
            channelIdMap.get(textFromUnknown(channel.id ?? "")) ?? channel.id,
          ),
        );
      }
    }
    return true;
  },
};

export type ScheduledTaskBundle = {
  job: PortableScheduledTask;
  requiresDeliveryReconnect: boolean;
};

export const scheduledTaskApplier: EntityApplier = {
  type: "scheduledTask",
  exists(id) {
    return getScheduledTaskAdapter().getJob(id) !== undefined;
  },
  async apply(entity, ctx) {
    const adapter = getScheduledTaskAdapter();
    const targetId = ctx.targetId ?? entity.id;
    const previous = adapter.getJob(targetId);
    if (ctx.resolution === "skip" && previous) {
      return false;
    }
    const bundle = readJsonFromStaging<ScheduledTaskBundle>(
      ctx.stagingDir,
      `scheduledTasks/${flowArchiveSegment(entity.id)}/task.json`,
    );
    if (bundle.job.id !== entity.id) {
      throw new Error(`scheduled task id mismatch: ${entity.id}`);
    }
    if (ctx.fsUndo) {
      const snapshot = previous ? structuredClone(previous) : null;
      ctx.fsUndo.push(async () => {
        if (snapshot) {
          await adapter.restorePortable(snapshot, { overwrite: true });
        } else {
          await adapter.remove(targetId);
        }
      });
    }
    const job = structuredClone(bundle.job);
    job.id = targetId;
    // A full restore arrives paused: a task enabled at the source is written
    // disabled and held until Go live.
    if (ctx.hold && job.enabled !== false) {
      job.enabled = false;
      ctx.hold.add({ kind: "scheduledTask", id: targetId });
    }
    job.agentId = mappedId(ctx, "agent", job.agentId) ?? undefined;
    if (typeof job.sessionTarget === "string" && job.sessionTarget.startsWith("session:")) {
      const sourceSession = job.sessionTarget.slice("session:".length);
      job.sessionTarget = `session:${mappedId(ctx, "chat", sourceSession) ?? sourceSession}`;
    }
    await adapter.restorePortable(job, { overwrite: Boolean(previous) });
    return true;
  },
};
