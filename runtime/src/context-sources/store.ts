import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LEGACY_FOLD_SOURCE_ID_PREFIX, LEGACY_FOLD_TAG_PREFIX } from "../canon/memory-space-ref-legacy.js";
import { isInstanceFoldEndpoint } from "../knowledge/fold-instance-endpoints.js";
import { isFoldSpaceId } from "../knowledge/fold-spaces/wire.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { sourceBackendKind } from "./source-backend.js";

const LEGACY_IMPORT_MARKER = "fold_sources_legacy_import_v1";

export type FoldSourceConfig = {
  slug: string;
  projectId: string;
  provider?: string;
  rootPath?: string;
  /** A GitHub or GitLab project's origin, as Fold reports it. */
  remoteOwner?: string;
  remoteRepo?: string;
  remoteBranch?: string;
  url: string;
  tokenVar: string;
};

/**
 * Whether this source's Fold project still exists on its endpoint (#700).
 *
 * `missing` is only ever written for an endpoint that ANSWERED and did not
 * list the project. An endpoint that said nothing gets `unreachable`, so a
 * Fold outage can never be mistaken for every project having been deleted --
 * the same distinction `fold-runtime/resolve-candidate.ts` draws live.
 */
export type FoldSourceAvailability = "ok" | "missing" | "unreachable";

export type FoldSource = {
  id: string;
  name: string;
  description: string | null;
  endpointUrl: string | null;
  foldProjectId: string | null;
  isManual: boolean;
  config: FoldSourceConfig | Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  availability: FoldSourceAvailability;
  /** When the row ENTERED its current availability, not when it was last
   *  checked: "missing since", which the seven-day removal measures from. */
  availabilityCheckedAt: string | null;
  /** The endpoint's answer, in words. Null while the row is `ok`. */
  availabilityReason: string | null;
};

/** One row's reading, as the sweep computed it. */
export type FoldSourceAvailabilityUpdate = {
  id: string;
  availability: FoldSourceAvailability;
  reason: string | null;
};

export type FoldSourceUpsert = {
  id: string;
  name: string;
  description?: string | null;
  config: Record<string, unknown>;
  endpointUrl?: string | null;
  foldProjectId?: string | null;
};

export type ManualFoldSourceInput = {
  /** Optional caller-owned local ID. Omit to generate an opaque source ID. */
  id?: string;
  name: string;
  description?: string | null;
  endpointUrl: string;
  foldProjectId: string;
  /** Supplemental runtime metadata such as slug, provider, rootPath and tokenVar. */
  config?: Record<string, unknown>;
};

export type ManualFoldSourceProjectLinkInput = {
  projectId: string;
  /** Omit to place a new link above the project's current direct sources. */
  priority?: number;
};

export type ManualFoldSourcePageInput = {
  query?: string;
  limit: number;
  offset: number;
  /** When set, return only sources directly linked to this Player One project. */
  projectId?: string;
  /** Hide resource-derived identities even if stale data marked them as manual. */
  excludeSourceIds?: readonly string[];
};

export type ManualFoldSourcePage = {
  items: FoldSource[];
  total: number;
  projectIdsBySourceId: ReadonlyMap<string, readonly string[]>;
};

export type ProjectFoldSource = {
  projectId: string;
  sourceId: string;
  priority: number;
  createdAt: string;
};

/** A legacy row as the old store held it. It carries no availability: that
 *  state is produced by the sweep against a live endpoint, never imported. */
export type LegacyFoldSource = Omit<FoldSource, "availability" | "availabilityCheckedAt" | "availabilityReason">;

export type LegacyFoldSourcesSnapshot = {
  sources: readonly LegacyFoldSource[];
  projectSources: readonly ProjectFoldSource[];
};

export type LegacyFoldSourcesImportResult = {
  imported: boolean;
  sourceCount: number;
  projectSourceCount: number;
  skippedOrphanProjectSourceCount: number;
};

export type LegacyFoldSourceOrphanRepairResult = {
  importFound: boolean;
  repairedSourceCount: number;
  removedProjectSourceCount: number;
  skippedModifiedSourceCount: number;
};

type FoldSourceRow = {
  id: string;
  name: string;
  description: string | null;
  config_json: string;
  endpoint_url: string | null;
  fold_project_id: string | null;
  is_manual: number;
  created_at: string;
  updated_at: string;
  availability: string | null;
  availability_checked_at: string | null;
  availability_reason: string | null;
};

type ProjectFoldSourceRow = {
  project_id: string;
  source_id: string;
  priority: number;
  created_at: string;
};

const EMPTY_IMPORT_RESULT: LegacyFoldSourcesImportResult = {
  imported: false,
  sourceCount: 0,
  projectSourceCount: 0,
  skippedOrphanProjectSourceCount: 0,
};

function serializeConfig(config: Record<string, unknown>): string {
  const serialized = JSON.stringify(config);
  if (serialized === undefined) {
    throw new Error("fold_source_config_not_serializable");
  }
  return serialized;
}

export function normalizeFoldEndpointUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("fold_source_endpoint_url_required");
  }
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    parsed.search = "";
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    throw new Error("fold_source_endpoint_url_invalid");
  }
}

export function normalizeFoldProjectId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    throw new Error("fold_source_project_id_required");
  }
  return normalized;
}

const FOLD_PROJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The durable id a manual source is stored under, by the backend its config
 * names. A Fold Community project is stored by its UUID, never its slug, which
 * can be renamed out from under the row (the service resolves a slug first). A
 * fold space's id is already durable: Fold makes it once, opaque to callers,
 * and never changes it (`docs-vgeipx2t`).
 */
function requireDurableFoldProjectId(value: string, config: unknown): string {
  const normalized = normalizeFoldProjectId(value);
  const durable =
    sourceBackendKind({ config }) === "fold-spaces" ? isFoldSpaceId(normalized) : FOLD_PROJECT_UUID.test(normalized);
  if (!durable) {
    throw new Error("fold_source_project_id_invalid");
  }
  return normalized;
}

function optionalEndpointUrl(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeFoldEndpointUrl(value) : null;
}

function optionalFoldProjectId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeFoldProjectId(value) : null;
}

function identityFromUpsert(source: FoldSourceUpsert): {
  endpointUrl: string | null;
  foldProjectId: string | null;
} {
  return {
    endpointUrl: optionalEndpointUrl(source.endpointUrl) ?? optionalEndpointUrl(source.config.url),
    foldProjectId: optionalFoldProjectId(source.foldProjectId) ?? optionalFoldProjectId(source.config.projectId),
  };
}

function selectFoldSourceSql(where = ""): string {
  return `SELECT id, name, description, config_json, endpoint_url, fold_project_id,
                 is_manual, created_at, updated_at,
                 availability, availability_checked_at, availability_reason
            FROM fold_sources ${where}`;
}

export const FOLD_ENDPOINT_ERROR_CODE_RE =
  /^(?:E[A-Z]{2,18}|EAI_[A-Z]{3,12}|UND_ERR_[A-Z_]{3,32}|ERR_(?:TLS|SSL)_[A-Z_]{3,40}|(?:CERT|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY)_[A-Z_]{3,40}|ABORT_ERR)$/;
const FOLD_UNREACHABLE_PREFIX = "the endpoint did not answer";
const FOLD_UNREACHABLE_REASON_RE = new RegExp(
  `^${FOLD_UNREACHABLE_PREFIX}(?: \\((?:fetch failed(?: \\(${FOLD_ENDPOINT_ERROR_CODE_RE.source.slice(1, -1)}\\))?|HTTP [1-5]\\d{2}|request timed out|credential resolution failed|no credential for this endpoint)\\))?$`,
);

export function formatFoldUnreachableReason(detail?: string): string {
  const reason = detail ? `${FOLD_UNREACHABLE_PREFIX} (${detail})` : FOLD_UNREACHABLE_PREFIX;
  return FOLD_UNREACHABLE_REASON_RE.test(reason) ? reason : FOLD_UNREACHABLE_PREFIX;
}

function rowToFoldSource(row: FoldSourceRow): FoldSource {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(row.config_json) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`fold_source_config_invalid:${row.id}`, { cause: error });
  }
  const availability = normalizeFoldSourceAvailability(row.availability);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    endpointUrl: row.endpoint_url,
    foldProjectId: row.fold_project_id,
    isManual: row.is_manual === 1,
    config,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    availability,
    availabilityCheckedAt: row.availability_checked_at,
    availabilityReason:
      availability === "unreachable" &&
      typeof row.availability_reason === "string" &&
      !FOLD_UNREACHABLE_REASON_RE.test(row.availability_reason)
        ? FOLD_UNREACHABLE_PREFIX
        : row.availability_reason,
  };
}

/** A row written before the column existed reads as `ok`, which is the same
 *  answer the column's own default gives -- nothing changes until a sweep has
 *  looked. An unrecognised value is treated the same way rather than trusted. */
function normalizeFoldSourceAvailability(value: string | null | undefined): FoldSourceAvailability {
  return value === "missing" || value === "unreachable" ? value : "ok";
}

function rowToProjectFoldSource(row: ProjectFoldSourceRow): ProjectFoldSource {
  return {
    projectId: row.project_id,
    sourceId: row.source_id,
    priority: row.priority,
    createdAt: row.created_at,
  };
}

function requireProject(db: DatabaseSync, projectId: string): void {
  const row = db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId);
  if (!row) {
    throw new Error("project_not_found");
  }
}

export function listFoldSources(): FoldSource[] {
  const rows = getPlayerOneDb()
    .prepare(
      `${selectFoldSourceSql()}
        ORDER BY name COLLATE NOCASE, id`,
    )
    .all() as FoldSourceRow[];
  return rows.map(rowToFoldSource);
}

export function listManualFoldSources(): FoldSource[] {
  const rows = getPlayerOneDb()
    .prepare(
      `${selectFoldSourceSql("WHERE is_manual = 1")}
        ORDER BY name COLLATE NOCASE, id`,
    )
    .all() as FoldSourceRow[];
  return rows.map(rowToFoldSource);
}

/**
 * Read one bounded, searchable page of standalone Fold sources. The project
 * links for the returned rows are loaded in one query so callers do not need
 * to fan out into a query per source.
 */
export function listManualFoldSourcesPage(input: ManualFoldSourcePageInput): ManualFoldSourcePage {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
    throw new Error("fold_source_page_limit_invalid");
  }
  if (!Number.isSafeInteger(input.offset) || input.offset < 0) {
    throw new Error("fold_source_page_offset_invalid");
  }
  const query = input.query?.trim() ?? "";
  const projectId = input.projectId?.trim() ?? "";
  if (input.projectId !== undefined && !projectId) {
    throw new Error("project_id_required");
  }
  const excludedSourceIds = [
    ...new Set(input.excludeSourceIds?.map((sourceId) => sourceId.trim()).filter(Boolean) ?? []),
  ];

  const db = getPlayerOneDb();
  const join = projectId
    ? "JOIN project_fold_sources project_link ON project_link.source_id = source.id AND project_link.project_id = ?"
    : "";
  const conditions = ["source.is_manual = 1"];
  const parameters: Array<string | number> = [];
  if (projectId) {
    parameters.push(projectId);
  }
  if (excludedSourceIds.length > 0) {
    conditions.push(`source.id NOT IN (${excludedSourceIds.map(() => "?").join(", ")})`);
    parameters.push(...excludedSourceIds);
  }
  if (query) {
    conditions.push(`(
      instr(lower(source.name), lower(?)) > 0 OR
      instr(lower(COALESCE(source.description, '')), lower(?)) > 0 OR
      instr(lower(COALESCE(source.endpoint_url, '')), lower(?)) > 0 OR
      instr(lower(COALESCE(source.fold_project_id, '')), lower(?)) > 0 OR
      instr(lower(source.id), lower(?)) > 0
    )`);
    parameters.push(query, query, query, query, query);
  }
  const fromAndWhere = `FROM fold_sources source ${join} WHERE ${conditions.join(" AND ")}`;
  const totalRow = db.prepare(`SELECT COUNT(*) AS total ${fromAndWhere}`).get(...parameters) as {
    total: number;
  };
  const rows = db
    .prepare(
      `SELECT source.id, source.name, source.description, source.config_json,
              source.endpoint_url, source.fold_project_id, source.is_manual,
              source.created_at, source.updated_at
         ${fromAndWhere}
        ORDER BY source.name COLLATE NOCASE, source.id
        LIMIT ? OFFSET ?`,
    )
    .all(...parameters, input.limit, input.offset) as FoldSourceRow[];
  const items = rows.map(rowToFoldSource);
  const projectIdsBySourceId = new Map<string, string[]>();
  for (const item of items) {
    projectIdsBySourceId.set(item.id, []);
  }
  if (items.length > 0) {
    const placeholders = items.map(() => "?").join(", ");
    const links = db
      .prepare(
        `SELECT source_id, project_id
           FROM project_fold_sources
          WHERE source_id IN (${placeholders})
          ORDER BY source_id, project_id`,
      )
      .all(...items.map((item) => item.id)) as Array<{ source_id: string; project_id: string }>;
    for (const link of links) {
      projectIdsBySourceId.get(link.source_id)?.push(link.project_id);
    }
  }
  return { items, total: totalRow.total, projectIdsBySourceId };
}

export function getFoldSource(id: string): FoldSource | null {
  const row = getPlayerOneDb().prepare(selectFoldSourceSql("WHERE id = ?")).get(id) as FoldSourceRow | undefined;
  return row ? rowToFoldSource(row) : null;
}

export function getManualFoldSource(id: string): FoldSource | null {
  const row = getPlayerOneDb().prepare(selectFoldSourceSql("WHERE id = ? AND is_manual = 1")).get(id) as
    | FoldSourceRow
    | undefined;
  return row ? rowToFoldSource(row) : null;
}

export function findFoldSourceByIdentity(endpointUrl: string, foldProjectId: string): FoldSource | null {
  const row = getPlayerOneDb()
    .prepare(selectFoldSourceSql("WHERE endpoint_url = ? AND fold_project_id = ?"))
    .get(normalizeFoldEndpointUrl(endpointUrl), normalizeFoldProjectId(foldProjectId)) as FoldSourceRow | undefined;
  return row ? rowToFoldSource(row) : null;
}

/** Every row on one Fold project, at any endpoint: discovered, added by hand or made somebody's own. */
export function listFoldSourcesOfProject(foldProjectId: string): FoldSource[] {
  const id = foldProjectId.trim().toLowerCase();
  if (!id) {
    return [];
  }
  const rows = getPlayerOneDb().prepare(selectFoldSourceSql("WHERE fold_project_id = ?")).all(id) as FoldSourceRow[];
  return rows.map(rowToFoldSource);
}

/**
 * The root paths discovery recorded for one Fold project, as the endpoint
 * answered them (`config.rootPath`), on a row discovery owns or in the copy a
 * row somebody made their own keeps. Fold's own paths: compare them through
 * the canon's Fold path mapping, never against this filesystem. An endpoint,
 * when given, narrows them to the rows of that endpoint.
 */
export function discoveredFoldProjectRoots(foldProjectId: string, endpointUrl?: string | null): string[] {
  const endpoint = endpointUrl?.trim() ? normalizeFoldEndpointUrl(endpointUrl) : null;
  return listFoldSourcesOfProject(foldProjectId).flatMap((source) => {
    if (endpoint && source.endpointUrl !== endpoint) {
      return [];
    }
    const config = source.isManual ? readDiscoveredRow(source.config)?.config : source.config;
    const root = config?.rootPath;
    return typeof root === "string" && root.trim() ? [root] : [];
  });
}

/**
 * Discovery's write: one project an endpoint listed. Discovery owns a row
 * nobody added by hand and rewrites it whole. A row somebody added or made
 * their own (`is_manual`) keeps its name, description and config, a captured
 * credential among them; discovery only refreshes the copy of what it found,
 * which a delete gives back (`demoteManualFoldSource`).
 *
 * The row a project belongs to is found by its identity, not its id
 * (`discoveredTarget`): a project renamed on Fold is written to the row it
 * already has, under the id it already has, with the new slug and name. The
 * id is what links, agents' pins and memory bindings name, so it never moves.
 */
export function upsertFoldSource(source: FoldSourceUpsert): void {
  const id = source.id.trim();
  const name = source.name.trim();
  if (!id) {
    throw new Error("fold_source_id_required");
  }
  if (!name) {
    throw new Error("fold_source_name_required");
  }
  const identity = identityFromUpsert(source);
  const description = source.description ?? null;
  const now = new Date().toISOString();
  const db = getPlayerOneDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const target = discoveredTarget(db, id, identity);
    if (target.row?.is_manual === 1) {
      keepDiscoveredCopy(db, target.row, identity, { name, description, config: source.config });
    } else {
      db.prepare(
        `INSERT INTO fold_sources
           (id, name, description, config_json, created_at, updated_at,
            endpoint_url, fold_project_id, is_manual)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           config_json = excluded.config_json,
           endpoint_url = excluded.endpoint_url,
           fold_project_id = excluded.fold_project_id,
           updated_at = excluded.updated_at`,
      ).run(
        target.id,
        name,
        description,
        serializeConfig(source.config),
        now,
        now,
        identity.endpointUrl,
        identity.foldProjectId,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * The row a discovered project is written to, and the id to write it under.
 *
 * The row already holding the project's identity (endpoint and Fold project
 * id) is the project's, whatever it is called now: a project Fold renamed
 * keeps its row, so its project links stay, and no second row is made for the
 * identity index to refuse. Failing that, the id discovery would give it. If
 * that id is a slug a renamed project left behind and this project has since
 * taken, the id is another project's row, which this one must not take over,
 * so it gets an id of its own.
 */
function discoveredTarget(
  db: DatabaseSync,
  id: string,
  identity: { endpointUrl: string | null; foldProjectId: string | null },
): { id: string; row: FoldSourceRow | null } {
  const { endpointUrl, foldProjectId } = identity;
  if (endpointUrl && foldProjectId) {
    const owned = db
      .prepare(selectFoldSourceSql("WHERE endpoint_url = ? AND fold_project_id = ?"))
      .get(endpointUrl, foldProjectId) as FoldSourceRow | undefined;
    if (owned) {
      return { id: owned.id, row: owned };
    }
  }
  const byId = db.prepare(selectFoldSourceSql("WHERE id = ?")).get(id) as FoldSourceRow | undefined;
  if (!byId) {
    return { id, row: null };
  }
  if (!endpointUrl || !foldProjectId || !byId.endpoint_url || !byId.fold_project_id) {
    return { id, row: byId };
  }
  const ownId = `${id}-${foldProjectId.slice(0, 8)}`;
  if (db.prepare("SELECT 1 FROM fold_sources WHERE id = ?").get(ownId)) {
    throw new Error("fold_source_id_taken");
  }
  return { id: ownId, row: null };
}

/** Keep a promoted row's copy of what discovery found up to date, so a later
 *  delete restores today's name; a row promoted before copies were kept gets
 *  one. Only for a row discovery gave its id to, and for the project it holds:
 *  a row added by hand under an id of its own has nothing to restore. */
function keepDiscoveredCopy(
  db: DatabaseSync,
  row: FoldSourceRow,
  identity: { endpointUrl: string | null; foldProjectId: string | null },
  found: DiscoveredRow,
): void {
  const sameProject = identity.endpointUrl === row.endpoint_url && identity.foldProjectId === row.fold_project_id;
  if (!row.id.startsWith(DISCOVERED_ID_PREFIX) || !sameProject) {
    return;
  }
  const config = rowToFoldSource(row).config;
  const discovered: DiscoveredRow = { ...found, config: withoutDiscovered(found.config) };
  db.prepare("UPDATE fold_sources SET config_json = ? WHERE id = ?").run(
    serializeConfig({ ...config, [DISCOVERED_KEY]: discovered }),
    row.id,
  );
}

function requireSource(db: DatabaseSync, sourceId: string): FoldSourceRow {
  const row = db.prepare(selectFoldSourceSql("WHERE id = ?")).get(sourceId) as FoldSourceRow | undefined;
  if (!row) {
    throw new Error("fold_source_not_found");
  }
  return row;
}

/** A source whose own fields may be edited: one somebody added by hand. */
function requireManualSource(db: DatabaseSync, sourceId: string): FoldSourceRow {
  const row = requireSource(db, sourceId);
  if (row.is_manual !== 1) {
    throw new Error("fold_source_not_manual");
  }
  return row;
}

/**
 * A source a project may hold a direct edge to.
 *
 * The edge table exists so that a Memory Space's or a Workspace's Fold index
 * can never be connected as though it were an ordinary source, and that is what
 * this refuses: a row nobody added by hand which sits on no endpoint of ours. A
 * project on one of this instance's own Fold endpoints passes, because the
 * instance discovered it and holds its credential -- there was never anything
 * for a person to add by hand, and refusing it was the defect. Resource-derived
 * rows are still kept out one layer up, in the source policy, which is the only
 * place that can tell a Space's index from an ordinary project.
 */
function requireConnectableSource(db: DatabaseSync, sourceId: string): FoldSourceRow {
  const row = requireSource(db, sourceId);
  if (row.is_manual === 1 || isInstanceFoldEndpoint(row.endpoint_url)) {
    return row;
  }
  throw new Error("fold_source_not_manual");
}

/** The ids discovery gives the rows it writes (`syncSources`). */
const DISCOVERED_ID_PREFIX = LEGACY_FOLD_TAG_PREFIX;

/**
 * Where a discovered row that somebody made their own keeps what discovery
 * wrote: its name, description and config. Deleting the source gives the row
 * back as discovery left it, rather than leaving the custom name and settings
 * on a project nobody added.
 */
const DISCOVERED_KEY = "discovered";

type DiscoveredRow = { name: string; description: string | null; config: Record<string, unknown> };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutDiscovered(config: Record<string, unknown> | undefined): Record<string, unknown> {
  const { [DISCOVERED_KEY]: _discovered, ...rest } = config ?? {};
  return rest;
}

function readDiscoveredRow(config: Record<string, unknown>): DiscoveredRow | null {
  const value = config[DISCOVERED_KEY];
  if (!isPlainRecord(value) || typeof value.name !== "string" || !value.name.trim() || !isPlainRecord(value.config)) {
    return null;
  }
  return {
    name: value.name,
    description: typeof value.description === "string" ? value.description : null,
    config: value.config,
  };
}

function manualConfig(
  current: Record<string, unknown>,
  input: ManualFoldSourceInput,
  endpointUrl: string,
  foldProjectId: string,
): Record<string, unknown> {
  return {
    ...current,
    ...withoutDiscovered(input.config),
    url: endpointUrl,
    projectId: foldProjectId,
  };
}

function sourceProjectLinkPriority(db: DatabaseSync, projectId: string): number {
  const row = db
    .prepare("SELECT COALESCE(MAX(priority), 0) + 1 AS priority FROM project_fold_sources WHERE project_id = ?")
    .get(projectId) as { priority: number };
  return row.priority;
}

function linkManualSource(db: DatabaseSync, sourceId: string, input: ManualFoldSourceProjectLinkInput): void {
  const projectId = input.projectId.trim();
  if (!projectId) {
    throw new Error("project_id_required");
  }
  requireProject(db, projectId);
  const explicitPriority = input.priority;
  if (explicitPriority !== undefined && !Number.isSafeInteger(explicitPriority)) {
    throw new Error("invalid_project_fold_source_priority");
  }
  const existing = db
    .prepare("SELECT 1 FROM project_fold_sources WHERE project_id = ? AND source_id = ?")
    .get(projectId, sourceId);
  if (existing) {
    if (explicitPriority !== undefined) {
      db.prepare("UPDATE project_fold_sources SET priority = ? WHERE project_id = ? AND source_id = ?").run(
        explicitPriority,
        projectId,
        sourceId,
      );
    }
    return;
  }
  db.prepare(
    `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(projectId, sourceId, explicitPriority ?? sourceProjectLinkPriority(db, projectId), new Date().toISOString());
}

/**
 * Create a new opaque manual source or promote the row which already owns the
 * endpoint/project identity. Supplying a project link keeps promotion and the
 * direct edge in one 1p.db transaction.
 */
export function createOrPromoteManualFoldSource(
  input: ManualFoldSourceInput,
  link?: ManualFoldSourceProjectLinkInput,
): FoldSource {
  const name = input.name.trim();
  if (!name) {
    throw new Error("fold_source_name_required");
  }
  const endpointUrl = normalizeFoldEndpointUrl(input.endpointUrl);
  const foldProjectId = requireDurableFoldProjectId(input.foldProjectId, input.config);
  const requestedId = input.id?.trim();
  if (input.id !== undefined && !requestedId) {
    throw new Error("fold_source_id_required");
  }
  const db = getPlayerOneDb();
  let sourceId = "";

  db.exec("BEGIN IMMEDIATE");
  try {
    const matching = db
      .prepare(selectFoldSourceSql("WHERE endpoint_url = ? AND fold_project_id = ?"))
      .get(endpointUrl, foldProjectId) as FoldSourceRow | undefined;
    if (matching) {
      sourceId = matching.id;
      const current = rowToFoldSource(matching).config as Record<string, unknown>;
      const config = manualConfig(current, input, endpointUrl, foldProjectId);
      if (matching.is_manual !== 1) {
        // Promotion: keep the row as discovery wrote it, for a delete to restore.
        const discovered: DiscoveredRow = {
          name: matching.name,
          description: matching.description,
          config: withoutDiscovered(current),
        };
        config[DISCOVERED_KEY] = discovered;
      }
      db.prepare(
        `UPDATE fold_sources
            SET name = ?, description = ?, config_json = ?, endpoint_url = ?,
                fold_project_id = ?, is_manual = 1, updated_at = ?
          WHERE id = ?`,
      ).run(
        name,
        input.description ?? null,
        serializeConfig(config),
        endpointUrl,
        foldProjectId,
        new Date().toISOString(),
        sourceId,
      );
    } else {
      sourceId = requestedId || `${LEGACY_FOLD_SOURCE_ID_PREFIX}${randomUUID()}`;
      if (db.prepare("SELECT 1 FROM fold_sources WHERE id = ?").get(sourceId)) {
        throw new Error("fold_source_id_conflict");
      }
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO fold_sources
           (id, name, description, config_json, created_at, updated_at,
            endpoint_url, fold_project_id, is_manual)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(
        sourceId,
        name,
        input.description ?? null,
        serializeConfig(manualConfig({}, input, endpointUrl, foldProjectId)),
        now,
        now,
        endpointUrl,
        foldProjectId,
      );
    }
    if (link) {
      linkManualSource(db, sourceId, link);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return getFoldSource(sourceId)!;
}

export function createManualFoldSource(input: ManualFoldSourceInput): FoldSource {
  return createOrPromoteManualFoldSource(input);
}

export function updateManualFoldSource(sourceIdValue: string, input: Omit<ManualFoldSourceInput, "id">): FoldSource {
  const sourceId = sourceIdValue.trim();
  const name = input.name.trim();
  if (!sourceId) {
    throw new Error("fold_source_id_required");
  }
  if (!name) {
    throw new Error("fold_source_name_required");
  }
  const endpointUrl = normalizeFoldEndpointUrl(input.endpointUrl);
  const db = getPlayerOneDb();
  const currentRow = requireManualSource(db, sourceId);
  // A source keeps its backend, so the row's own config says which kind of id it holds.
  const foldProjectId = requireDurableFoldProjectId(input.foldProjectId, {
    ...(rowToFoldSource(currentRow).config as Record<string, unknown>),
    ...input.config,
  });
  const conflict = db
    .prepare("SELECT id FROM fold_sources WHERE endpoint_url = ? AND fold_project_id = ? AND id <> ?")
    .get(endpointUrl, foldProjectId, sourceId);
  if (conflict) {
    throw new Error("fold_source_identity_conflict");
  }
  const current = rowToFoldSource(currentRow).config as Record<string, unknown>;
  db.prepare(
    `UPDATE fold_sources
        SET name = ?, description = ?, config_json = ?, endpoint_url = ?,
            fold_project_id = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    name,
    input.description ?? null,
    serializeConfig(manualConfig(current, input, endpointUrl, foldProjectId)),
    endpointUrl,
    foldProjectId,
    new Date().toISOString(),
    sourceId,
  );
  return getFoldSource(sourceId)!;
}

export type MemoryIndexRecordWrite = ManualFoldSourceInput & {
  id: string;
  /** Rewrites the record `id`, which must hold this identity; otherwise makes a new record under `id`. */
  rewrite: boolean;
};

/**
 * A memory provider's own index record for a space connected from an account
 * (`memory-providers/accounts/index-record-write.ts` is its one writer): a
 * manual row on no project, made, or rewritten whole, in one transaction. It
 * never takes a row anything else holds: whatever holds the space's identity
 * instead (a plain source, a catalogue row, another record), or a rewrite whose
 * record is no longer there, is returned as `heldBy` and nothing is written.
 * The space was just proven, so the row is available. A rewrite returns the
 * record as it was `before`, for `putBackMemoryIndexRecord`.
 */
export function writeMemoryIndexRecord(
  input: MemoryIndexRecordWrite,
): { written: FoldSource; before: FoldSource | null } | { heldBy: FoldSource | null } {
  const id = input.id.trim();
  const name = input.name.trim();
  if (!id) {
    throw new Error("fold_source_id_required");
  }
  if (!name) {
    throw new Error("fold_source_name_required");
  }
  const endpointUrl = normalizeFoldEndpointUrl(input.endpointUrl);
  const foldProjectId = requireDurableFoldProjectId(input.foldProjectId, input.config);
  const db = getPlayerOneDb();
  let before: FoldSource | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const holder = db
      .prepare(selectFoldSourceSql("WHERE endpoint_url = ? AND fold_project_id = ?"))
      .get(endpointUrl, foldProjectId) as FoldSourceRow | undefined;
    const own = input.rewrite && holder?.id === id && holder.is_manual === 1 ? holder : undefined;
    const taken = input.rewrite
      ? !own
      : holder !== undefined || db.prepare("SELECT 1 FROM fold_sources WHERE id = ?").get(id) !== undefined;
    if (taken) {
      db.exec("COMMIT");
      return { heldBy: holder ? rowToFoldSource(holder) : null };
    }
    const now = new Date().toISOString();
    if (own) {
      before = rowToFoldSource(own);
      const current = before.config as Record<string, unknown>;
      db.prepare(
        `UPDATE fold_sources
            SET name = ?, description = ?, config_json = ?, is_manual = 1, updated_at = ?,
                availability_checked_at = CASE WHEN availability = 'ok' THEN availability_checked_at ELSE ? END,
                availability = 'ok', availability_reason = NULL
          WHERE id = ?`,
      ).run(
        name,
        input.description ?? null,
        serializeConfig(manualConfig(current, input, endpointUrl, foldProjectId)),
        now,
        now,
        id,
      );
    } else {
      db.prepare(
        `INSERT INTO fold_sources
           (id, name, description, config_json, created_at, updated_at,
            endpoint_url, fold_project_id, is_manual)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(
        id,
        name,
        input.description ?? null,
        serializeConfig(manualConfig({}, input, endpointUrl, foldProjectId)),
        now,
        now,
        endpointUrl,
        foldProjectId,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { written: getFoldSource(id)!, before };
}

/**
 * Puts a memory's index record back as a rewrite found it (`before` from
 * `writeMemoryIndexRecord`), when the connect that rewrote it was refused
 * after the write: a refused connect again leaves the memory's own record as
 * it was, its key among it, so the grant that key holds still opens it.
 */
export function putBackMemoryIndexRecord(before: FoldSource): void {
  getPlayerOneDb()
    .prepare(
      `UPDATE fold_sources
          SET name = ?, description = ?, config_json = ?, updated_at = ?,
              availability = ?, availability_checked_at = ?, availability_reason = ?
        WHERE id = ? AND is_manual = 1`,
    )
    .run(
      before.name,
      before.description,
      serializeConfig(before.config as Record<string, unknown>),
      before.updatedAt,
      before.availability,
      before.availabilityCheckedAt,
      before.availabilityReason,
      before.id,
    );
}

export function listFoldSourceProjectLinks(sourceIdValue: string): ProjectFoldSource[] {
  const sourceId = sourceIdValue.trim();
  if (!sourceId) {
    throw new Error("fold_source_id_required");
  }
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT project_id, source_id, priority, created_at
         FROM project_fold_sources
        WHERE source_id = ?
        ORDER BY priority DESC, project_id`,
    )
    .all(sourceId) as ProjectFoldSourceRow[];
  return rows.map(rowToProjectFoldSource);
}

export function countFoldSourceProjectLinks(sourceId: string): number {
  return listFoldSourceProjectLinks(sourceId).length;
}

/**
 * Remove a source from the manual registry without destroying its catalogue
 * row. This preserves any resource-derived binding which may use the same Fold
 * identity. Direct project links must be removed explicitly first. A row that
 * was discovered before somebody made it their own gets back the name,
 * description and config discovery gave it.
 */
export function demoteManualFoldSource(sourceIdValue: string): boolean {
  return releaseManualFoldSource(sourceIdValue, "demote");
}

/**
 * Delete a source somebody added or made their own. A row discovery found
 * goes back to discovery, as `demoteManualFoldSource` leaves it. A row nobody
 * discovered is removed: kept, it would go on holding the project's identity,
 * and the identity index would refuse the discovered row once the endpoint
 * lists that project.
 */
export function deleteManualFoldSource(sourceIdValue: string): boolean {
  return releaseManualFoldSource(sourceIdValue, "delete");
}

function releaseManualFoldSource(sourceIdValue: string, mode: "demote" | "delete"): boolean {
  const sourceId = sourceIdValue.trim();
  if (!sourceId) {
    throw new Error("fold_source_id_required");
  }
  const db = getPlayerOneDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(selectFoldSourceSql("WHERE id = ?")).get(sourceId) as FoldSourceRow | undefined;
    if (!row || row.is_manual !== 1) {
      db.exec("COMMIT");
      return false;
    }
    if (db.prepare("SELECT 1 FROM project_fold_sources WHERE source_id = ? LIMIT 1").get(sourceId)) {
      throw new Error("fold_source_in_use");
    }
    const discovered = readDiscoveredRow(rowToFoldSource(row).config);
    if (mode === "delete" && !discovered && !sourceId.startsWith(DISCOVERED_ID_PREFIX)) {
      db.prepare("DELETE FROM fold_sources WHERE id = ?").run(sourceId);
    } else if (discovered) {
      db.prepare(
        `UPDATE fold_sources
            SET is_manual = 0, name = ?, description = ?, config_json = ?, updated_at = ?
          WHERE id = ?`,
      ).run(
        discovered.name,
        discovered.description,
        serializeConfig(discovered.config),
        new Date().toISOString(),
        sourceId,
      );
    } else {
      db.prepare("UPDATE fold_sources SET is_manual = 0, updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        sourceId,
      );
    }
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function deleteFoldSource(id: string): void {
  getPlayerOneDb().prepare("DELETE FROM fold_sources WHERE id = ?").run(id);
}

/** List the direct source edges stored for one project. */
export function listProjectFoldSources(projectId: string): ProjectFoldSource[] {
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  const rows = db
    .prepare(
      `SELECT project_id, source_id, priority, created_at
         FROM project_fold_sources
        WHERE project_id = ?
        ORDER BY priority DESC, source_id`,
    )
    .all(projectId) as ProjectFoldSourceRow[];
  return rows.map(rowToProjectFoldSource);
}

/** Add or reprioritize one direct edge without disturbing the project's other sources. */
export function addProjectFoldSource(projectId: string, sourceId: string, priority: number): void {
  if (!Number.isSafeInteger(priority)) {
    throw new Error("invalid_project_fold_source_priority");
  }
  const db = getPlayerOneDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    requireProject(db, projectId);
    requireConnectableSource(db, sourceId);
    db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, source_id) DO UPDATE SET priority = excluded.priority`,
    ).run(projectId, sourceId, priority, new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function replaceProjectFoldSources(projectId: string, sourceIds: string[]): void {
  const db = getPlayerOneDb();
  const uniqueSourceIds = [...new Set(sourceIds)];
  const listExisting = db.prepare("SELECT source_id, created_at FROM project_fold_sources WHERE project_id = ?");
  const remove = db.prepare("DELETE FROM project_fold_sources WHERE project_id = ?");
  const insert = db.prepare(
    `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
     VALUES (?, ?, ?, ?)`,
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    requireProject(db, projectId);
    for (const sourceId of uniqueSourceIds) {
      requireConnectableSource(db, sourceId);
    }
    const existingRows = listExisting.all(projectId) as Array<{
      source_id: string;
      created_at: string;
    }>;
    const existingCreatedAt = new Map(existingRows.map((row) => [row.source_id, row.created_at] as const));
    remove.run(projectId);
    const now = new Date().toISOString();
    for (let index = 0; index < uniqueSourceIds.length; index += 1) {
      const sourceId = uniqueSourceIds[index];
      insert.run(projectId, sourceId, uniqueSourceIds.length - index, existingCreatedAt.get(sourceId) ?? now);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * The project's own source edges, in priority order. Sources a project gets
 * from the levels above it are never stored here: they are resolved by
 * `getProjectEffectiveSourceBindings` in `service.ts`, the search input only.
 */
export function resolveProjectFoldSourceIds(projectId: string): string[] {
  return listProjectFoldSources(projectId).map((entry) => entry.sourceId);
}

export function importLegacyFoldSourcesOnce(snapshot: LegacyFoldSourcesSnapshot): LegacyFoldSourcesImportResult {
  const db = getPlayerOneDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const marker = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(LEGACY_IMPORT_MARKER) as
      | { value: string }
      | undefined;
    if (marker) {
      db.exec("COMMIT");
      return { ...EMPTY_IMPORT_RESULT };
    }

    const destination = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM fold_sources) AS source_count,
           (SELECT COUNT(*) FROM project_fold_sources) AS project_source_count`,
      )
      .get() as { source_count: number; project_source_count: number };
    if (destination.source_count > 0 || destination.project_source_count > 0) {
      throw new Error("fold_sources_legacy_import_destination_not_empty");
    }

    const manuallyLinkedSourceIds = new Set(snapshot.projectSources.map((entry) => entry.sourceId));
    const insertSource = db.prepare(
      `INSERT INTO fold_sources
         (id, name, description, config_json, created_at, updated_at,
          endpoint_url, fold_project_id, is_manual)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const importedSourceIds = new Set<string>();
    const importedSourceIdByLegacyId = new Map<string, string>();
    const sourceIdByIdentity = new Map<string, string>();
    const orderedSources = snapshot.sources
      .map((source, index) => ({ source, index }))
      .toSorted(
        (left, right) =>
          Number(manuallyLinkedSourceIds.has(right.source.id)) - Number(manuallyLinkedSourceIds.has(left.source.id)) ||
          left.index - right.index,
      );
    for (const { source } of orderedSources) {
      const config = source.config as Record<string, unknown>;
      const endpointUrl = optionalEndpointUrl(source.endpointUrl) ?? optionalEndpointUrl(config.url);
      const foldProjectId = optionalFoldProjectId(source.foldProjectId) ?? optionalFoldProjectId(config.projectId);
      const identity = endpointUrl && foldProjectId ? `${endpointUrl}\u0000${foldProjectId}` : null;
      const existingSourceId = identity ? sourceIdByIdentity.get(identity) : undefined;
      if (existingSourceId) {
        importedSourceIdByLegacyId.set(source.id, existingSourceId);
        if (manuallyLinkedSourceIds.has(source.id)) {
          db.prepare("UPDATE fold_sources SET is_manual = 1 WHERE id = ?").run(existingSourceId);
        }
        continue;
      }
      insertSource.run(
        source.id,
        source.name,
        source.description,
        serializeConfig(config),
        source.createdAt,
        source.updatedAt,
        endpointUrl,
        foldProjectId,
        manuallyLinkedSourceIds.has(source.id) ? 1 : 0,
      );
      importedSourceIds.add(source.id);
      importedSourceIdByLegacyId.set(source.id, source.id);
      if (identity) {
        sourceIdByIdentity.set(identity, source.id);
      }
    }

    const projectIds = new Set(
      (db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>).map((row) => row.id),
    );
    const upsertProjectSource = db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, source_id) DO UPDATE SET
         priority = MAX(project_fold_sources.priority, excluded.priority),
         created_at = MIN(project_fold_sources.created_at, excluded.created_at)`,
    );
    const importedProjectSourceKeys = new Set<string>();
    let projectSourceCount = 0;
    let skippedOrphanProjectSourceCount = 0;
    for (const entry of snapshot.projectSources) {
      const importedSourceId = importedSourceIdByLegacyId.get(entry.sourceId);
      if (!projectIds.has(entry.projectId) || !importedSourceId) {
        skippedOrphanProjectSourceCount += 1;
        continue;
      }
      upsertProjectSource.run(entry.projectId, importedSourceId, entry.priority, entry.createdAt);
      const key = `${entry.projectId}\u0000${importedSourceId}`;
      if (!importedProjectSourceKeys.has(key)) {
        importedProjectSourceKeys.add(key);
        projectSourceCount += 1;
      }
    }

    const result: LegacyFoldSourcesImportResult = {
      imported: true,
      sourceCount: importedSourceIds.size,
      projectSourceCount,
      skippedOrphanProjectSourceCount,
    };
    db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)").run(
      LEGACY_IMPORT_MARKER,
      JSON.stringify({ completedAt: new Date().toISOString(), ...result }),
    );
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Repair direct source edges which the legacy importer created for defaults
 * owned only by agents that have since disappeared.
 *
 * The plugin identifies the orphan source IDs because it can see both the old
 * orchestration database and current project membership. This runtime-owned
 * transaction removes only the erroneous Default Project edge and manual flag
 * that predate the completed import. A source explicitly changed after cutover
 * is left untouched.
 */
export function repairLegacyOrphanFoldSourceImports(sourceIds: readonly string[]): LegacyFoldSourceOrphanRepairResult {
  const empty = {
    importFound: false,
    repairedSourceCount: 0,
    removedProjectSourceCount: 0,
    skippedModifiedSourceCount: 0,
  } satisfies LegacyFoldSourceOrphanRepairResult;
  const db = getPlayerOneDb();
  const marker = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(LEGACY_IMPORT_MARKER) as
    | { value: string }
    | undefined;
  if (!marker) {
    return empty;
  }

  let completedAt = "";
  try {
    const parsed = JSON.parse(marker.value) as { completedAt?: unknown };
    completedAt = typeof parsed.completedAt === "string" ? parsed.completedAt : "";
  } catch {
    return empty;
  }
  const completedAtMs = Date.parse(completedAt);
  if (!Number.isFinite(completedAtMs)) {
    return empty;
  }

  const ids = [...new Set(sourceIds.map((sourceId) => sourceId.trim()).filter(Boolean))];
  let repairedSourceCount = 0;
  let removedProjectSourceCount = 0;
  let skippedModifiedSourceCount = 0;
  const readSource = db.prepare("SELECT is_manual, updated_at FROM fold_sources WHERE id = ?");
  const removeImportedLinks = db.prepare(
    `DELETE FROM project_fold_sources
     WHERE source_id = ? AND project_id = ? AND created_at <= ?`,
  );
  const hasRemainingLink = db.prepare("SELECT 1 FROM project_fold_sources WHERE source_id = ? LIMIT 1");
  const demote = db.prepare("UPDATE fold_sources SET is_manual = 0, updated_at = ? WHERE id = ? AND is_manual = 1");

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sourceId of ids) {
      const row = readSource.get(sourceId) as { is_manual: number; updated_at: string } | undefined;
      if (!row || row.is_manual !== 1) {
        continue;
      }
      const updatedAtMs = Date.parse(row.updated_at);
      if (!Number.isFinite(updatedAtMs) || updatedAtMs > completedAtMs) {
        skippedModifiedSourceCount += 1;
        continue;
      }
      const removed = removeImportedLinks.run(sourceId, DEFAULT_PROJECT_ID, completedAt);
      removedProjectSourceCount += Number(removed.changes);
      if (!hasRemainingLink.get(sourceId)) {
        repairedSourceCount += Number(demote.run(new Date().toISOString(), sourceId).changes);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return {
    importFound: true,
    repairedSourceCount,
    removedProjectSourceCount,
    skippedModifiedSourceCount,
  };
}

// ---------------------------------------------------------------------------
// Availability (#700)
// ---------------------------------------------------------------------------

/**
 * The ONE writer of the three availability columns.
 *
 * A row is written only when its state or its reason actually changed, and the
 * timestamp moves only on a change of STATE, so `availability_checked_at`
 * keeps meaning "in this state since". Sources not named in `updates` are left
 * exactly as they are: a row on an endpoint the sweep could not read is not
 * evidence of anything, and inventing a state for it is how an outage would
 * turn into a deletion.
 *
 * `updated_at` is deliberately untouched. It is the row's own edit stamp and a
 * sweep is not an edit; moving it would make every catalogue-diff consumer see
 * churn on a boot where nothing about the source changed.
 */
export function setFoldSourceAvailability(
  updates: readonly FoldSourceAvailabilityUpdate[],
  now: Date = new Date(),
): { changed: string[] } {
  if (updates.length === 0) {
    return { changed: [] };
  }
  const db = getPlayerOneDb();
  const read = db.prepare("SELECT availability, availability_reason FROM fold_sources WHERE id = ?");
  const writeState = db.prepare(
    `UPDATE fold_sources
        SET availability = ?, availability_checked_at = ?, availability_reason = ?
      WHERE id = ?`,
  );
  const writeReason = db.prepare("UPDATE fold_sources SET availability_reason = ? WHERE id = ?");
  const stamp = now.toISOString();
  const changed: string[] = [];
  for (const update of updates) {
    const row = read.get(update.id) as { availability: string | null; availability_reason: string | null } | undefined;
    if (!row) {
      continue;
    }
    const current = normalizeFoldSourceAvailability(row.availability);
    if (current !== update.availability) {
      writeState.run(update.availability, stamp, update.reason, update.id);
      changed.push(update.id);
      continue;
    }
    if ((row.availability_reason ?? null) !== update.reason) {
      writeReason.run(update.reason, update.id);
    }
  }
  return { changed };
}

/**
 * Delete rows that have been `missing` for longer than `windowMs`, and their
 * project links with them (the edge table cascades on the source).
 *
 * Only `missing` is ever removed. `unreachable` means we could not ask, and
 * deleting a source because its Fold was down would be the exact failure the
 * two states exist to prevent. A `missing` row with no timestamp is left alone
 * too: without one there is no evidence of how long it has been that way.
 *
 * `protectedSourceIds` is how a row that BACKS something survives. A Memory
 * Space's or a Workspace's Fold source is that resource's binding, not a
 * standalone catalogue entry, and deleting the row would break the resource
 * rather than tidy up after it -- those are repaired through the resource
 * (`memory_system_attach_fold` and the Workspace/Fold tools), never removed
 * from underneath it.
 */
export function removeStaleMissingFoldSources(
  now: Date = new Date(),
  windowMs: number,
  /** Resolved only when there is something to remove: working out which rows
   *  back a resource reads several tables, and the common pass has no
   *  candidates at all. */
  protectedSourceIds: () => ReadonlySet<string> = () => new Set(),
): string[] {
  const cutoff = new Date(now.getTime() - windowMs).toISOString();
  const db = getPlayerOneDb();
  const rows = db
    .prepare(
      `SELECT id FROM fold_sources
        WHERE availability = 'missing'
          AND availability_checked_at IS NOT NULL
          AND availability_checked_at < ?
        ORDER BY id`,
    )
    .all(cutoff) as Array<{ id: string }>;
  if (rows.length === 0) {
    return [];
  }
  const protectedIds = protectedSourceIds();
  const removable = rows.map((row) => row.id).filter((id) => !protectedIds.has(id));
  if (removable.length === 0) {
    return [];
  }
  const remove = db.prepare("DELETE FROM fold_sources WHERE id = ?");
  for (const id of removable) {
    remove.run(id);
  }
  return removable;
}

/** Every row currently `missing` that is safe to delete, for the
 *  operator-facing removal action. Same protection as the sweep's. */
export function listMissingFoldSources(protectedSourceIds: ReadonlySet<string> = new Set()): FoldSource[] {
  const rows = getPlayerOneDb()
    .prepare(`${selectFoldSourceSql("WHERE availability = 'missing'")} ORDER BY name COLLATE NOCASE, id`)
    .all() as FoldSourceRow[];
  return rows.map(rowToFoldSource).filter((source) => !protectedSourceIds.has(source.id));
}
