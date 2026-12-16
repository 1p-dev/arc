/**
 * The `memory_spaces` table of 1p.db: every read and write of it. The schema,
 * and the migration that moved connected memories in, are
 * `player-one-db/memory-spaces-schema.ts`. A row is read back through `spaceOf`,
 * which leaves out a row it cannot read rather than guessing at it. What counts
 * as a memory space, and the list every consumer reads, is `registry.ts`'s.
 * It stays one file past its size because it is the one owner of one table.
 */

import { randomUUID } from "node:crypto";
import { readRepositoryFacts, type RepositoryFacts } from "../memory-providers/repository-facts.js";
import { readSpaceHeld, type SpaceHeld } from "../memory-providers/space-facts.js";
import { isMemoryProviderId, type MemoryProviderId } from "../memory-providers/types.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { ACCOUNT_MEMORY_SPACE_KINDS_SQL, MEMORY_SPACE_KINDS, type MemorySpaceKind } from "./kinds.js";

export {
  ACCOUNT_MEMORY_SPACE_KINDS,
  ACCOUNT_MEMORY_SPACE_KINDS_SQL,
  isAccountMemorySpaceKind,
  MEMORY_SPACE_KINDS,
  type AccountMemorySpaceKind,
  type MemorySpaceKind,
} from "./kinds.js";

export type StoredMemorySpace = {
  /** The registry id every link names it by. The instance's own: its `memory_id`. */
  id: string;
  kind: MemorySpaceKind;
  provider: MemoryProviderId;
  /** The id its provider gives it, which never changes. */
  spaceId: string;
  /** What a connected space is called here; the instance's own take theirs from their files. */
  title: string | null;
  /** Where that title came from: its provider, or a local title set here (`space-title.ts`). */
  titleFrom: TitleSource | null;
  /** The provider's own title as last said, which clearing a local title goes back to. */
  providerTitle: string | null;
  /** The memory account a connected space came from. */
  account: string | null;
  /** What that account held on it when it was connected. */
  held?: SpaceHeld;
  /** The operator's yes for this space itself: one they migrated on a card. */
  yes?: "migrated";
  /** The Fold source that is its provider's own index record, for a connected space. */
  indexSource: string | null;
  /**
   * The index the instance itself created for it, by id: for one of the
   * instance's own, its Fold project; for a connected space, the Fold source
   * its connect made as the index record. Only that one is ever deleted from here.
   */
  indexMade: string | null;
  /** What it holds and what it is called, as last read (`describe.ts`); absent when never described. */
  described?: StoredDescription;
  /** The git repository a repository space indexes. */
  repository?: RepositoryFacts;
  createdAt: number;
  updatedAt: number;
};

/** Where a space's description came from: its provider, the opening of its own guide, or a line built here. */
export const DESCRIPTION_SOURCES = ["provider", "guide", "built"] as const;
export type DescriptionSource = (typeof DESCRIPTION_SOURCES)[number];

/** Where a title came from: its provider, or an override set on this instance. */
export type TitleSource = "provider" | "local";

export type StoredDescription = {
  description: string;
  from: DescriptionSource;
  /** When it was read, in ms. */
  at: number;
};

type Row = {
  id: string;
  kind: string;
  provider: string;
  space_id: string;
  title: string | null;
  account: string | null;
  held_json: string | null;
  yes: string | null;
  index_source: string | null;
  index_made: string | null;
  title_from?: string | null;
  provider_title?: string | null;
  description?: string | null;
  description_from?: string | null;
  described_at?: number | null;
  repository_json: string | null;
  created_at: number;
  updated_at: number;
};

function heldOfJson(raw: string | null): SpaceHeld | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return readSpaceHeld(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function describedOf(row: Row): StoredDescription | undefined {
  const from = row.description_from;
  if (!row.description || !from || !(DESCRIPTION_SOURCES as readonly string[]).includes(from)) {
    return undefined;
  }
  return {
    description: row.description,
    from: from as DescriptionSource,
    at: typeof row.described_at === "number" ? row.described_at : 0,
  };
}

function repositoryOfJson(raw: string | null): RepositoryFacts | null {
  if (!raw) {
    return null;
  }
  try {
    return readRepositoryFacts(JSON.parse(raw));
  } catch {
    return null;
  }
}

function spaceOf(row: Row): StoredMemorySpace | null {
  if (!isMemoryProviderId(row.provider) || !(MEMORY_SPACE_KINDS as readonly string[]).includes(row.kind)) {
    return null;
  }
  const repository = repositoryOfJson(row.repository_json);
  // A repository space is one by its facts: a row that lost them is not read as one.
  if (row.kind === "repository" && !repository) {
    return null;
  }
  const held = heldOfJson(row.held_json);
  const described = describedOf(row);
  return {
    id: row.id,
    kind: row.kind as MemorySpaceKind,
    provider: row.provider,
    spaceId: row.space_id,
    title: row.title,
    titleFrom: row.title_from === "provider" || row.title_from === "local" ? row.title_from : null,
    providerTitle: row.provider_title ?? null,
    account: row.account,
    ...(held ? { held } : {}),
    ...(row.yes === "migrated" ? { yes: "migrated" as const } : {}),
    indexSource: row.index_source,
    indexMade: row.index_made,
    ...(described ? { described } : {}),
    ...(row.kind === "repository" && repository ? { repository } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT = "SELECT * FROM memory_spaces";

export function listStoredMemorySpaces(): StoredMemorySpace[] {
  const rows = getPlayerOneDb().prepare(`${SELECT} ORDER BY created_at, id`).all() as Row[];
  return rows.flatMap((row) => spaceOf(row) ?? []);
}

/** The registry ids of every row connected from an account, live or waiting to be connected again: what a full backup carries. */
export function listStoredConnectedMemorySpaceIds(): string[] {
  return (
    getPlayerOneDb()
      .prepare(`SELECT id FROM memory_spaces WHERE ${ACCOUNT_MEMORY_SPACE_KINDS_SQL} ORDER BY created_at, id`)
      .all() as Array<{
      id: string;
    }>
  ).map((row) => row.id);
}

export function readStoredMemorySpace(id: string): StoredMemorySpace | null {
  const row = getPlayerOneDb().prepare(`${SELECT} WHERE id = ?`).get(id) as Row | undefined;
  return row ? spaceOf(row) : null;
}

/** By the id the provider gives the space, which is compared lower-cased: a provider's ids are, and a typed one may not be. */
export function findStoredMemorySpace(provider: MemoryProviderId, spaceId: string): StoredMemorySpace | null {
  const row = getPlayerOneDb()
    .prepare(`${SELECT} WHERE provider = ? AND space_id = ?`)
    .get(provider, spaceId.trim().toLowerCase()) as Row | undefined;
  return row ? spaceOf(row) : null;
}

export function findStoredMemorySpaceByIndexSource(sourceId: string): StoredMemorySpace | null {
  const row = getPlayerOneDb().prepare(`${SELECT} WHERE index_source = ?`).get(sourceId) as Row | undefined;
  return row ? spaceOf(row) : null;
}

/** Every space whose index the instance made with this id: one, normally; the column is not unique, so the caller decides what more than one means. */
export function findStoredMemorySpacesByIndexMade(indexId: string): StoredMemorySpace[] {
  const rows = getPlayerOneDb().prepare(`${SELECT} WHERE index_made = ? ORDER BY id`).all(indexId) as Row[];
  return rows.flatMap((row) => spaceOf(row) ?? []);
}

/** The instance's own space, recorded once: a second call changes nothing. True when it was new. */
export function recordInstanceMemorySpace(
  memoryId: string,
  provider: MemoryProviderId,
  indexMade: string | null,
  now = Date.now(),
): boolean {
  const result = getPlayerOneDb()
    .prepare(
      `INSERT OR IGNORE INTO memory_spaces (id, kind, provider, space_id, index_made, created_at, updated_at)
       VALUES (?, 'instance', ?, ?, ?, ?, ?)`,
    )
    .run(memoryId, provider, memoryId, indexMade, now, now);
  return Number(result.changes ?? 0) > 0;
}

export type ConnectedMemorySpaceWrite = {
  provider: MemoryProviderId;
  spaceId: string;
  title: string;
  account: string;
  /** What is held now; null says nothing is known now. Absent keeps what the row has. */
  held?: SpaceHeld | null;
  yes?: "migrated";
  indexSource: string;
  /** The git repository it indexes: the row is a repository space. */
  repository?: RepositoryFacts;
  /** The index record the instance made for this space, when this write is the one that made it. Absent keeps the row's. */
  indexMade?: string;
};

/**
 * Records a connected space, or brings the one already held for this provider
 * and space id up to date: what is held now, its title, its account and its
 * index record, and the index record the instance made for it when this write
 * made it. The title written is the one listed for the space, its
 * provider's: a local title set here stays shown over it. A yes the row
 * already has stays, and so does a row's repository when the call names none
 * (its listing gave no facts that read): a
 * repository space is never turned back into a plain connected one. A
 * connected row whose project is now listed as a repository becomes a
 * repository space, since its facts were only unread before. Says whether this call made
 * the row, so a connect that is refused after it takes away only what it made,
 * and `before` is the row as it was, for one it changed (`putBackStoredMemorySpace`).
 */
export function saveConnectedMemorySpace(
  space: ConnectedMemorySpaceWrite,
  now = Date.now(),
): { id: string; created: boolean; before: StoredMemorySpace | null } {
  const db = getPlayerOneDb();
  const spaceId = space.spaceId.toLowerCase();
  const existing = findStoredMemorySpace(space.provider, spaceId);
  const held = space.held ? JSON.stringify(space.held) : null;
  const repository = space.repository ? JSON.stringify(space.repository) : null;
  if (existing) {
    db.prepare(
      `UPDATE memory_spaces
          SET title = CASE WHEN COALESCE(title_from, '') = 'local' THEN title ELSE ? END, provider_title = ?,
              account = ?, held_json = CASE WHEN ? THEN ? ELSE held_json END, yes = COALESCE(?, yes),
              index_source = ?, index_made = COALESCE(?, index_made),
              repository_json = COALESCE(?, repository_json),
              kind = CASE WHEN ? IS NOT NULL THEN 'repository' ELSE kind END, updated_at = ?
        WHERE id = ?`,
    ).run(
      space.title,
      space.title,
      space.account,
      space.held === undefined ? 0 : 1,
      held,
      space.yes ?? null,
      space.indexSource,
      space.indexMade ?? null,
      repository,
      repository,
      now,
      existing.id,
    );
    return { id: existing.id, created: false, before: existing };
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO memory_spaces
       (id, kind, provider, space_id, title, provider_title, account, held_json, yes, index_source, index_made,
        repository_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    repository ? "repository" : "connected",
    space.provider,
    spaceId,
    space.title,
    space.title,
    space.account,
    held,
    space.yes ?? null,
    space.indexSource,
    space.indexMade ?? null,
    repository,
    now,
    now,
  );
  return { id, created: true, before: null };
}

/** Puts a connected space's row back as it was before a refused change wrote it. */
export function putBackStoredMemorySpace(row: StoredMemorySpace): void {
  getPlayerOneDb()
    .prepare(
      `UPDATE memory_spaces
          SET kind = ?, title = ?, title_from = ?, provider_title = ?, account = ?, held_json = ?, yes = ?,
              index_source = ?, index_made = ?, repository_json = ?, updated_at = ?
        WHERE id = ?`,
    )
    .run(
      row.kind,
      row.title,
      row.titleFrom,
      row.providerTitle,
      row.account,
      row.held ? JSON.stringify(row.held) : null,
      row.yes ?? null,
      row.indexSource,
      row.indexMade,
      row.repository ? JSON.stringify(row.repository) : null,
      row.updatedAt,
      row.id,
    );
}

/** Marks a connected space as the one the operator migrated on a card. */
export function setStoredMemorySpaceYes(id: string, yes: "migrated", now = Date.now()): void {
  getPlayerOneDb().prepare("UPDATE memory_spaces SET yes = ?, updated_at = ? WHERE id = ?").run(yes, now, id);
}

/** Records the index the instance itself made for the space; null forgets it. */
export function setStoredMemorySpaceIndexMade(id: string, indexId: string | null, now = Date.now()): void {
  getPlayerOneDb()
    .prepare("UPDATE memory_spaces SET index_made = ?, updated_at = ? WHERE id = ?")
    .run(indexId, now, id);
}

export function deleteStoredMemorySpace(id: string): boolean {
  return Number(getPlayerOneDb().prepare("DELETE FROM memory_spaces WHERE id = ?").run(id).changes ?? 0) > 0;
}

export type DescriptionWrite = {
  /** The provider's title; null leaves the title the row has. Never written over a local override. */
  title: string | null;
  description: string;
  from: DescriptionSource;
};

/**
 * Records what a space is called and holds, as just read. A title set here
 * (`title_from = 'local'`) stays shown: the provider's is the default, never
 * an override of a local one, and is kept as `provider_title` for when the
 * local one is cleared. Safe to repeat.
 */
export function setStoredMemorySpaceDescription(id: string, write: DescriptionWrite, now = Date.now()): void {
  getPlayerOneDb()
    .prepare(
      `UPDATE memory_spaces
          SET title = CASE WHEN ? IS NOT NULL AND COALESCE(title_from, '') <> 'local' THEN ? ELSE title END,
              title_from = CASE WHEN ? IS NOT NULL AND COALESCE(title_from, '') <> 'local' THEN 'provider' ELSE title_from END,
              provider_title = COALESCE(?, provider_title),
              description = ?, description_from = ?, described_at = ?
        WHERE id = ?`,
    )
    .run(write.title, write.title, write.title, write.title, write.description, write.from, now, id);
}

/**
 * Sets the local title shown for a space connected from an account, or clears
 * it (null) to show its provider's own again. Setting one first keeps the
 * title shown so far as the provider's when no listing has recorded it yet (a
 * row older than `provider_title`). Safe to repeat. True when a row was there.
 */
export function setStoredMemorySpaceLocalTitle(id: string, title: string | null, now = Date.now()): boolean {
  const db = getPlayerOneDb();
  const result =
    title === null
      ? db
          .prepare(
            `UPDATE memory_spaces
                SET title = COALESCE(provider_title, title),
                    title_from = CASE WHEN provider_title IS NULL THEN NULL ELSE 'provider' END, updated_at = ?
              WHERE id = ?`,
          )
          .run(now, id)
      : db
          .prepare(
            `UPDATE memory_spaces
                SET provider_title = COALESCE(provider_title,
                      CASE WHEN COALESCE(title_from, '') <> 'local' THEN title END),
                    title = ?, title_from = 'local', updated_at = ?
              WHERE id = ?`,
          )
          .run(title, now, id);
  return Number(result.changes ?? 0) > 0;
}
