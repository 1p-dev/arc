#!/usr/bin/env node

/**
 * Read-only preflight for the one-time chat Trash migration.
 *
 * This program deliberately uses node:sqlite directly. It must never import
 * product database helpers because those helpers may run migrations while a
 * database is opened.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const CLASSIFICATIONS = [
  "safe_trash",
  "stale_absent",
  "active",
  "recoverable_orphan",
  "conflict",
  "probe_error",
];

const CATALOGUE_TABLES = ["chats", "chat_index", "session_index"];
const TRASH_TABLES = ["trash_items", "trash_index"];
const ARCHIVE_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?Z$/;
const MAX_HEADER_BYTES = 64 * 1024;
const DEFAULT_AGENT_ID = "main";
const SAFE_AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const KNOWN_NON_SESSION_MIGRATION_MARKERS = new Set([".auth-single-store-migrated-v1"]);
const gatewayRequire = createRequire(new URL("../runtime/package.json", import.meta.url));

const FIELD_ALIASES = {
  key: ["sessionKey", "session_key", "entityKey", "entity_key", "key"],
  sessionId: ["sessionId", "session_id"],
  agentId: ["agentId", "agent_id"],
  deletedAt: ["deletedAt", "deleted_at", "trashedAt", "trashed_at"],
  entityType: ["entityType", "entity_type", "type"],
  parentKey: ["parentKey", "parent_key", "parentSessionKey", "parent_session_key"],
  parentRelation: ["parentRelation", "parent_relation"],
  spawnedBy: ["spawnedBy", "spawned_by"],
  childSessionKeys: ["childSessionKeys", "child_session_keys", "children"],
  sessionFile: ["sessionFile", "session_file"],
  dataJson: ["dataJson", "data_json"],
  snapshotJson: ["snapshotJson", "snapshot_json", "snapshot"],
};

function usage() {
  return [
    "Usage: node scripts/trash-migration-dry-run.mjs [options]",
    "",
    "Options:",
    "  --state-dir <path>          Player One state directory",
    "  --config <path>             Override Player One config path",
    "  --sessions-db <path>        Override sessions.db",
    "  --player-one-db <path>            Override 1p.db",
    "  --orchestration-db <path>   Override legacy orchestration.db",
    "  --include-items              Include hashed item diagnostics",
    "  --pretty                     Pretty-print JSON",
    "  --help                       Show this help",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { includeItems: false, pretty: false };
  const valueFlags = new Map([
    ["--state-dir", "stateDir"],
    ["--config", "configPath"],
    ["--sessions-db", "sessionsDb"],
    ["--player-one-db", "playerOneDb"],
    ["--orchestration-db", "orchestrationDb"],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--include-items") {
      options.includeItems = true;
      continue;
    }
    if (argument === "--pretty") {
      options.pretty = true;
      continue;
    }
    if (argument === "--help") {
      options.help = true;
      continue;
    }
    const property = valueFlags.get(argument);
    if (!property) throw new Error("invalid_arguments");
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("invalid_arguments");
    options[property] = value;
    index += 1;
  }

  return options;
}

function resolvePaths(options) {
  const resolveSuppliedPath = (value) => path.resolve(expandHome(String(value)));
  const homeDirectory = effectiveHomeDirectory();
  const defaultStateCandidates = [
    path.join(homeDirectory, ".1p"),
    path.join(homeDirectory, ".clawdbot"),
    path.join(homeDirectory, ".moldbot"),
  ];
  const defaultStateDir =
    defaultStateCandidates.find((candidate) => {
      try {
        return fs.statSync(candidate).isDirectory();
      } catch {
        return false;
      }
    }) ?? defaultStateCandidates[0];
  const stateDir = options.stateDir
    ? resolveSuppliedPath(options.stateDir)
    : process.env.PLAYER_ONE_STATE_DIR
      ? resolveSuppliedPath(process.env.PLAYER_ONE_STATE_DIR)
      : process.env.PLAYER_ONE_STATE_DIR
        ? resolveSuppliedPath(process.env.PLAYER_ONE_STATE_DIR)
        : defaultStateDir;
  const explicitConfigPath = options.configPath ?? process.env.PLAYER_ONE_CONFIG_PATH;
  const configCandidates = (
    explicitConfigPath
      ? [explicitConfigPath]
      : [
          path.join(stateDir, "1p.json"),
          path.join(stateDir, "clawdbot.json"),
          path.join(stateDir, "moldbot.json"),
        ]
  )
    .filter(Boolean)
    .map(resolveSuppliedPath);
  const configPath =
    configCandidates.find((candidate) => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    }) ?? configCandidates[0];
  return {
    stateDir,
    configPath,
    configExplicit: Boolean(explicitConfigPath),
    sessionsDb: options.sessionsDb
      ? resolveSuppliedPath(options.sessionsDb)
      : path.join(stateDir, "sessions.db"),
    playerOneDb: options.playerOneDb ? resolveSuppliedPath(options.playerOneDb) : path.join(stateDir, "1p.db"),
    orchestrationDb: options.orchestrationDb
      ? resolveSuppliedPath(options.orchestrationDb)
      : path.join(stateDir, "jobs", "orchestration.db"),
  };
}

function normaliseAgentId(value) {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return DEFAULT_AGENT_ID;
  if (SAFE_AGENT_ID.test(trimmed)) return trimmed.toLowerCase();
  return (
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+/, "")
      .replace(/-+$/, "")
      .slice(0, 64) || DEFAULT_AGENT_ID
  );
}

function canonicalAgentId(sessionKey) {
  const raw = nonEmptyString(sessionKey)?.toLowerCase();
  if (!raw) return null;
  const parts = raw.split(":").filter(Boolean);
  if (parts.length < 3 || parts[0] !== "agent" || !parts[1]) return null;
  return normaliseAgentId(parts[1]);
}

function effectiveHomeDirectory() {
  const configured =
    process.env.PLAYER_ONE_HOME ?? process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
  if (configured === "~") return path.resolve(os.homedir());
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return path.resolve(os.homedir(), configured.slice(2));
  }
  return path.resolve(configured);
}

function expandHome(candidate) {
  if (candidate === "~") return effectiveHomeDirectory();
  if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    return path.join(effectiveHomeDirectory(), candidate.slice(2));
  }
  return candidate;
}

function substituteEnvironment(candidate, globalProbeReasons) {
  let missing = false;
  const substituted = candidate.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/gi, (_match, name) => {
    const value = process.env[name];
    if (value === undefined) {
      missing = true;
      return "";
    }
    return value;
  });
  if (missing) globalProbeReasons.add("config_environment_missing");
  return missing ? null : substituted;
}

function containsInclude(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsInclude);
  if (Object.hasOwn(value, "$include")) return true;
  return Object.values(value).some(containsInclude);
}

function parseConfigText(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    const json5 = gatewayRequire("json5");
    return json5.parse(raw);
  }
}

function readConfig(configPath, globalProbeReasons, required = false) {
  const source = { present: false, readable: false, recognizedTables: [], rows: 0 };
  if (!configPath) {
    if (required) globalProbeReasons.add("config_missing");
    return { config: {}, source };
  }
  try {
    const stat = fs.statSync(configPath);
    source.present = true;
    if (!stat.isFile()) {
      globalProbeReasons.add("config_not_file");
      return { config: {}, source };
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (required) globalProbeReasons.add("config_missing");
      return { config: {}, source };
    }
    globalProbeReasons.add("config_stat_failed");
    return { config: {}, source };
  }
  try {
    const parsed = parseConfigText(fs.readFileSync(configPath, "utf8"));
    source.readable = true;
    source.rows = 1;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      globalProbeReasons.add("config_shape_invalid");
      return { config: {}, source };
    }
    if (containsInclude(parsed)) {
      globalProbeReasons.add("config_includes_unresolved");
      return { config: {}, source };
    }
    return { config: parsed, source };
  } catch {
    globalProbeReasons.add("config_read_failed");
    return { config: {}, source };
  }
}

function configuredAgentIds(config, globalProbeReasons) {
  if (config?.agents?.list != null && !Array.isArray(config.agents.list)) {
    globalProbeReasons.add("config_agents_invalid");
  }
  const entries = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  const ids = [];
  for (const entry of entries) {
    const id = nonEmptyString(entry?.id);
    if (!id) {
      globalProbeReasons.add("config_agent_id_invalid");
      continue;
    }
    ids.push(normaliseAgentId(id));
  }
  return [...new Set(ids.length > 0 ? ids : [DEFAULT_AGENT_ID])];
}

function resolveLogicalStorePath(config, stateDir, agentId, globalProbeReasons) {
  if (config?.session?.store != null && typeof config.session.store !== "string") {
    globalProbeReasons.add("config_session_store_invalid");
  }
  const template = nonEmptyString(config?.session?.store);
  if (!template) {
    return path.join(stateDir, "agents", normaliseAgentId(agentId), "sessions", "sessions.json");
  }
  const expanded = substituteEnvironment(
    template.replaceAll("{agentId}", normaliseAgentId(agentId)),
    globalProbeReasons,
  );
  if (expanded === null) {
    return path.join(stateDir, "agents", normaliseAgentId(agentId), "sessions", "sessions.json");
  }
  return path.resolve(expandHome(expanded));
}

function sessionStoreNamespace(storePath) {
  const normalised = storePath.replaceAll("\\", "/");
  const match = /\/agents\/([^/]+)\/sessions\//.exec(normalised);
  return match?.[1] ?? path.dirname(path.resolve(storePath));
}

function normaliseName(value) {
  return String(value).replaceAll("_", "").toLowerCase();
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function parseJsonObject(value) {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseStringArray(value) {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(candidate)) return [];
  return [...new Set(candidate.map(nonEmptyString).filter(Boolean))];
}

function metadataViews(object) {
  if (!object) return [];
  const views = [object];
  for (const property of ["session", "entry", "chat", "runtime", "snapshot", "data"]) {
    const nested = parseJsonObject(object[property]);
    if (nested) views.push(nested);
  }
  return views;
}

function firstMetadataString(object, names) {
  for (const view of metadataViews(object)) {
    for (const name of names) {
      const value = nonEmptyString(view[name]);
      if (value) return value;
    }
  }
  return null;
}

function metadataChildren(object) {
  const children = new Set();
  for (const view of metadataViews(object)) {
    for (const name of FIELD_ALIASES.childSessionKeys) {
      for (const child of parseStringArray(view[name])) children.add(child);
    }
  }
  return children;
}

function redact(value) {
  return crypto
    .createHash("sha256")
    .update(`trash-migration-dry-run\0${value}`)
    .digest("hex")
    .slice(0, 20);
}

function makeCandidate(key, origin = "key") {
  return {
    key,
    origin,
    sessionIds: new Set(),
    agentIds: new Set(),
    sessionFiles: new Set(),
    runtimeRows: 0,
    legacyRows: 0,
    playerOneRows: 0,
    tombstones: 0,
    trashRows: 0,
    deletedArchives: 0,
    resetArchives: 0,
    currentResetArchives: 0,
    resetPredecessors: new Set(),
    currentHeaderTimestamps: new Set(),
    liveTranscripts: 0,
    malformedArchives: 0,
    invalidHeaders: 0,
    probeReasons: new Set(),
    conflictReasons: new Set(),
    reasons: new Set(),
    forwardChildren: new Set(),
    backwardParents: new Set(),
    trashParents: new Set(),
    classification: null,
    baseClassification: null,
  };
}

function addString(set, value) {
  const string = nonEmptyString(value);
  if (string) set.add(string);
}

function candidateFor(candidates, key, origin = "key") {
  const normalised = nonEmptyString(key);
  if (!normalised) return null;
  let candidate = candidates.get(normalised);
  if (!candidate) {
    candidate = makeCandidate(normalised, origin);
    candidates.set(normalised, candidate);
  }
  return candidate;
}

function listTables(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
}

function tableColumns(db, table) {
  return db
    .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
    .all()
    .map((row) => String(row.name));
}

function semanticProjection(db, table, fields) {
  const columns = tableColumns(db, table);
  const byNormalised = new Map(columns.map((column) => [normaliseName(column), column]));
  const selected = [];
  for (const field of fields) {
    const aliases = FIELD_ALIASES[field] ?? [field];
    const column = aliases.map((alias) => byNormalised.get(normaliseName(alias))).find(Boolean);
    if (column) selected.push(`${quoteIdentifier(column)} AS ${quoteIdentifier(field)}`);
  }
  return selected;
}

function readSemanticRows(db, table, fields) {
  const projection = semanticProjection(db, table, fields);
  if (!projection.some((entry) => entry.endsWith(' AS "key"'))) return [];
  return db.prepare(`SELECT ${projection.join(", ")} FROM ${quoteIdentifier(table)}`).all();
}

function openReadOnlyDatabase(filePath, label, globalProbeReasons) {
  const source = { present: false, readable: false, recognizedTables: [], rows: 0 };
  try {
    const stat = fs.statSync(filePath);
    source.present = true;
    if (!stat.isFile()) {
      globalProbeReasons.add(`${label}_not_file`);
      return { db: null, source };
    }
  } catch (error) {
    if (error?.code === "ENOENT") return { db: null, source };
    globalProbeReasons.add(`${label}_stat_failed`);
    return { db: null, source };
  }

  try {
    const db = new DatabaseSync(filePath, { readOnly: true, timeout: 5_000 });
    source.readable = true;
    return { db, source };
  } catch {
    globalProbeReasons.add(`${label}_open_failed`);
    return { db: null, source };
  }
}

function isValidMigrationMarker(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function inspectRuntimeMigrationMarkers(db, source, runtimeInspection, globalProbeReasons) {
  let rows;
  try {
    rows = db
      .prepare(
        `SELECT key, value_json
         FROM sessions_meta
         WHERE key GLOB 'migrated_from_json:*'
         ORDER BY key ASC`,
      )
      .all();
  } catch {
    globalProbeReasons.add("sessions_meta_read_failed");
    return;
  }

  for (const row of rows) {
    const key = nonEmptyString(row.key);
    const namespace = key?.startsWith("migrated_from_json:")
      ? nonEmptyString(key.slice("migrated_from_json:".length))
      : null;
    if (!namespace) {
      globalProbeReasons.add("unmapped_migration_marker");
      continue;
    }
    let state = "invalid";
    try {
      state = isValidMigrationMarker(JSON.parse(String(row.value_json))) ? "valid" : "invalid";
    } catch {
      state = "invalid";
    }
    const previous = runtimeInspection.markers.get(namespace);
    runtimeInspection.markers.set(namespace, previous === undefined ? state : "invalid");
  }
  runtimeInspection.markerProbeComplete = true;
  source.recognizedTables.push("sessions_meta");
}

function ingestRuntimeDb(db, source, candidates, totals, runtimeInspection, globalProbeReasons) {
  let tables;
  try {
    tables = listTables(db);
  } catch {
    globalProbeReasons.add("sessions_db_schema_failed");
    return;
  }
  if (!tables.includes("sessions")) {
    globalProbeReasons.add("sessions_table_missing");
    return;
  }
  if (!tables.includes("sessions_meta")) {
    globalProbeReasons.add("sessions_meta_table_missing");
  } else {
    inspectRuntimeMigrationMarkers(db, source, runtimeInspection, globalProbeReasons);
  }
  source.recognizedTables.push("sessions");
  let rows;
  try {
    rows = readSemanticRows(db, "sessions", ["key", "agentId", "dataJson"]);
  } catch {
    globalProbeReasons.add("sessions_table_read_failed");
    return;
  }
  runtimeInspection.namespaceProbeComplete = true;
  for (const row of rows) {
    const runtimeNamespace = nonEmptyString(row.agentId);
    if (runtimeNamespace) {
      runtimeInspection.namespaceRows.set(
        runtimeNamespace,
        (runtimeInspection.namespaceRows.get(runtimeNamespace) ?? 0) + 1,
      );
    } else {
      globalProbeReasons.add("runtime_namespace_missing");
    }
    const candidate = candidateFor(candidates, row.key);
    if (!candidate) continue;
    candidate.runtimeRows += 1;
    totals.runtimeRows += 1;
    source.rows += 1;
    const keyAgentId = canonicalAgentId(row.key);
    if (keyAgentId) {
      candidate.agentIds.add(keyAgentId);
    } else if (SAFE_AGENT_ID.test(nonEmptyString(row.agentId) ?? "")) {
      candidate.agentIds.add(normaliseAgentId(row.agentId));
    } else {
      candidate.probeReasons.add("runtime_agent_namespace_unresolved");
    }
    const entry = parseJsonObject(row.dataJson);
    if (!entry) {
      candidate.conflictReasons.add("runtime_json_invalid");
      continue;
    }
    addString(candidate.sessionIds, firstMetadataString(entry, FIELD_ALIASES.sessionId));
    if (!keyAgentId) {
      addString(candidate.agentIds, firstMetadataString(entry, FIELD_ALIASES.agentId));
    }
    addString(candidate.sessionFiles, firstMetadataString(entry, FIELD_ALIASES.sessionFile));
    const spawnedBy = firstMetadataString(entry, FIELD_ALIASES.spawnedBy);
    const parentSessionKey = firstMetadataString(entry, ["parentSessionKey", "parent_session_key"]);
    if (spawnedBy && parentSessionKey && spawnedBy !== parentSessionKey) {
      candidate.conflictReasons.add("runtime_parent_disagreement");
    }
    addString(candidate.backwardParents, spawnedBy ?? parentSessionKey);
    for (const child of metadataChildren(entry)) candidate.forwardChildren.add(child);
  }
  source.recognizedTables.sort();
}

function ingestCatalogueTable(db, table, sourceKind, source, candidates, totals) {
  const rows = readSemanticRows(db, table, [
    "key",
    "sessionId",
    "agentId",
    "deletedAt",
    "parentKey",
    "spawnedBy",
    "childSessionKeys",
    "dataJson",
  ]);
  for (const row of rows) {
    const candidate = candidateFor(candidates, row.key);
    if (!candidate) continue;
    if (sourceKind === "legacy") {
      candidate.legacyRows += 1;
      totals.legacyCatalogueRows += 1;
    } else {
      candidate.playerOneRows += 1;
      totals.playerOneCatalogueRows += 1;
    }
    source.rows += 1;
    addString(candidate.sessionIds, row.sessionId);
    addString(candidate.agentIds, row.agentId);
    if (nonEmptyString(row.deletedAt)) {
      candidate.tombstones += 1;
      totals.legacyTombstones += 1;
    }
    const embedded = parseJsonObject(row.dataJson);
    if (row.dataJson != null && !embedded) candidate.conflictReasons.add("catalogue_json_invalid");
    addString(candidate.sessionIds, firstMetadataString(embedded, FIELD_ALIASES.sessionId));
    addString(candidate.agentIds, firstMetadataString(embedded, FIELD_ALIASES.agentId));
    const parent =
      nonEmptyString(row.spawnedBy) ??
      nonEmptyString(row.parentKey) ??
      firstMetadataString(embedded, [
        ...FIELD_ALIASES.spawnedBy,
        "parentSessionKey",
        "parent_session_key",
      ]);
    addString(candidate.backwardParents, parent);
    for (const child of parseStringArray(row.childSessionKeys))
      candidate.forwardChildren.add(child);
    for (const child of metadataChildren(embedded)) candidate.forwardChildren.add(child);
  }
}

function ingestTrashTable(db, table, source, candidates, totals) {
  const rows = readSemanticRows(db, table, [
    "key",
    "entityType",
    "deletedAt",
    "parentKey",
    "parentRelation",
    "sessionId",
    "agentId",
    "snapshotJson",
  ]);
  for (const row of rows) {
    const entityType = nonEmptyString(row.entityType);
    if (entityType && entityType !== "chat") continue;
    const candidate = candidateFor(candidates, row.key);
    if (!candidate) continue;
    candidate.trashRows += 1;
    totals.existingTrash += 1;
    source.rows += 1;
    addString(candidate.sessionIds, row.sessionId);
    addString(candidate.agentIds, row.agentId);
    addString(candidate.trashParents, row.parentKey);
    const snapshot = parseJsonObject(row.snapshotJson);
    if (row.snapshotJson != null && !snapshot)
      candidate.conflictReasons.add("trash_snapshot_invalid");
    addString(candidate.sessionIds, firstMetadataString(snapshot, FIELD_ALIASES.sessionId));
    addString(candidate.agentIds, firstMetadataString(snapshot, FIELD_ALIASES.agentId));
    const snapshotParent = firstMetadataString(snapshot, [
      ...FIELD_ALIASES.spawnedBy,
      "parentSessionKey",
      "parent_session_key",
      "parentKey",
      "parent_key",
    ]);
    addString(candidate.trashParents, snapshotParent);
    for (const child of metadataChildren(snapshot)) candidate.forwardChildren.add(child);
  }
}

function ingestCatalogueDb(db, label, source, candidates, totals, globalProbeReasons) {
  let tables;
  try {
    tables = listTables(db);
  } catch {
    globalProbeReasons.add(`${label}_schema_failed`);
    return;
  }

  for (const table of CATALOGUE_TABLES) {
    if (!tables.includes(table)) continue;
    try {
      const projection = semanticProjection(db, table, ["key"]);
      if (projection.length === 0) continue;
      source.recognizedTables.push(table);
      ingestCatalogueTable(
        db,
        table,
        label === "orchestration_db" ? "legacy" : "easy",
        source,
        candidates,
        totals,
      );
    } catch {
      globalProbeReasons.add(`${label}_${table}_read_failed`);
    }
  }

  for (const table of TRASH_TABLES) {
    if (!tables.includes(table)) continue;
    try {
      const projection = semanticProjection(db, table, ["key"]);
      if (projection.length === 0) continue;
      source.recognizedTables.push(table);
      ingestTrashTable(db, table, source, candidates, totals);
    } catch {
      globalProbeReasons.add(`${label}_${table}_read_failed`);
    }
  }
  source.recognizedTables.sort();
}

function firstLineHeader(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(MAX_HEADER_BYTES);
    const bytes = fs.readSync(handle, buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, bytes);
    const newline = content.indexOf(0x0a);
    if (newline < 0 && bytes === MAX_HEADER_BYTES) return { status: "invalid" };
    const line = content
      .subarray(0, newline < 0 ? bytes : newline)
      .toString("utf8")
      .replace(/\r$/, "");
    const parsed = JSON.parse(line);
    const id = nonEmptyString(parsed?.id);
    const timestamp = nonEmptyString(parsed?.timestamp);
    const timestampMs = timestamp ? Date.parse(timestamp) : Number.NaN;
    if (parsed?.type !== "session" || !id || !Number.isFinite(timestampMs)) {
      return { status: "invalid" };
    }
    return { status: "valid", id, timestamp, timestampMs };
  } catch {
    return { status: "probe_error" };
  } finally {
    if (handle !== undefined) {
      try {
        fs.closeSync(handle);
      } catch {
        // The read result already records any meaningful uncertainty.
      }
    }
  }
}

function parseArchiveStamp(raw) {
  if (!ARCHIVE_STAMP.test(raw)) return null;
  const [datePart, timePart] = raw.split("T");
  if (!datePart || !timePart) return null;
  const timestamp = Date.parse(`${datePart}T${timePart.replaceAll("-", ":")}`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function parseTranscriptName(name) {
  const live = /^(.+)\.jsonl$/.exec(name);
  if (live) {
    return { sessionId: live[1], kind: "live", malformed: false, archiveTimestampMs: null };
  }
  const archive = /^(.+)\.jsonl\.(deleted|reset)\.(.+)$/.exec(name);
  if (!archive) return null;
  const archiveTimestampMs = parseArchiveStamp(archive[3]);
  return {
    sessionId: archive[1],
    kind: archive[2],
    malformed: archiveTimestampMs === null,
    archiveTimestampMs,
  };
}

function buildSessionLookup(candidates) {
  const exact = new Map();
  const bySession = new Map();
  for (const candidate of candidates.values()) {
    for (const sessionId of candidate.sessionIds) {
      const globalSet = bySession.get(sessionId) ?? new Set();
      globalSet.add(candidate);
      bySession.set(sessionId, globalSet);
      for (const agentId of candidate.agentIds) {
        const key = `${agentId}\0${sessionId}`;
        const exactSet = exact.get(key) ?? new Set();
        exactSet.add(candidate);
        exact.set(key, exactSet);
      }
    }
  }
  return { exact, bySession };
}

function transcriptCandidates(candidates, lookup, agentIds, sessionId) {
  const exactMatches = new Set();
  for (const agentId of agentIds) {
    for (const candidate of lookup.exact.get(`${agentId}\0${sessionId}`) ?? []) {
      exactMatches.add(candidate);
    }
  }
  if (exactMatches.size > 0) return [...exactMatches];
  const global = lookup.bySession.get(sessionId);
  if (global?.size) return [...global];
  const sortedAgents = [...agentIds].sort();
  const owner = sortedAgents.length === 1 ? sortedAgents[0] : "unresolved";
  const syntheticKey = `transcript\0${owner}\0${sessionId}`;
  const candidate = candidateFor(candidates, syntheticKey, "transcript");
  if (sortedAgents.length === 1) candidate.agentIds.add(sortedAgents[0]);
  else candidate.probeReasons.add("shared_store_agent_unresolved");
  return [candidate];
}

function recordCurrentVariant(candidate, evidence, totals) {
  const { parsedName, header } = evidence;
  addString(candidate.sessionIds, parsedName.sessionId);
  if (evidence.agentIds.size === 1) addString(candidate.agentIds, [...evidence.agentIds][0]);
  if (parsedName.malformed) {
    candidate.malformedArchives += 1;
    candidate.conflictReasons.add("archive_name_invalid");
    totals.transcriptVariants.malformed += 1;
  }
  if (evidence.probeReason) {
    candidate.probeReasons.add(evidence.probeReason);
  } else if (header.status === "probe_error") {
    candidate.probeReasons.add("transcript_header_read_failed");
  } else if (header.status === "invalid" || header.id !== parsedName.sessionId) {
    candidate.invalidHeaders += 1;
    candidate.conflictReasons.add(
      header.status === "invalid" ? "transcript_header_invalid" : "transcript_header_mismatch",
    );
  } else {
    candidate.currentHeaderTimestamps.add(header.timestampMs);
  }
  if (parsedName.kind === "live") {
    candidate.liveTranscripts += 1;
    totals.transcriptVariants.live += 1;
  } else if (parsedName.kind === "deleted") {
    candidate.deletedArchives += 1;
    totals.transcriptVariants.deleted += 1;
  }
}

function scanTranscriptDirectory(
  directory,
  agentIds,
  candidates,
  lookup,
  totals,
  globalProbeReasons,
  resetEvidence,
) {
  try {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink()) {
      globalProbeReasons.add("transcript_directory_symlink");
      return;
    }
    if (!stat.isDirectory()) {
      globalProbeReasons.add("transcript_directory_not_directory");
      return;
    }
  } catch (error) {
    if (error?.code === "ENOENT") return;
    globalProbeReasons.add("transcript_directory_stat_failed");
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    globalProbeReasons.add("transcript_directory_read_failed");
    return;
  }
  totals.transcriptDirectoriesScanned += 1;

  for (const entry of entries) {
    const parsedName = parseTranscriptName(entry.name);
    if (!parsedName) continue;
    const evidence = {
      parsedName,
      agentIds: new Set(agentIds),
      header: { status: "probe_error" },
      probeReason: null,
    };
    if (entry.isSymbolicLink()) {
      evidence.probeReason = "transcript_file_symlink";
      if (parsedName.kind === "reset") {
        resetEvidence.push(evidence);
      } else {
        const matches = transcriptCandidates(candidates, lookup, agentIds, parsedName.sessionId);
        for (const candidate of matches) candidate.probeReasons.add(evidence.probeReason);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    evidence.header = firstLineHeader(path.join(directory, entry.name));
    if (parsedName.kind === "reset") {
      totals.transcriptVariants.reset += 1;
      if (parsedName.malformed) totals.transcriptVariants.malformed += 1;
      resetEvidence.push(evidence);
      continue;
    }
    const matches = transcriptCandidates(candidates, lookup, agentIds, parsedName.sessionId);
    if (matches.length > 1) {
      for (const candidate of matches) candidate.conflictReasons.add("session_id_shared");
    }
    for (const candidate of matches) {
      recordCurrentVariant(candidate, evidence, totals);
    }
  }
}

function addTranscriptPlan(plans, directory, agentIds) {
  const resolved = path.resolve(directory);
  const plan = plans.get(resolved) ?? { directory: resolved, agentIds: new Set() };
  for (const agentId of agentIds) plan.agentIds.add(normaliseAgentId(agentId));
  plans.set(resolved, plan);
}

function discoverAgentDirectories(stateDir, globalProbeReasons) {
  const discovered = new Map();
  const agentsDir = path.join(stateDir, "agents");
  let agents = [];
  try {
    agents = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") globalProbeReasons.add("agents_directory_read_failed");
  }
  for (const agent of agents) {
    if (agent.isSymbolicLink()) {
      globalProbeReasons.add("agent_directory_symlink");
      continue;
    }
    if (!agent.isDirectory()) continue;
    const agentId = normaliseAgentId(agent.name);
    if (agentId === DEFAULT_AGENT_ID && agent.name.trim().toLowerCase() !== DEFAULT_AGENT_ID) {
      globalProbeReasons.add("agent_directory_name_invalid");
      continue;
    }
    discovered.set(agentId, path.join(agentsDir, agent.name, "sessions"));
  }
  return discovered;
}

function isCanonicalAgentNamespace(namespace) {
  return (
    namespace === namespace.toLowerCase() &&
    SAFE_AGENT_ID.test(namespace) &&
    normaliseAgentId(namespace) === namespace
  );
}

function comparableStorePath(storePath) {
  const resolved = path.resolve(storePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function discoverSessionStores(
  config,
  stateDir,
  candidates,
  runtimeInspection,
  globalProbeReasons,
) {
  const discoveredDirectories = discoverAgentDirectories(stateDir, globalProbeReasons);
  const agentIds = new Set(configuredAgentIds(config, globalProbeReasons));
  for (const agentId of discoveredDirectories.keys()) agentIds.add(agentId);
  for (const candidate of candidates.values()) {
    const keyAgentId = canonicalAgentId(candidate.key);
    if (keyAgentId) agentIds.add(keyAgentId);
    for (const agentId of candidate.agentIds) {
      if (SAFE_AGENT_ID.test(agentId)) agentIds.add(normaliseAgentId(agentId));
    }
  }
  const targets = [...agentIds].sort().map((agentId) => {
    const storePath = resolveLogicalStorePath(config, stateDir, agentId, globalProbeReasons);
    return { agentId, storePath, namespace: sessionStoreNamespace(storePath) };
  });
  const representedNamespaces = new Set(targets.map((target) => target.namespace));
  const persistedNamespaces = new Map();
  for (const namespace of runtimeInspection.namespaceRows.keys()) {
    persistedNamespaces.set(namespace, "unmapped_db_namespace");
  }
  for (const namespace of runtimeInspection.markers.keys()) {
    if (
      KNOWN_NON_SESSION_MIGRATION_MARKERS.has(namespace) &&
      !runtimeInspection.namespaceRows.has(namespace)
    ) {
      continue;
    }
    if (!persistedNamespaces.has(namespace)) {
      persistedNamespaces.set(namespace, "unmapped_migration_marker");
    }
  }
  for (const [namespace, issue] of persistedNamespaces) {
    if (representedNamespaces.has(namespace)) continue;
    if (!isCanonicalAgentNamespace(namespace)) {
      globalProbeReasons.add(issue);
      continue;
    }
    const storePath = resolveLogicalStorePath(config, stateDir, namespace, globalProbeReasons);
    const resolvedNamespace = sessionStoreNamespace(storePath);
    if (resolvedNamespace !== namespace) {
      globalProbeReasons.add(issue);
      continue;
    }
    targets.push({ agentId: namespace, storePath, namespace });
    representedNamespaces.add(namespace);
  }
  targets.sort((left, right) =>
    `${left.agentId}\0${left.storePath}`.localeCompare(`${right.agentId}\0${right.storePath}`),
  );

  const pathsByNamespace = new Map();
  for (const target of targets) {
    const paths = pathsByNamespace.get(target.namespace) ?? new Set();
    paths.add(comparableStorePath(target.storePath));
    pathsByNamespace.set(target.namespace, paths);
  }
  if ([...pathsByNamespace.values()].some((paths) => paths.size > 1)) {
    globalProbeReasons.add("namespace_target_collision");
  }
  return { targets, discoveredDirectories };
}

function inspectLegacyStorePath(filePath, issues) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      issues.add("store_path_unreadable");
      return false;
    }
    return true;
  } catch (error) {
    if (error?.code !== "ENOENT") issues.add("store_path_unreadable");
    return false;
  }
}

function legacySource(live, backup) {
  if (live && backup) return "both";
  if (live) return "sessions_json";
  if (backup) return "premigration_backup";
  return "none";
}

function inspectSessionStoreMigrations(discovery, runtimeInspection, globalProbeReasons) {
  const diagnosticsByStore = new Map();
  for (const target of discovery.targets) {
    const comparablePath = comparableStorePath(target.storePath);
    const id = `${target.namespace}\0${comparablePath}`;
    const existing = diagnosticsByStore.get(id);
    if (existing) {
      existing.agentCount += 1;
      continue;
    }
    const issues = new Set();
    const live = inspectLegacyStorePath(target.storePath, issues);
    const backup = inspectLegacyStorePath(`${target.storePath}.premigration.bak`, issues);
    const source = legacySource(live, backup);
    const marker =
      runtimeInspection.markers.get(target.namespace) ??
      (runtimeInspection.markerProbeComplete ? "absent" : "unknown");
    const namespaceRows = runtimeInspection.namespaceProbeComplete
      ? (runtimeInspection.namespaceRows.get(target.namespace) ?? 0)
      : null;

    if (marker === "invalid") {
      issues.add("invalid_migration_marker");
    } else if (marker === "absent") {
      if (source === "both") {
        issues.add("legacy_sources_conflict");
      } else if (source === "premigration_backup") {
        issues.add("backup_without_marker");
      } else if (source === "sessions_json" && namespaceRows !== null && namespaceRows > 0) {
        issues.add("unreconciled_session_store_sources");
      } else if (source === "sessions_json" && namespaceRows !== null) {
        issues.add("session_store_migration_pending");
      }
    }
    if (globalProbeReasons.has("namespace_target_collision")) {
      const collidingPaths = new Set(
        discovery.targets
          .filter((candidate) => candidate.namespace === target.namespace)
          .map((candidate) => comparableStorePath(candidate.storePath)),
      );
      if (collidingPaths.size > 1) issues.add("namespace_target_collision");
    }
    diagnosticsByStore.set(id, {
      idHash: redact(`session-store\0${id}`),
      agentCount: 1,
      namespaceRows,
      migrationMarker: marker,
      legacySource: source,
      issues,
    });
  }

  const diagnostics = [...diagnosticsByStore.values()]
    .map((diagnostic) => ({ ...diagnostic, issues: [...diagnostic.issues].sort() }))
    .sort((left, right) => left.idHash.localeCompare(right.idHash));
  const issues = new Set(diagnostics.flatMap((diagnostic) => diagnostic.issues));
  for (const issue of globalProbeReasons) {
    if (
      issue.startsWith("sessions_") ||
      issue === "runtime_namespace_missing" ||
      issue === "namespace_target_collision" ||
      issue === "unmapped_db_namespace" ||
      issue === "unmapped_migration_marker"
    ) {
      issues.add(issue);
    }
  }
  for (const issue of issues) globalProbeReasons.add(issue);
  return { complete: issues.size === 0, issues: [...issues].sort(), targets: diagnostics };
}

function isWithin(candidate, root) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function buildTranscriptPlans(discovery, stateDir, candidates) {
  const plans = new Map();
  const targetsByAgent = new Map();
  for (const target of discovery.targets) {
    const targets = targetsByAgent.get(target.agentId) ?? [];
    targets.push(target);
    targetsByAgent.set(target.agentId, targets);
    addTranscriptPlan(plans, path.dirname(target.storePath), [target.agentId]);
    addTranscriptPlan(plans, path.join(stateDir, "agents", target.agentId, "sessions"), [
      target.agentId,
    ]);
  }
  for (const [agentId, sessionsDir] of discovery.discoveredDirectories) {
    addTranscriptPlan(plans, sessionsDir, [agentId]);
  }
  addTranscriptPlan(plans, path.join(stateDir, "sessions"), [DEFAULT_AGENT_ID]);
  if (process.env.PLAYER_ONE_HOME || path.basename(stateDir) === ".1p") {
    addTranscriptPlan(plans, path.join(effectiveHomeDirectory(), ".1p", "sessions"), [
      DEFAULT_AGENT_ID,
    ]);
  }

  for (const candidate of candidates.values()) {
    const candidateAgents =
      candidate.agentIds.size > 0
        ? [...candidate.agentIds]
        : [canonicalAgentId(candidate.key) ?? DEFAULT_AGENT_ID];
    for (const sessionFile of candidate.sessionFiles) {
      let accepted = false;
      for (const agentId of candidateAgents) {
        const safeRoots = new Set(
          [
            ...(targetsByAgent.get(agentId) ?? []).map((target) => path.dirname(target.storePath)),
            path.join(stateDir, "agents", agentId, "sessions"),
            discovery.discoveredDirectories.get(agentId),
          ]
            .filter(Boolean)
            .map((root) => path.resolve(root)),
        );
        for (const storeDirectory of safeRoots) {
          const resolvedFile = path.isAbsolute(sessionFile)
            ? path.resolve(sessionFile)
            : path.resolve(storeDirectory, sessionFile);
          if (!isWithin(resolvedFile, storeDirectory)) continue;
          addTranscriptPlan(plans, path.dirname(resolvedFile), [agentId]);
          accepted = true;
        }
      }
      if (!accepted) candidate.probeReasons.add("session_file_outside_discovered_store");
    }
  }
  return plans;
}

function evidenceMatchesCandidateAgents(evidence, candidate) {
  if (evidence.agentIds.size === 0 || candidate.agentIds.size === 0) return true;
  return [...evidence.agentIds].some((agentId) => candidate.agentIds.has(agentId));
}

function recordResetEvidence(candidate, evidence, { predecessor }) {
  candidate.resetArchives += 1;
  if (!predecessor) candidate.currentResetArchives += 1;
  if (evidence.parsedName.malformed) {
    candidate.malformedArchives += 1;
    candidate.conflictReasons.add("archive_name_invalid");
  }
  if (evidence.probeReason) {
    candidate.probeReasons.add(evidence.probeReason);
    return null;
  }
  const { header, parsedName } = evidence;
  if (header.status === "probe_error") {
    candidate.probeReasons.add("transcript_header_read_failed");
    return null;
  }
  if (header.status === "invalid" || header.id !== parsedName.sessionId) {
    candidate.invalidHeaders += 1;
    candidate.conflictReasons.add(
      header.status === "invalid" ? "transcript_header_invalid" : "transcript_header_mismatch",
    );
    return null;
  }
  return header;
}

function attachResetLineage(candidates, lookup, resetEvidence) {
  const successors = new Map();
  const addSuccessor = (timestampMs, candidate) => {
    const matches = successors.get(timestampMs) ?? new Set();
    matches.add(candidate);
    successors.set(timestampMs, matches);
  };
  for (const candidate of candidates.values()) {
    for (const timestampMs of candidate.currentHeaderTimestamps) {
      addSuccessor(timestampMs, candidate);
    }
  }

  const remaining = new Set(resetEvidence.map((_evidence, index) => index));
  let progressed = true;
  while (progressed) {
    progressed = false;
    const groups = new Map();
    for (const index of remaining) {
      const evidence = resetEvidence[index];
      const timestampMs = evidence.parsedName.archiveTimestampMs;
      if (timestampMs === null || !successors.has(timestampMs)) continue;
      const values = groups.get(timestampMs) ?? [];
      values.push(index);
      groups.set(timestampMs, values);
    }
    for (const [timestampMs, indexes] of groups) {
      const successorsAtTimestamp = [...(successors.get(timestampMs) ?? [])];
      const assigned = new Map();
      for (const index of indexes) {
        const evidence = resetEvidence[index];
        const possible = successorsAtTimestamp.filter((candidate) =>
          evidenceMatchesCandidateAgents(evidence, candidate),
        );
        if (possible.length === 0) continue;
        if (possible.length > 1) {
          for (const candidate of possible) {
            candidate.conflictReasons.add("ambiguous_reset_predecessor");
          }
          remaining.delete(index);
          progressed = true;
          continue;
        }
        const candidateIndexes = assigned.get(possible[0]) ?? [];
        candidateIndexes.push(index);
        assigned.set(possible[0], candidateIndexes);
      }
      for (const [candidate, candidateIndexes] of assigned) {
        const predecessorIds = new Set();
        for (const index of candidateIndexes) {
          const evidence = resetEvidence[index];
          remaining.delete(index);
          const header = recordResetEvidence(candidate, evidence, { predecessor: true });
          if (!header) continue;
          predecessorIds.add(header.id);
          if (header.timestampMs === timestampMs) {
            candidate.conflictReasons.add("reset_predecessor_cycle");
          } else {
            addSuccessor(header.timestampMs, candidate);
          }
        }
        if (predecessorIds.size > 1) {
          candidate.conflictReasons.add("ambiguous_reset_predecessor");
        } else if (predecessorIds.size === 1) {
          const predecessorId = [...predecessorIds][0];
          candidate.resetPredecessors.add(predecessorId);
          candidate.reasons.add("reset_predecessor_proof");
        }
        progressed = true;
      }
    }
  }

  for (const index of remaining) {
    const evidence = resetEvidence[index];
    const matches = transcriptCandidates(
      candidates,
      lookup,
      evidence.agentIds,
      evidence.parsedName.sessionId,
    );
    if (matches.length > 1) {
      for (const candidate of matches) candidate.conflictReasons.add("session_id_shared");
    }
    for (const candidate of matches) {
      recordResetEvidence(candidate, evidence, { predecessor: false });
      candidate.reasons.add("reset_archive_unlinked");
    }
  }
}

function scanTranscripts(discovery, stateDir, candidates, totals, globalProbeReasons) {
  const lookup = buildSessionLookup(candidates);
  const plans = buildTranscriptPlans(discovery, stateDir, candidates);
  const resetEvidence = [];
  for (const plan of plans.values()) {
    scanTranscriptDirectory(
      plan.directory,
      plan.agentIds,
      candidates,
      lookup,
      totals,
      globalProbeReasons,
      resetEvidence,
    );
  }
  attachResetLineage(candidates, lookup, resetEvidence);
  return plans;
}

function classifyBase(candidate, context) {
  if (candidate.probeReasons.size > 0 || context.globalProbeReasons.size > 0) {
    for (const reason of context.globalProbeReasons) candidate.probeReasons.add(reason);
    candidate.reasons.add("incomplete_probe");
    return "probe_error";
  }
  if (candidate.runtimeRows > 1) candidate.conflictReasons.add("duplicate_runtime_key");
  if (candidate.sessionIds.size > 1) candidate.conflictReasons.add("session_id_disagreement");
  if (candidate.agentIds.size > 1) candidate.conflictReasons.add("agent_id_disagreement");
  if (candidate.liveTranscripts > 1) candidate.conflictReasons.add("multiple_live_transcripts");
  if (candidate.deletedArchives > 1) {
    candidate.reasons.add("multiple_deleted_archives_recoverable");
  }
  if (candidate.currentHeaderTimestamps.size > 1) {
    candidate.conflictReasons.add("generation_header_timestamp_conflict");
  }
  if (candidate.currentResetArchives > 0) {
    candidate.conflictReasons.add("current_generation_reset_archive");
  }
  if (candidate.liveTranscripts > 0 && candidate.deletedArchives > 0) {
    candidate.conflictReasons.add("live_and_deleted_transcripts");
  }
  if (candidate.backwardParents.size > 1 || candidate.trashParents.size > 1) {
    candidate.conflictReasons.add("multiple_parents");
  }
  const allParents = new Set([...candidate.backwardParents, ...candidate.trashParents]);
  if (allParents.size > 1) candidate.conflictReasons.add("parent_source_disagreement");
  if (candidate.conflictReasons.size > 0) {
    candidate.reasons.add("conflicting_evidence");
    return "conflict";
  }

  const hasRuntime = candidate.runtimeRows > 0;
  const hasCatalogue = candidate.legacyRows > 0 || candidate.playerOneRows > 0;
  const hasLive = candidate.liveTranscripts > 0;
  const hasDeleted = candidate.deletedArchives > 0;
  const hasReset = candidate.resetArchives > 0;
  const typedTrash = candidate.trashRows > 0;
  const tombstone = candidate.tombstones > 0;

  if (candidate.origin === "transcript") {
    candidate.reasons.add("transcript_without_catalogue_key");
    return "recoverable_orphan";
  }
  if ((typedTrash || tombstone) && !hasRuntime && hasLive && !hasDeleted) {
    candidate.reasons.add("legacy_delete_restored");
    return "safe_trash";
  }
  if (tombstone && (hasRuntime || hasLive)) {
    candidate.reasons.add("tombstone_still_active");
    return "conflict";
  }
  if (hasDeleted && (hasRuntime || hasLive)) {
    candidate.reasons.add("archive_still_active");
    return "conflict";
  }
  if (typedTrash && hasRuntime && hasLive && !hasDeleted) {
    candidate.reasons.add("typed_trash_content_intact");
    return "safe_trash";
  }
  if (
    (typedTrash || tombstone || (hasCatalogue && hasDeleted)) &&
    !hasRuntime &&
    !hasLive &&
    hasDeleted
  ) {
    candidate.reasons.add(typedTrash ? "typed_trash_archived" : "legacy_delete_archived");
    return "safe_trash";
  }
  if (
    (typedTrash || tombstone || hasCatalogue) &&
    !hasRuntime &&
    !hasLive &&
    !hasDeleted &&
    !hasReset
  ) {
    candidate.reasons.add("authorities_confirm_absent");
    return "stale_absent";
  }
  if (!typedTrash && !tombstone && hasRuntime && hasCatalogue && hasLive && !hasDeleted) {
    const bothCataloguesExpected = context.playerOneCataloguePresent && context.legacyCataloguePresent;
    if (bothCataloguesExpected && (candidate.playerOneRows === 0 || candidate.legacyRows === 0)) {
      candidate.reasons.add("catalogue_divergence");
      return "recoverable_orphan";
    }
    candidate.reasons.add("active_authorities_agree");
    return "active";
  }
  if (typedTrash) candidate.reasons.add("typed_trash_incomplete");
  else if (hasRuntime && !hasLive) candidate.reasons.add("runtime_without_live_transcript");
  else if (hasLive && !hasRuntime) candidate.reasons.add("live_transcript_without_runtime");
  else if (hasReset) candidate.reasons.add("reset_archive_requires_review");
  else candidate.reasons.add("catalogue_authorities_diverge");
  return "recoverable_orphan";
}

function buildEdges(candidates) {
  const edges = new Map();
  const getEdge = (parentKey, childKey) => {
    const id = `${parentKey}\0${childKey}`;
    let edge = edges.get(id);
    if (!edge) {
      edge = { parentKey, childKey, forward: false, backward: false, trash: false, safe: false };
      edges.set(id, edge);
    }
    return edge;
  };

  for (const candidate of [...candidates.values()]) {
    for (const childKey of candidate.forwardChildren) {
      candidateFor(candidates, childKey).reasons.add("linked_item");
      getEdge(candidate.key, childKey).forward = true;
    }
    for (const parentKey of candidate.backwardParents) {
      candidateFor(candidates, parentKey).reasons.add("linked_item");
      getEdge(parentKey, candidate.key).backward = true;
    }
    for (const parentKey of candidate.trashParents) {
      candidateFor(candidates, parentKey).reasons.add("linked_item");
      getEdge(parentKey, candidate.key).trash = true;
    }
  }

  for (const edge of edges.values()) {
    const parent = candidates.get(edge.parentKey);
    const child = candidates.get(edge.childKey);
    edge.safe =
      (edge.forward && edge.backward) ||
      (edge.trash && parent?.trashRows > 0 && child?.trashRows > 0);
  }
  return edges;
}

function markCycles(candidates, edges) {
  const outgoing = new Map();
  for (const edge of edges.values()) {
    const values = outgoing.get(edge.parentKey) ?? [];
    values.push(edge.childKey);
    outgoing.set(edge.parentKey, values);
  }
  const visiting = new Set();
  const visited = new Set();
  const stack = [];
  const visit = (key) => {
    if (visiting.has(key)) {
      const index = stack.lastIndexOf(key);
      for (const cycleKey of stack.slice(Math.max(0, index))) {
        candidates.get(cycleKey)?.conflictReasons.add("child_cycle");
      }
      return;
    }
    if (visited.has(key)) return;
    visiting.add(key);
    stack.push(key);
    for (const child of outgoing.get(key) ?? []) visit(child);
    stack.pop();
    visiting.delete(key);
    visited.add(key);
  };
  for (const key of candidates.keys()) visit(key);
}

function applyChildSafety(candidates, edges, totals) {
  const outgoing = new Map();
  for (const edge of edges.values()) {
    const values = outgoing.get(edge.parentKey) ?? [];
    values.push(edge);
    outgoing.set(edge.parentKey, values);
  }
  for (const values of outgoing.values())
    values.sort((a, b) => a.childKey.localeCompare(b.childKey));

  const roots = [...candidates.values()].filter(
    (candidate) =>
      candidate.trashRows > 0 || candidate.tombstones > 0 || candidate.deletedArchives > 0,
  );
  for (const root of roots) {
    const visited = new Set([root.key]);
    const queue = [...(outgoing.get(root.key) ?? [])];
    const promotable = [];
    let blocked = false;
    while (queue.length > 0) {
      const edge = queue.shift();
      if (visited.has(edge.childKey)) continue;
      visited.add(edge.childKey);
      const child = candidates.get(edge.childKey);
      if (!edge.safe || !child) {
        blocked = true;
        continue;
      }
      if (
        ["conflict", "probe_error", "recoverable_orphan", "stale_absent"].includes(
          child.classification,
        )
      ) {
        blocked = true;
      } else if (child.classification === "active") {
        promotable.push(child);
      }
      queue.push(...(outgoing.get(edge.childKey) ?? []));
    }
    if (blocked || (promotable.length > 0 && root.classification !== "safe_trash")) {
      if (root.classification !== "probe_error") root.classification = "conflict";
      root.reasons.add("blocked_descendant");
      totals.rootsBlocked += 1;
      continue;
    }
    if (root.classification === "safe_trash") {
      for (const child of promotable) {
        child.classification = "safe_trash";
        child.reasons.add("linked_descendant");
      }
    }
  }
}

function classifyCandidates(candidates, sources, totals, globalProbeReasons) {
  const context = {
    globalProbeReasons,
    playerOneCataloguePresent: sources.playerOneDb.recognizedTables.some((table) =>
      CATALOGUE_TABLES.includes(table),
    ),
    legacyCataloguePresent: sources.orchestrationDb.recognizedTables.some((table) =>
      CATALOGUE_TABLES.includes(table),
    ),
  };
  const edges = buildEdges(candidates);
  markCycles(candidates, edges);
  for (const candidate of candidates.values()) {
    candidate.baseClassification = classifyBase(candidate, context);
    candidate.classification = candidate.baseClassification;
  }
  applyChildSafety(candidates, edges, totals);
  return edges;
}

function closeDatabase(db, globalProbeReasons, label) {
  if (!db) return;
  try {
    db.close();
  } catch {
    globalProbeReasons.add(`${label}_close_failed`);
  }
}

export function scanTrashMigration(options = {}) {
  const paths = resolvePaths(options);
  const candidates = new Map();
  const globalProbeReasons = new Set();
  const runtimeInspection = {
    namespaceRows: new Map(),
    markers: new Map(),
    namespaceProbeComplete: false,
    markerProbeComplete: false,
  };
  const totals = {
    candidates: 0,
    runtimeRows: 0,
    legacyCatalogueRows: 0,
    playerOneCatalogueRows: 0,
    legacyTombstones: 0,
    interruptedArchives: 0,
    existingTrash: 0,
    transcriptVariants: { live: 0, deleted: 0, reset: 0, malformed: 0 },
    sessionStoreTargets: 0,
    uniqueSessionStores: 0,
    sessionStoreScans: 0,
    transcriptDirectoriesDiscovered: 0,
    transcriptDirectoriesScanned: 0,
    rootsBlocked: 0,
  };
  const sources = {
    config: null,
    sessionsDb: null,
    playerOneDb: null,
    orchestrationDb: null,
  };

  const configResult = readConfig(paths.configPath, globalProbeReasons, paths.configExplicit);
  sources.config = configResult.source;

  const sessions = openReadOnlyDatabase(paths.sessionsDb, "sessions_db", globalProbeReasons);
  sources.sessionsDb = sessions.source;
  if (sessions.db) {
    totals.sessionStoreScans += 1;
    ingestRuntimeDb(
      sessions.db,
      sessions.source,
      candidates,
      totals,
      runtimeInspection,
      globalProbeReasons,
    );
  }
  closeDatabase(sessions.db, globalProbeReasons, "sessions_db");
  if (!sessions.source.present) globalProbeReasons.add("sessions_db_missing");

  const easy = openReadOnlyDatabase(paths.playerOneDb, "player_one_db", globalProbeReasons);
  sources.playerOneDb = player-one.source;
  if (1p.db) {
    ingestCatalogueDb(1p.db, "player_one_db", player-one.source, candidates, totals, globalProbeReasons);
  }
  closeDatabase(1p.db, globalProbeReasons, "player_one_db");

  const orchestration = openReadOnlyDatabase(
    paths.orchestrationDb,
    "orchestration_db",
    globalProbeReasons,
  );
  sources.orchestrationDb = orchestration.source;
  if (orchestration.db) {
    ingestCatalogueDb(
      orchestration.db,
      "orchestration_db",
      orchestration.source,
      candidates,
      totals,
      globalProbeReasons,
    );
  }
  closeDatabase(orchestration.db, globalProbeReasons, "orchestration_db");

  const discovery = discoverSessionStores(
    configResult.config,
    paths.stateDir,
    candidates,
    runtimeInspection,
    globalProbeReasons,
  );
  const sessionStores = inspectSessionStoreMigrations(
    discovery,
    runtimeInspection,
    globalProbeReasons,
  );
  totals.sessionStoreTargets = discovery.targets.length;
  totals.uniqueSessionStores = new Set(
    discovery.targets.map((target) => path.resolve(target.storePath)),
  ).size;
  const transcriptPlans = scanTranscripts(
    discovery,
    paths.stateDir,
    candidates,
    totals,
    globalProbeReasons,
  );
  totals.transcriptDirectoriesDiscovered = transcriptPlans.size;
  if (globalProbeReasons.size > 0 && candidates.size === 0) {
    const probe = candidateFor(candidates, "probe\0global", "probe");
    for (const reason of globalProbeReasons) probe.probeReasons.add(reason);
  }
  totals.interruptedArchives = [...candidates.values()].filter(
    (candidate) =>
      candidate.deletedArchives > 0 &&
      candidate.trashRows === 0 &&
      candidate.tombstones === 0 &&
      (candidate.legacyRows > 0 || candidate.playerOneRows > 0),
  ).length;

  const edges = classifyCandidates(candidates, sources, totals, globalProbeReasons);
  const classifications = Object.fromEntries(
    CLASSIFICATIONS.map((classification) => [classification, 0]),
  );
  for (const candidate of candidates.values()) classifications[candidate.classification] += 1;
  totals.candidates = candidates.size;

  const result = {
    schemaVersion: 3,
    readOnly: true,
    complete: classifications.probe_error === 0,
    migrationReady:
      classifications.recoverable_orphan === 0 &&
      classifications.conflict === 0 &&
      classifications.probe_error === 0,
    sources,
    sessionStores,
    totals,
    classifications,
  };

  if (options.includeItems) {
    const outgoing = new Map();
    for (const edge of edges.values()) {
      const values = outgoing.get(edge.parentKey) ?? [];
      values.push(redact(edge.childKey));
      outgoing.set(edge.parentKey, values);
    }
    result.items = [...candidates.values()]
      .map((candidate) => ({
        idHash: redact(candidate.key),
        classification: candidate.classification,
        reasons: [
          ...new Set([
            ...candidate.reasons,
            ...candidate.conflictReasons,
            ...candidate.probeReasons,
          ]),
        ].sort(),
        childHashes: [...new Set(outgoing.get(candidate.key) ?? [])].sort(),
      }))
      .sort((a, b) => a.idHash.localeCompare(b.idHash));
  }

  return result;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch {
    process.stderr.write("Invalid arguments. Use --help for usage.\n");
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  try {
    const result = scanTrashMigration(options);
    process.stdout.write(`${JSON.stringify(result, null, options.pretty ? 2 : 0)}\n`);
    if (!result.migrationReady) {
      process.exitCode = 1;
    }
  } catch {
    process.stderr.write("Trash migration dry-run failed before producing a safe report.\n");
    process.exitCode = 2;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) main();
