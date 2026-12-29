// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Memory Spaces, contact lists and scheduled tasks.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { AGENT_CARD_CHANNEL } from "../flowdown/runtime/agent-card-names.js";
import { adoptRestoredContactHandle, getContactList } from "../flowdown/runtime/contacts.js";
import { MAIN_CONTACT_LIST_ID } from "../flowdown/runtime/types.js";
import {
  applySettingsToRow,
  getMemorySystem,
  readSettings,
  registerMemorySystem,
} from "../knowledge/memory-systems.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { upsertRow } from "./apply-entities.js";
import { assertUnder, mappedId, mergeDirWithUndo, outsideFolders, readJsonFromStaging } from "./apply-fs.js";
import type { ApplyContext, EntityApplier } from "./apply-types.js";
import { withMappedAgentLinks } from "./contact-list-agent-links.js";
import { agentCardsKeptByImport, type KeptAgentCards, yieldPrimaryToBackup } from "./contact-list-kept-agent-cards.js";
import { restoreContactListPictures } from "./contact-list-pictures.js";
import { isSafeRelativePath } from "./full-contracts.js";
import {
  hasExternalChannelCronCreator,
  isOutsideArchiveOrigin,
  resolveImportedAutomationOrigin,
} from "./import-origin.js";
import { quoteIdentifier } from "./instance-databases.js";
import { flowArchiveSegment } from "./pack.js";
import { heldItemName } from "./restore-hold.js";
import { assertNoSymlinkBelow } from "./restore-roots.js";
import { quotedRowColumns } from "./row-columns.js";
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
    const targetRoot = ctx.folder ?? memorySpaceTargetRoot(workspace.localPath, bundle.rootRelativeToWorkspace);
    // Overwritten where it is here, it stays in the Workspace it is in.
    const workspacePath = (ctx.folder && getMemorySystem(targetId)?.workspace_path) || workspace.localPath;
    const stagedFiles = join(ctx.stagingDir, "memorySystems", segment, "files");
    mergeDirWithUndo(ctx, targetRoot, stagedFiles, outsideFolders(ctx.leaves));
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
    // Inside the import's orchestration transaction: the registry, in 1p.db,
    // is brought level once the import has committed, so one that rolls back
    // leaves no registry row behind (`bringImportedMemoryLinksLevel`).
    registerMemorySystem(
      {
        slug: bundle.slug,
        workspace_path: workspacePath,
        system_root: targetRoot,
        fold_project: null,
        fold_project_id: null,
        fold_endpoint_url: null,
        fold_token_var: null,
        is_legacy_engram: bundle.isLegacyEngram,
      },
      { levelRegistry: false },
    );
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
  /** The contacts whose own picture travels beside the bundle; absent from a bundle an older build wrote. */
  pictures?: unknown;
};

/**
 * A contact list's rows without the cards of protected agents (Engram), and
 * the target's own card for each, kept as it is. Restoring the Main list
 * replaced every contact in it, so a crafted backup could rename Engram,
 * change its emoji or give it a picture through its card (review,
 * 2026-10-27). The card is the target's: the bundle's copy, anything merged
 * into it, its channels and its picture are left out, and no other row may
 * take the kept card's id or its channels' ids.
 */
function withoutProtectedAgentCards(
  db: ReturnType<typeof getDb>,
  listId: string,
  bundle: ContactListBundle,
): {
  contacts: ContactListBundle["contacts"];
  channels: ContactListBundle["channels"];
  keptCardId?: string;
  keptChannelIds: ReadonlySet<string>;
} {
  if (listId !== MAIN_CONTACT_LIST_ID) {
    return { contacts: bundle.contacts, channels: bundle.channels, keptChannelIds: new Set() };
  }
  const protectedIds = new Set<string>();
  for (const channel of bundle.channels) {
    if (
      channel.channel === AGENT_CARD_CHANNEL &&
      normalizeAgentId(textFromUnknown(channel.address ?? "")) === ENGRAM_AGENT_ID
    ) {
      protectedIds.add(textFromUnknown(channel.contactId ?? ""));
    }
  }
  const contacts = bundle.contacts.filter(
    (contact) =>
      !protectedIds.has(textFromUnknown(contact.id ?? "")) &&
      !(typeof contact.mergedInto === "string" && protectedIds.has(contact.mergedInto)),
  );
  const kept = new Set(contacts.map((contact) => textFromUnknown(contact.id ?? "")));
  const channels = bundle.channels.filter((channel) => kept.has(textFromUnknown(channel.contactId ?? "")));
  const keptCard = db
    .prepare("SELECT contactId FROM contact_channels WHERE listId = ? AND channel = ? AND address = ? LIMIT 1")
    .get(...sqlParams(MAIN_CONTACT_LIST_ID, AGENT_CARD_CHANNEL, ENGRAM_AGENT_ID)) as { contactId?: string } | undefined;
  const keptChannelIds = new Set(
    keptCard?.contactId
      ? (
          db
            .prepare("SELECT id FROM contact_channels WHERE contactId = ?")
            .all(...sqlParams(keptCard.contactId)) as Array<{
            id: string;
          }>
        ).map((row) => row.id)
      : [],
  );
  return { contacts, channels, ...(keptCard?.contactId ? { keptCardId: keptCard.contactId } : {}), keptChannelIds };
}

type TableColumnInfo = {
  readonly name: string;
  readonly dflt_value: string | null;
};

function readContactsTableColumns(db: ReturnType<typeof getDb>): readonly TableColumnInfo[] {
  const rows = db.prepare("PRAGMA table_info(contacts)").all() as Array<{
    name?: unknown;
    dflt_value?: unknown;
  }>;
  return rows.map((row) => ({
    name: textFromUnknown(row.name),
    dflt_value: row.dflt_value === null || row.dflt_value === undefined ? null : textFromUnknown(row.dflt_value),
  }));
}

/**
 * Upsert a contact row in place without firing `ON DELETE CASCADE` on child tables
 * (`contact_modes`, `contact_active_modes`), while still matching `INSERT OR REPLACE`
 * semantics for older backups: every column declared on `contacts` that is absent
 * from the bundle row is explicitly reset to its declared default (or `NULL`).
 */
function upsertContactRowPreservingChildren(
  db: ReturnType<typeof getDb>,
  row: Record<string, unknown>,
  tableColumns: readonly TableColumnInfo[],
): void {
  const keys = Object.keys(row);
  if (keys.length === 0) {
    return;
  }
  const keySet = new Set(keys);
  const quoted = quotedRowColumns("contacts", row, new Set(tableColumns.map((col) => col.name)));
  const placeholders = keys.map(() => "?").join(", ");
  const updates = tableColumns
    .filter((col) => col.name !== "id")
    .map((col) => {
      const q = quoteIdentifier(col.name);
      return keySet.has(col.name) ? `${q} = excluded.${q}` : `${q} = ${col.dflt_value ?? "NULL"}`;
    });
  const values = keys.map((k) => row[k]);
  db.prepare(
    `INSERT INTO contacts (${quoted.join(", ")})
     VALUES (${placeholders})
     ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}`,
  ).run(...sqlParams(...values));
}

/**
 * The name the list is written with. Names are unique, and writing one another
 * list here has would remove that list. The plan matches lists of one name
 * (`import-items-here.ts`); a name still taken is one of a built-in list, or of
 * a list renamed since the backup, so this one gets a suffix, as the
 * Connections list does. A list this import writes too gives its old name up.
 */
function freeContactListName(
  db: ReturnType<typeof getDb>,
  name: string,
  targetId: string,
  ctx: Pick<ApplyContext, "applying" | "entityIdMap">,
): string {
  const other = db
    .prepare("SELECT id FROM contact_lists WHERE name = ? AND id <> ?")
    .get(...sqlParams(name, targetId)) as { id: string } | undefined;
  if (!other) {
    return name;
  }
  const suffixed = `${name} (${randomUUID().slice(0, 6)})`;
  const writtenToo = [...(ctx.applying ?? [])].some(
    (key) => key.startsWith("contactList:") && mappedId(ctx, "contactList", key.slice(12)) === other.id,
  );
  if (!writtenToo) {
    return suffixed;
  }
  db.prepare("UPDATE contact_lists SET name = ? WHERE id = ?").run(...sqlParams(suffixed, other.id));
  return name;
}

export const contactListApplier: EntityApplier = {
  type: "contactList",
  exists(id) {
    return getContactList(id) !== null;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }
    const bundleDir = `contactLists/${flowArchiveSegment(entity.id)}`;
    const archived = readJsonFromStaging<ContactListBundle>(ctx.stagingDir, `${bundleDir}/bundle.json`);
    if (textFromUnknown(archived.list.id ?? "") !== entity.id) {
      throw new Error(`contact list id mismatch: ${entity.id}`);
    }
    // Before the protected cards are left out, so a card mapped onto a
    // protected agent is one of them.
    const bundle: ContactListBundle =
      targetId === MAIN_CONTACT_LIST_ID
        ? { ...archived, channels: withMappedAgentLinks(archived.channels, ctx) }
        : archived;
    const db = getDb();
    const guarded = withoutProtectedAgentCards(db, targetId, bundle);
    const { contacts, keptCardId } = guarded;
    // An import into an instance in use keeps the cards of agents the backup has none for.
    const agentCards: KeptAgentCards =
      targetId === MAIN_CONTACT_LIST_ID && !ctx.hold
        ? agentCardsKeptByImport(db, guarded)
        : { cardIds: new Set(), channelIds: new Set(), channels: guarded.channels };
    const channels = agentCards.channels;
    const keptCardIds = new Set([...(keptCardId ? [keptCardId] : []), ...agentCards.cardIds]);
    const keptChannelIds = new Set([...guarded.keptChannelIds, ...agentCards.channelIds]);
    const contactIdMap = new Map<string, string>();
    const channelIdMap = new Map<string, string>();
    const targetAccountByChannelId = new Map<string, unknown>();
    for (const contact of contacts) {
      const sourceId = textFromUnknown(contact.id ?? "");
      const existing = db.prepare("SELECT listId FROM contacts WHERE id = ?").get(...sqlParams(sourceId)) as
        | { listId: string }
        | undefined;
      // A row that would land on a card kept here gets an id of its own.
      contactIdMap.set(
        sourceId,
        (existing && existing.listId !== targetId) || keptCardIds.has(sourceId) ? randomUUID() : sourceId,
      );
    }
    for (const channel of channels) {
      const sourceId = textFromUnknown(channel.id ?? "");
      const existing = db
        .prepare("SELECT listId, account FROM contact_channels WHERE id = ?")
        .get(...sqlParams(sourceId)) as { listId: string; account?: unknown } | undefined;
      channelIdMap.set(
        sourceId,
        (existing && existing.listId !== targetId) || keptChannelIds.has(sourceId) ? randomUUID() : sourceId,
      );
      if (existing?.listId === targetId) {
        targetAccountByChannelId.set(sourceId, existing.account ?? null);
      }
    }
    // Every contact's picture columns, its own picture filed under its key
    // here first; nothing the row names is kept unchecked.
    const avatars = await restoreContactListPictures({
      ctx,
      listId: targetId,
      bundleDir,
      contacts,
      carried: bundle.pictures,
      targetIdOf: (sourceId) => contactIdMap.get(sourceId) ?? sourceId,
    });
    const priorPrimaryOperator =
      targetId === "list_main"
        ? (db
            .prepare(
              "SELECT id FROM contacts WHERE listId = 'list_main' AND kind = 'operator' AND isPrimary = 1 LIMIT 1",
            )
            .get() as { id: string } | undefined)
        : undefined;
    db.prepare(
      `DELETE FROM contact_channels WHERE listId = ? AND contactId NOT IN (${[...keptCardIds].map(() => "?").join(", ")})`,
    ).run(...sqlParams(targetId, ...keptCardIds));
    // Keep contact rows whose id stays in this list (including the operator card) so
    // updating them in place via ON CONFLICT(id) DO UPDATE never fires ON DELETE CASCADE
    // on instance-owned child tables such as contact_modes / contact_active_modes (P3-1).
    const incomingContactIds = [...new Set(contactIdMap.values())];
    const survivingContactIds = [...new Set([...incomingContactIds, ...keptCardIds])];
    if (survivingContactIds.length === 0) {
      db.prepare("DELETE FROM contacts WHERE listId = ?").run(...sqlParams(targetId));
    } else {
      const keepPlaceholders = survivingContactIds.map(() => "?").join(", ");
      db.prepare(`DELETE FROM contacts WHERE listId = ? AND id NOT IN (${keepPlaceholders})`).run(
        ...sqlParams(targetId, ...survivingContactIds),
      );
    }
    const updatableIds = incomingContactIds.filter((id) => !keptCardIds.has(id));
    if (updatableIds.length > 0) {
      const updatePlaceholders = updatableIds.map(() => "?").join(", ");
      // Clear unique columns on surviving rows via UPDATE (no cascade) so in-place upserts
      // cannot collide on (listId, kind) WHERE isPrimary = 1 or on contact handles.
      db.prepare(
        `UPDATE contacts SET isPrimary = 0, handle = NULL WHERE listId = ? AND id IN (${updatePlaceholders})`,
      ).run(...sqlParams(targetId, ...updatableIds));
    }
    yieldPrimaryToBackup(db, agentCards.cardIds, contacts);
    upsertRow("contact_lists", {
      ...bundle.list,
      id: targetId,
      name: freeContactListName(db, textFromUnknown(bundle.list.name ?? ""), targetId, ctx),
    });
    const contactColumns = readContactsTableColumns(db);
    for (const contact of contacts) {
      const sourceId = textFromUnknown(contact.id ?? "");
      upsertContactRowPreservingChildren(
        db,
        {
          ...contact,
          id: contactIdMap.get(sourceId) ?? sourceId,
          listId: targetId,
          handle: adoptRestoredContactHandle(contact.handle),
          // A merged contact lives in its target's list, so its pointer names a
          // contact of this same bundle and follows that contact's new id. One
          // that names a card kept here instead is merged into nothing.
          ...(typeof contact.mergedInto === "string"
            ? {
                mergedInto:
                  contactIdMap.get(contact.mergedInto) ??
                  (agentCards.cardIds.has(contact.mergedInto) ? null : contact.mergedInto),
              }
            : {}),
          ...avatars.get(sourceId),
        },
        contactColumns,
      );
    }
    if (priorPrimaryOperator) {
      const restoredPrimaryOperator = db
        .prepare("SELECT id FROM contacts WHERE listId = 'list_main' AND kind = 'operator' AND isPrimary = 1 LIMIT 1")
        .get() as { id: string } | undefined;
      if (restoredPrimaryOperator && restoredPrimaryOperator.id !== priorPrimaryOperator.id) {
        const existingForRestored = db
          .prepare("SELECT 1 FROM operator_channel_routing WHERE contactId = ? LIMIT 1")
          .get(...sqlParams(restoredPrimaryOperator.id));
        if (!existingForRestored) {
          db.prepare("UPDATE operator_channel_routing SET contactId = ? WHERE contactId = ?").run(
            ...sqlParams(restoredPrimaryOperator.id, priorPrimaryOperator.id),
          );
        }
      }
    }
    for (const channel of channels) {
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
    for (const channel of channels) {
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
    // Every imported scheduled task arrives disabled: a full restore holds
    // tasks enabled at the source for Go live, while a merge leaves them
    // switched off until the operator turns them on.
    if (job.enabled !== false) {
      if (ctx.hold) {
        const name = heldItemName(job.name, targetId);
        ctx.hold.add({ kind: "scheduledTask", id: targetId, ...(name ? { name } : {}) });
      }
      job.enabled = false;
    }
    // Never trust archive maker/session side fields that could self-stamp
    // through `effectiveCronJobOrigin` (`cron/creator-owner.ts`).
    delete job.writtenBy;
    delete job.makerSessionKey;
    delete job.parentJobs;
    delete job.parentJobMakers;
    delete job.sessionKey;
    const externalChannelCreator = hasExternalChannelCronCreator(job.createdBy);
    if (!externalChannelCreator) {
      delete job.createdBy;
    }
    if (job.payload && typeof job.payload === "object" && !Array.isArray(job.payload)) {
      const payload = job.payload as Record<string, unknown>;
      if (externalChannelCreator) {
        // Plugin/external-channel tasks get no operator stamp so their run
        // resolves owner-list vs contact once channel plugins are loaded.
        // Never widen a recorded outside origin; strip any archive operator claim.
        if (!isOutsideArchiveOrigin(payload.origin)) {
          delete payload.origin;
        }
      } else {
        // Always write an explicit outside origin ("cron") when the approving
        // turn is not positively the operator's, so `effectiveCronJobOrigin`
        // cannot fall back to `sourceOrigin(sessionTarget)` on any payload kind.
        payload.origin = resolveImportedAutomationOrigin(payload.origin, ctx.approvingTurn) ?? "cron";
      }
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
