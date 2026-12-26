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
// - Databases: consistent `backup()` snapshots (`player-one-db/sqlite-snapshot.ts`).
// - Rows: the census's tables of `1p.db` and `orchestration.db` as JSON lines,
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
import { createReadStream, realpathSync, type Stats } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import JSON5 from "json5";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import { withoutInstanceBoundConfig } from "../canon/instance-bound-config.js";
import { resolvePlayerOneConfigHome, resolvePlayerOneConfigPath, resolvePlayerOneStateDir } from "../canon/paths.js";
import { resolveConfigIncludes } from "../config/includes.js";
import type { PlayerOneConfig } from "../config/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb, orchestrationDataDir } from "../player-one-db/orchestration-store.js";
import { createSqliteSnapshot } from "../player-one-db/sqlite-snapshot.js";
import { discoverAuthProfileSecretTargets, discoverConfigSecretTargets } from "../secrets/target-registry.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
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
  BinaryCellError,
  dumpTableRows,
  finishDatabaseCopy,
  measureTableRows,
  openDatabaseCopy,
  redactDatabaseCopy,
  stripReplacedHarnessSettingsFromSnapshot,
  stripUsageServedModelFromSnapshot,
} from "./instance-databases.js";
import { packVaultForBackup } from "./instance-vault.js";
import type { ManifestEntity } from "./manifest.js";
import { leftOutAsSecret } from "./pack-files.js";
import type { EntityPacker, PackContext } from "./pack-types.js";
import { pageFromListed } from "./paging.js";
import { SECRET_SENTINEL, isSecretReference, redactSecretValues } from "./redact.js";
import { SizingPartWriter } from "./sizing-writer.js";
import { ObservedZipPartWriter, hasTokenShape } from "./token-scan.js";
import {
  isInside,
  listFolder,
  openFolder,
  openListedFile,
  realPathOf,
  walkFolder,
  type OpenFile,
  type OpenFolder,
} from "./verified-walk.js";
import { sha256Buffer } from "./zip-stream.js";

const log = createSubsystemLogger("backup");

/** What the export pickers and the manifest call the singleton. */
export const INSTANCE_ENTITY_NAME = "Settings and stores";

/** Files at most this size are read whole, hashed and appended from memory, so the bytes hashed are the bytes carried. */
const IN_MEMORY_FILE_BYTES = 8 * 1024 * 1024;
/** JSON files at most this size are parsed and redacted when secrets are not included; larger ones travel as they are, scanned. */
const REDACTABLE_JSON_BYTES = 4 * 1024 * 1024;

/**
 * What an estimate adds to the bundle for the list of vault items a backup
 * without secrets leaves out (`omitted.vaultItems`), which it does not read:
 * an id, a title of at most 200 characters and a kind each, about 300 bytes,
 * so several hundred items.
 */
export const OMITTED_VAULT_LIST_ALLOWANCE_BYTES = 128 * 1024;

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
  return { state: resolvePlayerOneStateDir(), home: resolvePlayerOneConfigHome(), cfg: resolveConfigDir() };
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
  const path = resolvePlayerOneConfigPath();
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
  for (const target of discoverConfigSecretTargets(config as PlayerOneConfig)) {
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
  if (ctx.writer instanceof SizingPartWriter) {
    // An estimate never opens the vault: opening it would make its key ring
    // and audit a read. Ticked, the items are sized from the store, where each
    // value is held sealed, longer than the value itself; unticked, the list
    // of left-out items is covered by `OMITTED_VAULT_LIST_ALLOWANCE_BYTES`.
    if (!ctx.includeSecrets) {
      return { vault: null, omittedVaultItems: [] };
    }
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
  /** Of `omittedStores`, the tables left out for binary data (listed with that reason as they are met). */
  binaryStores: Set<string>;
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

/**
 * True when the file the walk opened may count as the customer's own content
 * (`AppendOptions.customerContent`): its census store says so, the walk read
 * it through an open folder handle (no link on the way, nothing swapped),
 * every name it has lies inside that same store (`linkedNames`: a site pnpm
 * built hard-links its files to each other, while a hard link to a system
 * store's file, or to another store's, is not content), and its real path lies
 * inside the store's own folder as the walk opened it. Anything short of that
 * is a system store.
 */
async function verifiedCustomerContent(
  entry: CensusEntry,
  file: OpenFile | null,
  storeRealPath: string | null,
  linkedNames: ReadonlyMap<string, number> | null,
): Promise<boolean> {
  if (entry.owner !== "instance" || entry.customerContent !== true) {
    return false;
  }
  if (!file?.anchored || !storeRealPath) {
    return false;
  }
  if (file.info.nlink !== 1 && linkedNames?.get(identityKey(file.info)) !== file.info.nlink) {
    return false;
  }
  const real = await realPathOf(file.handle);
  return real !== null && isInside(real, storeRealPath);
}

async function carryFile(params: {
  state: PackState;
  root: InstanceRoot;
  relPath: string;
  entry: CensusEntry;
  /** Where the walk reached it, valid while its folder is open: an estimate reads a JSON file from here. */
  path: string;
  /** What the walk listed. */
  listed: Stats;
  /** The file, opened and checked by the walk; null for an estimate, which opens nothing it need not. */
  file: OpenFile | null;
  /** The real path of the open folder of the census store this file was reached under. */
  storeRealPath: string | null;
  /** How many names each file with more than one has inside that store (`countLinkedNames`); null outside one. */
  linkedNames: ReadonlyMap<string, number> | null;
}): Promise<void> {
  const { state, root, relPath, entry, file } = params;
  const { ctx, bundle } = state;
  const secret = entry.secret; // secret-scan-ok: a flag or field name, not a credential
  const key = censusKey(entry.store);
  if (secret && !ctx.includeSecrets) {
    state.omittedStores.add(key);
    return;
  }
  if (!isSafeRelativePath(relPath)) {
    return;
  }
  // A file with a credential store's name stays out, and is listed as left
  // out, unless its census entry names that very file and redacts it (the
  // canonical auth store) or calls it policy (a channel's allow-list).
  const named = entry.store.kind === "path" && !entry.store.path.includes("*") && entry.store.path === relPath;
  if (!named && leftOutAsSecret(ctx, relPath, instanceArchivePath("files", root, relPath, secret))) {
    return;
  }
  const sizing = ctx.writer instanceof SizingPartWriter ? ctx.writer : null;
  if (!file && !sizing) {
    return;
  }
  const info = file?.info ?? params.listed;
  const archivePath = instanceArchivePath("files", root, relPath, secret);
  const customerContent = (await verifiedCustomerContent(entry, file, params.storeRealPath, params.linkedNames))
    ? { customerContent: "verified" as const }
    : {};
  // A JSON file redaction may rewrite is read even for an estimate: its size is the rewritten one.
  const redactable =
    !ctx.includeSecrets && relPath.toLowerCase().endsWith(".json") && info.size <= REDACTABLE_JSON_BYTES;
  let data: Buffer | null = null;
  if (info.size <= IN_MEMORY_FILE_BYTES && (!sizing || redactable)) {
    // From a handle checked to be the file listed, never from the path again:
    // the walk's own, or, for an estimate, one opened the same way.
    const opened = file ?? (await openListedFile(params.path, params.listed));
    if (!opened) {
      return;
    }
    try {
      data = await opened.handle.readFile();
    } finally {
      if (!file) {
        await opened.handle.close();
      }
    }
    if (redactable) {
      data = redactJsonFile(data, key);
    }
  }
  let sha256: string;
  let bytes: number;
  if (data) {
    await ctx.writer.append(archivePath, data, customerContent);
    sha256 = sizing ? UNHASHED : sha256Buffer(data);
    bytes = data.length;
  } else if (sizing) {
    // Sized as the backup takes it: from memory up to the in-memory bound, else
    // from disk. Counted per folder under its archive path (the walk's path
    // names an open handle, not a folder anyone could find).
    if (info.size <= IN_MEMORY_FILE_BYTES) {
      await sizing.measureData(archivePath, info.size);
    } else {
      await sizing.measureFile(archivePath, info.size);
    }
    sha256 = UNHASHED;
    bytes = info.size;
  } else {
    // Hashed as the archive takes it, from the same handle: what is hashed is what is carried.
    const hash = createHash("sha256");
    bytes = 0;
    await ctx.writer.appendHandle(file!.handle, info.size, archivePath, {
      ...customerContent,
      onChunk: (chunk) => {
        hash.update(chunk);
        bytes += chunk.length;
      },
    });
    sha256 = hash.digest("hex");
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

function identityKey(info: { dev: number; ino: number }): string {
  return `${info.dev}:${info.ino}`;
}

/** For each file in `folder` with more than one name, how many of its names are inside `folder`. */
async function countLinkedNames(folder: OpenFolder): Promise<Map<string, number>> {
  const names = new Map<string, number>();
  for await (const walked of walkFolder(folder, { openFiles: false, statFiles: true })) {
    if (walked.info && walked.info.nlink > 1) {
      const key = identityKey(walked.info);
      names.set(key, (names.get(key) ?? 0) + 1);
    }
  }
  return names;
}

/**
 * Carries a file or a whole folder that one census entry owns, as the walk
 * listed it (`listed`, reached at `path` through its open parent). A folder is
 * opened and checked before it is read, and every file in it is opened and
 * checked as it is reached (`verified-walk.ts`), so nothing swapped in while
 * the backup runs is followed. An estimate opens no file.
 */
async function carryTree(params: {
  state: PackState;
  path: string;
  listed: Stats;
  root: InstanceRoot;
  relPath: string;
  entry: CensusEntry;
}): Promise<void> {
  const { state, path, listed, root, relPath, entry } = params;
  const openFiles = !(state.ctx.writer instanceof SizingPartWriter);
  if (!listed.isDirectory()) {
    const file = openFiles ? await openListedFile(path, listed) : null;
    try {
      await carryFile({ state, root, relPath, entry, path, listed, file, storeRealPath: null, linkedNames: null });
    } finally {
      await file?.handle.close();
    }
    return;
  }
  if (entry.secret && !state.ctx.includeSecrets) {
    state.omittedStores.add(censusKey(entry.store));
    return;
  }
  const folder = await openFolder(path, listed);
  if (!folder) {
    return;
  }
  try {
    const storeRealPath = folder.anchored ? await realPathOf(folder.handle) : null;
    // A customer's store is listed once first, so a file with several names
    // is known to have them all inside it before it is read.
    const linkedNames =
      openFiles && entry.owner === "instance" && entry.customerContent === true ? await countLinkedNames(folder) : null;
    for await (const walked of walkFolder(folder, { openFiles, statFiles: true })) {
      if (!walked.info) {
        continue;
      }
      await carryFile({
        state,
        root,
        relPath: `${relPath}/${walked.relPath}`,
        entry,
        path: walked.path,
        listed: walked.info,
        file: walked.file,
        storeRealPath,
        linkedNames,
      });
    }
  } finally {
    await folder.handle.close();
  }
}

/** Walks one open folder of a root, letting the most specific census entry decide each entry. */
async function walkRoot(state: PackState, physical: PhysicalRoot, folder: OpenFolder, relDir: string): Promise<void> {
  for (const listed of await listFolder(folder, { statFiles: true })) {
    await yieldTurnIfDue();
    if (!listed.info) {
      continue;
    }
    const relPath = relDir ? `${relDir}/${listed.name}` : listed.name;
    const candidates = physical.roots.map((root) => ({ root, path: relPath }));
    const entry = resolveCensusPathOwner(candidates);
    if (listed.isDirectory && censusHasEntriesBelow(candidates)) {
      const child = await openFolder(listed.path, listed.info);
      if (child) {
        try {
          await walkRoot(state, physical, child, relPath);
        } finally {
          await child.handle.close();
        }
      }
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
      path: listed.path,
      listed: listed.info,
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
    if (root === "state" && path === "usage.db") {
      stripUsageServedModelFromSnapshot(copy);
    }
    if (root === "state" && path === "routing.db") {
      stripReplacedHarnessSettingsFromSnapshot(copy);
    }
    let maskedValues = 0;
    if (ctx.includeSecrets) {
      await finishDatabaseCopy(copy);
    } else {
      const scrub = await redactDatabaseCopy(copy);
      maskedValues = scrub.maskedValues;
      // Tables the scrub could not vouch for are emptied or dropped in the copy, and listed.
      for (const item of scrub.leftOut) {
        ctx.writer.noteLeftOut(
          `${archivePath}#${item.table}`,
          `The ${item.what} ${item.table}: ${item.reason}.`,
          false,
        );
      }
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
  { database: "1p.db", connection: getPlayerOneDb },
  { database: "orchestration.db", connection: getOrchestrationDb },
];

/**
 * A table holding binary data a backup without secrets cannot read for a
 * credential: not carried, named as a secret store left out, and listed.
 */
function leaveOutBinaryTable(state: PackState, entry: CensusEntry, archivePath: string, error: BinaryCellError): void {
  state.omittedStores.add(censusKey(entry.store));
  state.binaryStores.add(censusKey(entry.store));
  state.ctx.writer.noteLeftOut(archivePath, `${error.column} holds binary data: carried only with secrets.`, false);
}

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
      const archivePath = rowDumpArchivePath(database, entry.store.table, entry.secret);
      let result: Awaited<ReturnType<typeof measureTableRows>>;
      try {
        result = await measureTableRows({ db, table: entry.store.table, filter, redact: !ctx.includeSecrets });
      } catch (error) {
        if (error instanceof BinaryCellError) {
          leaveOutBinaryTable(state, entry, archivePath, error);
          continue;
        }
        throw error;
      }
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
        const archivePath = rowDumpArchivePath(database, entry.store.table, entry.secret);
        let result: Awaited<ReturnType<typeof dumpTableRows>>;
        try {
          result = await dumpTableRows({
            db,
            table: entry.store.table,
            filter,
            destinationPath: dump,
            redact: !ctx.includeSecrets,
          });
        } catch (error) {
          await rm(dump, { force: true });
          if (error instanceof BinaryCellError) {
            leaveOutBinaryTable(state, entry, archivePath, error);
            continue;
          }
          throw error;
        }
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
  const state: PackState = { ctx, bundle, omittedStores: new Set(), binaryStores: new Set() };

  const { config, unclassifiedKeys, omittedKeys } = await readCarriedConfig(ctx.includeSecrets);
  bundle.configKeys = Object.keys(config).toSorted();
  bundle.unclassified.push(...unclassifiedKeys.map((key) => `config:${key}`));
  for (const key of omittedKeys) {
    state.omittedStores.add(censusKey({ kind: "configKey", key }));
  }
  await ctx.writer.append(INSTANCE_ARCHIVE_PATHS.config, `${JSON.stringify(config, null, 2)}\n`);

  for (const root of physical) {
    // The root itself was resolved through its links (`physicalRoots`); below it, nothing is followed.
    const folder = await openFolder(root.dir, null);
    if (!folder) {
      continue;
    }
    try {
      await walkRoot(state, root, folder, "");
    } finally {
      await folder.handle.close();
    }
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
  // Named in the export's notes too, not only inside the archive: the
  // operator sees on the Backups page which stores this backup does not hold.
  for (const key of bundle.omitted.secretStores) {
    if (!state.binaryStores.has(key)) {
      ctx.writer.noteOmittedStore(key);
    }
  }

  const primary = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, "utf-8");
  if (ctx.writer instanceof SizingPartWriter) {
    await ctx.writer.measureData(
      INSTANCE_ARCHIVE_PATHS.primary,
      primary.length + (ctx.includeSecrets ? 0 : OMITTED_VAULT_LIST_ALLOWANCE_BYTES),
    );
  } else {
    await ctx.writer.append(INSTANCE_ARCHIVE_PATHS.primary, primary);
  }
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
