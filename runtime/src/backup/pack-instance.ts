// The `instance` packer: everything a full backup carries that no other packer
// does, as the census assigns it (`census.ts`).
//
// One singleton entity, packed last. Its primary file, `instance/instance.json`,
// is the `InstanceBundle` that lists every carried file, database snapshot and
// row dump with its bytes and SHA-256; lane 2's applier stages them and the boot
// step puts them in place before any store opens.
//
// - Config: the live config's top-level keys the census gives the `instance`
//   owner, with `$include` files resolved, `${VAR}` references kept, never an
//   instance-bound path (`canon/instance-bound-config.ts`) and never
//   `agents.list` (the agent packer's).
// - Files: every file under a census path the `instance` owner holds, walked
//   from the three roots, the most specific census entry deciding each one.
//   An entry the census does not name is left behind and listed in
//   `unclassified` (the preview shows the list): nobody has decided whether it
//   is secret or instance-bound, so it never travels by default.
// - Databases: consistent `backup()` snapshots (`easy-db/sqlite-snapshot.ts`).
// - Rows: the census's tables of `easy.db` and `orchestration.db` as JSON lines,
//   read from a snapshot, never from the live store.
// - Vault: through the vault's own export, `packInstanceVault` below.
//
// Without "Include secrets": secret stores are left out and named in
// `omitted.secretStores`; the config and every carried JSON file have their
// secret values redacted (by the secret target registry, then by key name,
// and in the config by a value's own credential shape too), keeping vault
// references; files with secret names (`isSecretPath`) stay
// behind; database values are redacted and masked (`instance-databases.ts`);
// and the export's token scan (`token-scan.ts`) refuses anything that still
// looks like a credential. With it, everything travels as it is, secret stores
// under `instance/secrets/`, inside an encrypted archive: the packer refuses
// "Include secrets" on a writer that does not encrypt.
//
// Packed for an estimate (into a `SizingPartWriter`, `sizing-writer.ts`), it walks
// and redacts exactly as for a backup but reads, hashes and snapshots nothing
// it does not have to: a file is sized, a database snapshot is sized from the
// file and its write-ahead log (a snapshot holds no page that neither has), a
// row dump is measured from the live database without being written, and the
// vault from its store rather than decrypted.

import { createHash } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import JSON5 from "json5";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import { withoutInstanceBoundConfig } from "../canon/instance-bound-config.js";
import { resolveEasyConfigHome, resolveEasyConfigPath, resolveEasyStateDir } from "../canon/paths.js";
import { resolveConfigIncludes } from "../config/includes.js";
import type { EasyConfig } from "../config/types.js";
import { getEasyDb } from "../easy-db/database.js";
import { getOrchestrationDb, orchestrationDataDir } from "../easy-db/orchestration-store.js";
import { createSqliteSnapshot } from "../easy-db/sqlite-snapshot.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { discoverAuthProfileSecretTargets, discoverConfigSecretTargets } from "../secrets/target-registry.js";
import { resolveConfigDir } from "../utils.js";
import { VERSION } from "../version.js";
import { CENSUS, censusConfigEntry, censusHasEntriesBelow, resolveCensusPathOwner } from "./census.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_ID,
  INSTANCE_ENTITY_TYPE,
  censusKey,
  instanceArchivePath,
  isSafeRelativePath,
  rowDumpArchivePath,
  type CensusEntry,
  type InstanceBundle,
  type InstanceRoot,
  type OmittedVaultItem,
  type RowDumpDatabase,
} from "./full-contracts.js";
import {
  dumpTableRows,
  finishDatabaseCopy,
  measureTableRows,
  openDatabaseCopy,
  redactDatabaseCopy,
} from "./instance-databases.js";
import { packVaultForBackup } from "./instance-vault.js";
import type { ManifestEntity } from "./manifest.js";
import { isSecretPath, walkFilesAsync } from "./pack-files.js";
import type { EntityPacker, PackContext } from "./pack-types.js";
import { pageFromListed } from "./paging.js";
import { SECRET_SENTINEL, isSecretReference, redactSecretValues } from "./redact.js";
import { SizingPartWriter } from "./sizing-writer.js";
import { ObservedZipPartWriter, hasTokenShape } from "./token-scan.js";
import { sha256Buffer } from "./zip-stream.js";

const log = createSubsystemLogger("backup");

/** What the export pickers and the manifest call the singleton. */
export const INSTANCE_ENTITY_NAME = "Settings and stores";

/** Files at most this size are read whole, hashed and appended from memory, so the bytes hashed are the bytes carried. */
const IN_MEMORY_FILE_BYTES = 8 * 1024 * 1024;
/** JSON files at most this size are parsed and redacted when secrets are not included; larger ones travel as they are, scanned. */
const REDACTABLE_JSON_BYTES = 4 * 1024 * 1024;

/** What an estimate records for a SHA-256 it does not compute: the same length, so the bundle is the size it will be. */
const UNHASHED = "0".repeat(64);

/** A file's size, or 0 when it is not there. */
async function sizeOrZero(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

/** The census key of the vault store, which only the vault's own call carries. */
const VAULT_STORE_KEY = censusKey({ kind: "path", root: "state", path: "vault.db" });
/** The canonical auth store, redacted by the secret target registry rather than by key name alone. */
const AUTH_PROFILES_KEY = censusKey({ kind: "path", root: "home", path: "agents/default/agent/auth-profiles.json" });
/** OAuth fields that hold material in a legacy plaintext profile (vault-backed profiles omit them). */
const OAUTH_MATERIAL_FIELDS = ["access", "refresh"] as const satisfies ReadonlyArray<keyof OAuthCredential>;

/** The three data roots, resolved through the canon. */
export interface InstanceRoots {
  state: string;
  home: string;
  cfg: string;
}

export function resolveInstanceRoots(): InstanceRoots {
  return { state: resolveEasyStateDir(), home: resolveEasyConfigHome(), cfg: resolveConfigDir() };
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/** One directory on disk and every root that is that directory on this host (on bare metal, all three). */
interface PhysicalRoot {
  dir: string;
  roots: InstanceRoot[];
}

export function physicalRoots(roots: InstanceRoots): PhysicalRoot[] {
  const byDir = new Map<string, InstanceRoot[]>();
  for (const root of ["state", "home", "cfg"] as const) {
    const dir = canonicalDir(roots[root]);
    byDir.set(dir, [...(byDir.get(dir) ?? []), root]);
  }
  return [...byDir.entries()].map(([dir, sharing]) => ({ dir, roots: sharing }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setAtPath(target: unknown, segments: readonly string[], value: unknown): void {
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    if (!isPlainObject(node) && !Array.isArray(node)) {
      return;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  const last = segments.at(-1);
  if (last !== undefined && (isPlainObject(node) || Array.isArray(node))) {
    (node as Record<string, unknown>)[last] = value;
  }
}

/** The config the backup carries: census-owned keys only, redacted unless secrets are included. */
export async function readCarriedConfig(includeSecrets: boolean): Promise<{
  config: Record<string, unknown>;
  unclassifiedKeys: string[];
  /** Secret keys left out because secrets are not included. */
  omittedKeys: string[];
}> {
  const path = resolveEasyConfigPath();
  let parsed: unknown;
  try {
    parsed = JSON5.parse(await readFile(path, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: {}, unclassifiedKeys: [], omittedKeys: [] };
    }
    throw new Error(`backup: cannot read the live config: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  const resolved = resolveConfigIncludes(parsed, path);
  if (!isPlainObject(resolved)) {
    return { config: {}, unclassifiedKeys: [], omittedKeys: [] };
  }
  const portable = withoutInstanceBoundConfig(resolved) as Record<string, unknown>;
  const config: Record<string, unknown> = {};
  const unclassifiedKeys: string[] = [];
  const omittedKeys: string[] = [];
  for (const [key, value] of Object.entries(portable)) {
    const entry = censusConfigEntry(key);
    if (!entry) {
      // A key the census does not know yet: left behind, and listed.
      unclassifiedKeys.push(key);
      continue;
    }
    if (entry.owner !== "instance") {
      continue;
    }
    if (entry.secret && !includeSecrets) {
      // A secret key (`secrets`: providers that can run a program) travels
      // only with secrets; the target keeps its own.
      omittedKeys.push(key);
      continue;
    }
    config[key] = value;
  }
  if (isPlainObject(config.agents)) {
    // The agent packer writes `agents.list`; the boot merge never touches it.
    const { list: _list, ...rest } = config.agents;
    config.agents = rest;
  }
  if (includeSecrets) {
    return { config, unclassifiedKeys, omittedKeys };
  }
  // The registry knows every secret path by name; a plain value there goes,
  // a reference stays. Then key names catch what the registry does not list,
  // and a value's own shape catches a credential under a key that does not
  // say so (an MCP server's URL with its key in the path, a custom header).
  for (const target of discoverConfigSecretTargets(config as EasyConfig)) {
    if (typeof target.value === "string" && !isSecretReference(target.value)) {
      setAtPath(config, target.pathSegments, SECRET_SENTINEL);
    }
  }
  return {
    config: withoutCredentialShapedValues(redactSecretValues(config, { topLevelSections: true })),
    unclassifiedKeys,
    omittedKeys,
  };
}

/**
 * `value` with every string that holds a credential's shape (`hasTokenShape`,
 * the export's own scan) replaced by the redaction sentinel, however deep and
 * whatever its key is called. A secret reference names a secret without
 * holding it and stays. The config is the one system store whose structure the
 * packer knows, so a credential there is redacted like any other secret
 * rather than failing the whole backup.
 */
export function withoutCredentialShapedValues<T>(value: T): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return !isSecretReference(node) && hasTokenShape(node) ? SECRET_SENTINEL : node;
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (isPlainObject(node)) {
      if (isSecretReference(node)) {
        return node;
      }
      return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, walk(item)]));
    }
    return node;
  };
  return walk(value) as T;
}

/** The canonical auth store without material: every profile's key, token and OAuth material redacted, references kept. */
export function redactAuthProfileStore(store: unknown): unknown {
  const copy = structuredClone(store);
  for (const target of discoverAuthProfileSecretTargets(copy)) {
    if (typeof target.value === "string" && !isSecretReference(target.value)) {
      setAtPath(copy, target.pathSegments, SECRET_SENTINEL);
    }
  }
  const profiles = isPlainObject(copy) ? copy.profiles : undefined;
  if (isPlainObject(profiles)) {
    for (const profile of Object.values(profiles)) {
      if (!isPlainObject(profile) || profile.type !== "oauth") {
        continue;
      }
      for (const field of OAUTH_MATERIAL_FIELDS) {
        if (typeof profile[field] === "string") {
          profile[field] = SECRET_SENTINEL;
        }
      }
    }
  }
  return redactSecretValues(copy);
}

// ---------------------------------------------------------------------------
// The vault call point
// ---------------------------------------------------------------------------

/**
 * The vault's own export (`packVaultForBackup`, `instance-vault.ts`): ticked,
 * every item goes into the part at its archive path and the buffer is zeroed,
 * and only an encrypted part may carry it; unticked, the items are listed by
 * title and kind for the checklist. The vault store is never copied as a file
 * (its census entry is skipped by the file walk), and this packer calls nothing
 * else in the vault.
 */
export async function packInstanceVault(params: {
  ctx: PackContext;
  roots?: InstanceRoots;
}): Promise<{ vault: InstanceBundle["vault"]; omittedVaultItems: OmittedVaultItem[] }> {
  const { ctx } = params;
  if (ctx.includeSecrets && ctx.writer instanceof SizingPartWriter) {
    // Sized from its store, never decrypted for an estimate: every item's
    // value is held there sealed, which is longer than the value itself.
    const store = join((params.roots ?? resolveInstanceRoots()).state, "vault.db");
    const bytes = (await sizeOrZero(store)) + (await sizeOrZero(`${store}-wal`));
    await ctx.writer.measureData(INSTANCE_ARCHIVE_PATHS.vault, bytes, store);
    return {
      vault: { archivePath: INSTANCE_ARCHIVE_PATHS.vault, itemCount: 0, sha256: UNHASHED },
      omittedVaultItems: [],
    };
  }
  return await packVaultForBackup({
    includeSecrets: ctx.includeSecrets, // secret-scan-ok: a flag name, not a credential
    encrypted: ctx.writer.encrypted,
    append: (archivePath, data) => ctx.writer.append(archivePath, data),
  });
}

// ---------------------------------------------------------------------------
// The packer
// ---------------------------------------------------------------------------

interface PackState {
  ctx: PackContext;
  bundle: InstanceBundle;
  omittedStores: Set<string>;
}

function isSnapshotEntry(entry: CensusEntry): boolean {
  return entry.owner === "instance" && entry.snapshot === true;
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function carryFile(params: {
  state: PackState;
  absPath: string;
  root: InstanceRoot;
  relPath: string;
  entry: CensusEntry;
}): Promise<void> {
  const { state, absPath, root, relPath, entry } = params;
  const { ctx, bundle } = state;
  const secret = entry.secret; // secret-scan-ok: a flag or field name, not a credential
  const key = censusKey(entry.store);
  if (secret && !ctx.includeSecrets) {
    state.omittedStores.add(key);
    return;
  }
  if (!isSafeRelativePath(relPath) || (!ctx.includeSecrets && isSecretPath(relPath))) {
    return;
  }
  const info = await stat(absPath);
  const archivePath = instanceArchivePath("files", root, relPath, secret);
  const sizing = ctx.writer instanceof SizingPartWriter ? ctx.writer : null;
  // A JSON file redaction may rewrite is read even for an estimate: its size is the rewritten one.
  const redactable =
    !ctx.includeSecrets && relPath.toLowerCase().endsWith(".json") && info.size <= REDACTABLE_JSON_BYTES;
  let data: Buffer | null = null;
  if (info.size <= IN_MEMORY_FILE_BYTES && (!sizing || redactable)) {
    data = await readFile(absPath);
    if (redactable) {
      data = redactJsonFile(data, key);
    }
  }
  let sha256: string;
  let bytes: number;
  if (data) {
    await ctx.writer.append(archivePath, data);
    sha256 = sizing ? UNHASHED : sha256Buffer(data);
    bytes = data.length;
  } else if (sizing) {
    // Sized as the backup takes it: from memory up to the in-memory bound, else from disk.
    if (info.size <= IN_MEMORY_FILE_BYTES) {
      await sizing.measureData(archivePath, info.size, absPath);
    } else {
      await sizing.measureFile(archivePath, info.size, absPath);
    }
    sha256 = UNHASHED;
    bytes = info.size;
  } else {
    sha256 = await sha256OfFile(absPath);
    await ctx.writer.appendFile(absPath, archivePath);
    bytes = info.size;
  }
  bundle.files.push({
    censusKey: key,
    root,
    path: relPath,
    archivePath,
    bytes,
    sha256,
    mode: process.platform === "win32" ? null : info.mode & 0o777,
    secret,
  });
}

function redactJsonFile(data: Buffer, key: string): Buffer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf-8"));
  } catch {
    // Not JSON after all: it travels as it is, and the token scan reads it.
    return data;
  }
  const redacted = key === AUTH_PROFILES_KEY ? redactAuthProfileStore(parsed) : redactSecretValues(parsed);
  if (JSON.stringify(redacted) === JSON.stringify(parsed)) {
    return data;
  }
  return Buffer.from(`${JSON.stringify(redacted, null, 2)}\n`, "utf-8");
}

/** Carries a file or a whole folder that one census entry owns. */
async function carryTree(params: {
  state: PackState;
  absPath: string;
  isDirectory: boolean;
  root: InstanceRoot;
  relPath: string;
  entry: CensusEntry;
}): Promise<void> {
  const { state, absPath, isDirectory, root, relPath, entry } = params;
  if (!isDirectory) {
    await carryFile({ state, absPath, root, relPath, entry });
    return;
  }
  if (entry.secret && !state.ctx.includeSecrets) {
    state.omittedStores.add(censusKey(entry.store));
    return;
  }
  for await (const file of walkFilesAsync(absPath)) {
    await carryFile({ state, absPath: file.absPath, root, relPath: `${relPath}/${file.relPath}`, entry });
  }
}

/** Walks one directory of a root, letting the most specific census entry decide each entry. */
async function walkRoot(state: PackState, physical: PhysicalRoot, relDir: string): Promise<void> {
  const absDir = relDir ? join(physical.dir, relDir) : physical.dir;
  let names: string[];
  try {
    names = (await readdir(absDir)).toSorted();
  } catch {
    return;
  }
  for (const name of names) {
    const relPath = relDir ? `${relDir}/${name}` : name;
    const absPath = join(absDir, name);
    let info;
    try {
      info = await lstat(absPath);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      // Links are this host's wiring (the target's boot makes its own); sockets and pipes are live.
      continue;
    }
    const candidates = physical.roots.map((root) => ({ root, path: relPath }));
    const entry = resolveCensusPathOwner(candidates);
    if (info.isDirectory() && censusHasEntriesBelow(candidates)) {
      await walkRoot(state, physical, relPath);
      continue;
    }
    if (!entry) {
      // Nobody has said whether it is secret or this machine's own: left behind, listed.
      state.bundle.unclassified.push(`${physical.roots[0]}:${relPath}`);
      continue;
    }
    if (entry.owner !== "instance" || isSnapshotEntry(entry) || censusKey(entry.store) === VAULT_STORE_KEY) {
      continue;
    }
    await carryTree({
      state,
      absPath,
      isDirectory: info.isDirectory(),
      root: entry.store.kind === "path" ? entry.store.root : physical.roots[0],
      relPath,
      entry,
    });
  }
}

async function backupTempDir(): Promise<string> {
  const base = join(orchestrationDataDir(), "backups", "tmp");
  await mkdir(base, { recursive: true });
  return await mkdtemp(join(base, "instance-"));
}

/** The file a live connection has open, or null for an in-memory store. */
function databaseFileOf(db: { prepare: (sql: string) => { all: () => unknown[] } }): string | null {
  const rows = db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>;
  const main = rows.find((row) => row.name === "main");
  return main?.file ? main.file : null;
}

/** A store whose credential-shaped values were masked is listed with the export's warnings (`token-scan.ts`). */
function noteMaskedStore(ctx: PackContext, archivePath: string, maskedValues: number): void {
  if (maskedValues > 0 && ctx.writer instanceof ObservedZipPartWriter) {
    ctx.writer.noteMaskedStore(archivePath);
  }
}

async function packDatabaseSnapshots(state: PackState, roots: InstanceRoots, tempDir: string): Promise<void> {
  const { ctx, bundle } = state;
  let index = 0;
  for (const entry of CENSUS) {
    if (!isSnapshotEntry(entry) || entry.store.kind !== "path") {
      continue;
    }
    const { root, path } = entry.store;
    const source = join(roots[root], path);
    try {
      await stat(source);
    } catch {
      continue;
    }
    if (entry.secret && !ctx.includeSecrets) {
      state.omittedStores.add(censusKey(entry.store));
      continue;
    }
    const archivePath = instanceArchivePath("databases", root, path, entry.secret);
    if (ctx.writer instanceof SizingPartWriter) {
      const bytes = (await sizeOrZero(source)) + (await sizeOrZero(`${source}-wal`));
      await ctx.writer.measureFile(archivePath, bytes, source);
      bundle.databases.push({
        censusKey: censusKey(entry.store),
        root,
        path,
        archivePath,
        bytes,
        sha256: UNHASHED,
        userVersion: 0,
      });
      continue;
    }
    const copy = join(tempDir, `snapshot-${index++}-${basename(path)}`);
    const { userVersion } = await createSqliteSnapshot(source, copy);
    let maskedValues = 0;
    if (ctx.includeSecrets) {
      await finishDatabaseCopy(copy);
    } else {
      ({ maskedValues } = await redactDatabaseCopy(copy));
    }
    const info = await stat(copy);
    const sha256 = await sha256OfFile(copy);
    noteMaskedStore(ctx, archivePath, maskedValues);
    await ctx.writer.appendFile(copy, archivePath);
    bundle.databases.push({
      censusKey: censusKey(entry.store),
      root,
      path,
      archivePath,
      bytes: info.size,
      sha256,
      userVersion,
    });
    await rm(copy, { force: true });
  }
}

const ROW_DUMP_SOURCES: ReadonlyArray<{ database: RowDumpDatabase; connection: () => DatabaseSync }> = [
  { database: "easy.db", connection: getEasyDb },
  { database: "orchestration.db", connection: getOrchestrationDb },
];

/** An estimate's row dumps: each table measured from the live database, a page at a time, nothing written. */
async function measureRowDumps(state: PackState, sizing: SizingPartWriter): Promise<void> {
  const { ctx, bundle } = state;
  for (const { database, connection } of ROW_DUMP_SOURCES) {
    const db = connection();
    if (!databaseFileOf(db)) {
      continue;
    }
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const entry of CENSUS) {
      if (entry.owner !== "instance" || entry.store.kind !== "table" || entry.store.database !== database) {
        continue;
      }
      if (!tables.has(entry.store.table)) {
        continue;
      }
      if (entry.secret && !ctx.includeSecrets) {
        state.omittedStores.add(censusKey(entry.store));
        continue;
      }
      const filter = entry.filter ?? null;
      const result = await measureTableRows({ db, table: entry.store.table, filter, redact: !ctx.includeSecrets });
      const archivePath = rowDumpArchivePath(database, entry.store.table, entry.secret);
      await sizing.measureFile(archivePath, result.bytes);
      bundle.rows.push({
        censusKey: censusKey(entry.store),
        database,
        table: entry.store.table,
        archivePath,
        columns: result.columns,
        rowCount: result.rowCount,
        sha256: UNHASHED,
        filter,
        secret: entry.secret, // secret-scan-ok: a flag or field name, not a credential
      });
    }
  }
}

async function packRowDumps(state: PackState, tempDir: string): Promise<void> {
  const { ctx, bundle } = state;
  if (ctx.writer instanceof SizingPartWriter) {
    await measureRowDumps(state, ctx.writer);
    return;
  }
  for (const { database, connection } of ROW_DUMP_SOURCES) {
    const entries = CENSUS.filter(
      (entry) => entry.owner === "instance" && entry.store.kind === "table" && entry.store.database === database,
    );
    if (entries.length === 0) {
      continue;
    }
    const source = databaseFileOf(connection());
    if (!source) {
      log.warn(`backup: ${database} is an in-memory store here; its rows are not carried`);
      continue;
    }
    const copy = join(tempDir, `rows-${database}`);
    await createSqliteSnapshot(source, copy);
    const db = openDatabaseCopy(copy);
    try {
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      for (const entry of entries) {
        if (entry.store.kind !== "table" || entry.owner !== "instance" || !tables.has(entry.store.table)) {
          continue;
        }
        if (entry.secret && !ctx.includeSecrets) {
          state.omittedStores.add(censusKey(entry.store));
          continue;
        }
        const dump = join(tempDir, `rows-${database}-${entry.store.table}.jsonl`);
        const filter = entry.filter ?? null;
        const result = await dumpTableRows({
          db,
          table: entry.store.table,
          filter,
          destinationPath: dump,
          redact: !ctx.includeSecrets,
        });
        const archivePath = rowDumpArchivePath(database, entry.store.table, entry.secret);
        noteMaskedStore(ctx, archivePath, result.maskedValues);
        await ctx.writer.appendFile(dump, archivePath);
        bundle.rows.push({
          censusKey: censusKey(entry.store),
          database,
          table: entry.store.table,
          archivePath,
          columns: result.columns,
          rowCount: result.rowCount,
          sha256: result.sha256,
          filter,
          secret: entry.secret, // secret-scan-ok: a flag or field name, not a credential
        });
        await rm(dump, { force: true });
      }
    } finally {
      db.close();
      await rm(copy, { force: true });
    }
  }
}

/** Packs the `instance` entity. */
export async function packInstance(ctx: PackContext): Promise<ManifestEntity> {
  // Secrets travel only inside an encrypted archive. The export refuses a
  // secrets-ticked backup without a passphrase before it starts; this refuses
  // again here, before anything is written, whoever calls the packer.
  if (ctx.includeSecrets && !ctx.writer.encrypted) {
    throw new Error("backup: secrets travel only in an encrypted backup; this one has no passphrase");
  }
  const roots = resolveInstanceRoots();
  const physical = physicalRoots(roots);
  const cfgDir = canonicalDir(roots.cfg);
  const bundle: InstanceBundle = {
    bundleVersion: 1,
    sourceRuntimeVersion: VERSION,
    sourceRoots: {
      state: roots.state,
      home: roots.home,
      cfg: cfgDir === canonicalDir(roots.state) ? "state" : "home",
    },
    includesSecrets: ctx.includeSecrets, // secret-scan-ok: a flag or field name, not a credential
    configKeys: [],
    files: [],
    databases: [],
    rows: [],
    vault: null,
    omitted: { vaultItems: [], secretStores: [] },
    unclassified: [],
    sourceA2aOrigin: resolveA2aExpectedOrigin(),
  };
  const state: PackState = { ctx, bundle, omittedStores: new Set() };

  const { config, unclassifiedKeys, omittedKeys } = await readCarriedConfig(ctx.includeSecrets);
  bundle.configKeys = Object.keys(config).toSorted();
  bundle.unclassified.push(...unclassifiedKeys.map((key) => `config:${key}`));
  for (const key of omittedKeys) {
    state.omittedStores.add(censusKey({ kind: "configKey", key }));
  }
  await ctx.writer.append(INSTANCE_ARCHIVE_PATHS.config, `${JSON.stringify(config, null, 2)}\n`);

  for (const root of physical) {
    await walkRoot(state, root, "");
  }

  // An estimate takes no copies, so it makes no folder to take them in.
  const tempDir = ctx.writer instanceof SizingPartWriter ? null : await backupTempDir();
  try {
    await packDatabaseSnapshots(state, roots, tempDir ?? "");
    await packRowDumps(state, tempDir ?? "");
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  const vault = await packInstanceVault({ ctx, roots });
  bundle.vault = vault.vault;
  bundle.omitted.vaultItems = vault.omittedVaultItems;
  if (!ctx.includeSecrets) {
    state.omittedStores.add(VAULT_STORE_KEY);
  }
  bundle.omitted.secretStores = [...state.omittedStores].toSorted();

  const primary = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, "utf-8");
  await ctx.writer.append(INSTANCE_ARCHIVE_PATHS.primary, primary);
  return {
    type: INSTANCE_ENTITY_TYPE,
    id: INSTANCE_ENTITY_ID,
    name: INSTANCE_ENTITY_NAME,
    path: INSTANCE_ARCHIVE_PATHS.primary,
    sha256: sha256Buffer(primary),
    bytes: primary.length,
    deps: [],
    partNumber: ctx.writer.openPartNumber,
  };
}

export const instancePacker: EntityPacker = {
  type: INSTANCE_ENTITY_TYPE,
  list(selection) {
    if (selection !== "all" && !selection.includes(INSTANCE_ENTITY_ID)) {
      return [];
    }
    return [{ id: INSTANCE_ENTITY_ID, name: INSTANCE_ENTITY_NAME }];
  },
  // The singleton: one candidate, whatever the scope's projects.
  listPage(request) {
    return pageFromListed([{ id: INSTANCE_ENTITY_ID, name: INSTANCE_ENTITY_NAME }], request);
  },
  count() {
    return 1;
  },
  deps() {
    return [];
  },
  async pack(id, ctx) {
    if (id !== INSTANCE_ENTITY_ID) {
      throw new Error(`instance entity not found: ${id}`);
    }
    return await packInstance(ctx);
  },
};
