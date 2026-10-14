// What a full restore may write: the census, read on the target.
//
// The `instance` part lists the files, database snapshots, row dumps and
// config keys it carries (`InstanceBundle`), and nothing in the archive may
// widen what a restore writes. So every entry is looked up in the target's own
// census (`census.ts`) and must resolve to the `instance` owner: a file to a
// carried path (never a snapshot, never the vault store, which travels only
// through the vault's own import), a database to a snapshot entry by its exact
// path, a row dump to a carried table of one of the two row-dump databases, a
// config key to a carried top-level key. A secret entry is allowed only when
// the archive says secrets were included. Roots are only `state`, `home` and
// `cfg`.
//
// A path is judged where it lands on this instance too: on a target where the
// config dir is the state dir, `cfg:devices/...` lands in `state/devices/`,
// which the target keeps, so every logical root that shares the landing
// directory is a candidate and the most specific census entry decides, exactly
// as the packer decides on the source.
//
// The applier checks the bundle before it stages anything (`assertBundle` in
// apply-instance.ts), and the boot step checks each journal step again before
// it moves anything (`assertJournalStepAllowed`, boot-restore.ts), so a
// journal written by anything else is held to the same rule.

import {
  CENSUS_BY_KEY,
  ROW_DUMP_DATABASE_PATHS,
  censusConfigEntry,
  censusTableEntry,
  resolveCensusPathOwner,
  type CensusPathCandidate,
} from "./census.js";
import {
  censusKey,
  instanceArchivePath,
  isSafeRelativePath,
  rowDumpArchivePath,
  type CensusEntry,
  type InstanceBundle,
  type InstanceRoot,
  type PendingRestoreStep,
  type RestoreRoot,
  type RowDumpDatabase,
} from "./full-contracts.js";
import { isRestoreInternalPath, targetRootFor, type RestoreRootDirs } from "./restore-roots.js";

const INSTANCE_ROOTS: readonly InstanceRoot[] = ["state", "home", "cfg"];

/** The vault store: carried only through the vault's own export and import, never as a file. */
export const VAULT_STORE_KEY = censusKey({ kind: "path", root: "state", path: "vault.db" });

/** Installed plugins and hooks: carried, but held aside until Go live (restore-hold.ts). */
export const HELD_CODE_STORES = {
  [censusKey({ kind: "path", root: "cfg", path: "extensions" })]: "plugins",
  [censusKey({ kind: "path", root: "cfg", path: "hooks" })]: "hooks",
} as const satisfies Record<string, "plugins" | "hooks">;

/** Names that would reach an object's prototype if used as a key. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** True for a config key a restore refuses whatever the census says: one that reaches an object's prototype. */
export function isPrototypeKey(key: string): boolean {
  return PROTOTYPE_KEYS.has(key);
}

function isInstanceRoot(value: unknown): value is InstanceRoot {
  return typeof value === "string" && (INSTANCE_ROOTS as readonly string[]).includes(value);
}

function isRowDumpDatabase(value: unknown): value is RowDumpDatabase {
  return typeof value === "string" && Object.hasOwn(ROW_DUMP_DATABASE_PATHS, value);
}

/** The logical roots that are the directory `landing` on this instance. */
export function logicalRootsAt(landing: RestoreRoot, roots: RestoreRootDirs): InstanceRoot[] {
  const dirOf = (root: RestoreRoot): string => (root === "state" ? roots.state : roots.home);
  return INSTANCE_ROOTS.filter((root) => dirOf(targetRootFor(root, roots)) === dirOf(landing));
}

function pathCandidates(path: string, roots: readonly InstanceRoot[]): CensusPathCandidate[] {
  return [...new Set(roots)].map((root) => ({ root, path }));
}

/**
 * True when `entry` is a store left out of a store the `instance` part carries:
 * the folder above it travels, and it does not (a browser profile's caches).
 * Player One carried such a store before the census named it, so an archive that
 * holds one was made by an earlier version, and its refusal says so.
 */
function leftOutOfCarriedStore(entry: CensusEntry, path: string, roots: readonly InstanceRoot[]): boolean {
  if ((entry.owner !== "leave" && entry.owner !== "rebuild") || entry.store.kind !== "path") {
    return false;
  }
  const depth = entry.store.path.split("/").length;
  if (depth < 2) {
    return false;
  }
  const parent = path
    .split("/")
    .slice(0, depth - 1)
    .join("/");
  return resolveCensusPathOwner(pathCandidates(parent, roots))?.owner === "instance";
}

/** The census entry a carried file resolves to, or why a restore may not write it (`leftOut`: a store left out of a carried one). */
export function resolveRestorableFile(
  root: unknown,
  path: unknown,
  options: { includesSecrets: boolean; roots: RestoreRootDirs },
): { entry: CensusEntry } | { problem: string; leftOut?: CensusEntry } {
  if (!isInstanceRoot(root)) {
    return { problem: `unknown root ${String(root)}` };
  }
  if (typeof path !== "string" || !isSafeRelativePath(path) || isRestoreInternalPath(path)) {
    return { problem: `unsafe path ${String(path)}` };
  }
  // Judged as the source named it, and again where it lands here.
  const landing = targetRootFor(root, options.roots);
  const own = resolveCensusPathOwner(pathCandidates(path, [root]));
  const landed = resolveCensusPathOwner(pathCandidates(path, [root, ...logicalRootsAt(landing, options.roots)]));
  for (const entry of [own, landed]) {
    if (!entry) {
      return { problem: `${root}:${path} is not a store the census names` };
    }
    const key = censusKey(entry.store);
    if (leftOutOfCarriedStore(entry, path, [root])) {
      return { problem: `${root}:${path} is not restored: ${entry.reason}`, leftOut: entry };
    }
    if (entry.owner !== "instance" || entry.snapshot === true || key === VAULT_STORE_KEY) {
      return { problem: `${root}:${path} belongs to ${key}, which a restore never writes as a file` };
    }
    if (entry.secret && !options.includesSecrets) {
      return { problem: `${root}:${path} is a secret store, and the backup says secrets were not included` };
    }
  }
  return { entry: own! };
}

/** Every reason the bundle asks for a write the census does not allow; empty when it may be restored. */
export function bundleCensusProblems(bundle: InstanceBundle, roots: RestoreRootDirs): string[] {
  const problems: string[] = [];
  const includesSecrets = bundle.includesSecrets === true; // secret-scan-ok: a flag field, not a credential
  // Files of a store Player One now leaves out (a browser's caches): one line per
  // store, however many files, so the reason is what the operator reads.
  const leftOut = new Map<string, { entry: CensusEntry; files: number; example: string }>();
  for (const file of Array.isArray(bundle.files) ? bundle.files : []) {
    const resolved = resolveRestorableFile(file?.root, file?.path, { includesSecrets, roots });
    if ("problem" in resolved && resolved.leftOut) {
      const key = censusKey(resolved.leftOut.store);
      const seen = leftOut.get(key);
      leftOut.set(key, {
        entry: resolved.leftOut,
        files: (seen?.files ?? 0) + 1,
        example: seen?.example ?? `${String(file.root)}:${String(file.path)}`,
      });
      continue;
    }
    if ("problem" in resolved) {
      problems.push(`file: ${resolved.problem}`);
      continue;
    }
    const key = censusKey(resolved.entry.store);
    if (file.censusKey !== key || file.secret !== resolved.entry.secret) {
      problems.push(`file: ${file.root}:${file.path} is listed under ${String(file.censusKey)}, not ${key}`);
      continue;
    }
    if (file.archivePath !== instanceArchivePath("files", file.root, file.path, resolved.entry.secret)) {
      problems.push(`file: ${file.root}:${file.path} is read from an unexpected archive path`);
    }
  }
  problems.unshift(
    ...[...leftOut.values()].map(({ entry, files, example }) => {
      const store = entry.store.kind === "path" ? `${entry.store.root}:${entry.store.path}` : censusKey(entry.store);
      return `file: this backup holds ${files === 1 ? "a file" : `${files} files`} under ${store} (${example}), which Player One no longer backs up or restores: ${entry.reason} The backup was made by an earlier version of Player One; make a new backup on the old instance and restore that one.`;
    }),
  );
  for (const database of Array.isArray(bundle.databases) ? bundle.databases : []) {
    const root: unknown = database?.root;
    const path: unknown = database?.path;
    const entry =
      isInstanceRoot(root) && typeof path === "string" && isSafeRelativePath(path)
        ? CENSUS_BY_KEY.get(censusKey({ kind: "path", root, path }))
        : undefined;
    const label = `${String(root)}:${String(path)}`;
    if (!entry || entry.owner !== "instance" || entry.snapshot !== true) {
      problems.push(`database: ${label} is not a database the census snapshots`);
      continue;
    }
    if (entry.secret && !includesSecrets) {
      problems.push(`database: ${label} is secret, and the backup says secrets were not included`);
      continue;
    }
    if (
      database.censusKey !== censusKey(entry.store) ||
      database.archivePath !== instanceArchivePath("databases", root as InstanceRoot, path as string, entry.secret)
    ) {
      problems.push(`database: ${label} is listed under an unexpected key or archive path`);
    }
  }
  for (const dump of Array.isArray(bundle.rows) ? bundle.rows : []) {
    const database: unknown = dump?.database;
    const table: unknown = dump?.table;
    const label = `${String(database)}:${String(table)}`;
    if (!isRowDumpDatabase(database) || typeof table !== "string") {
      problems.push(`rows: ${label} is not a table of a row-dump database`);
      continue;
    }
    const entry = censusTableEntry(database, table);
    if (!entry || entry.owner !== "instance") {
      problems.push(`rows: ${label} is not a table the census carries`);
      continue;
    }
    if (entry.secret && !includesSecrets) {
      problems.push(`rows: ${label} is secret, and the backup says secrets were not included`);
      continue;
    }
    if (
      dump.censusKey !== censusKey(entry.store) ||
      dump.archivePath !== rowDumpArchivePath(database, table, entry.secret)
    ) {
      problems.push(`rows: ${label} is listed under an unexpected key or archive path`);
    }
  }
  for (const key of Array.isArray(bundle.configKeys) ? bundle.configKeys : []) {
    const entry = typeof key === "string" && !isPrototypeKey(key) ? censusConfigEntry(key) : undefined;
    if (entry?.owner !== "instance") {
      problems.push(`config: ${String(key)} is not a config key the census carries`);
    } else if (entry.secret && !includesSecrets) {
      problems.push(
        `config: ${String(key)} is secret: it travels only in a backup with secrets, and the backup says secrets were not included`,
      );
    }
  }
  if (bundle.vault && !includesSecrets) {
    problems.push("vault: the backup carries vault items but says secrets were not included");
  }
  return problems;
}

/**
 * The boot step's own check of one journal step, before it touches anything:
 * a move lands only on a carried path, a database replacement only on a
 * snapshot entry, a row dump only in a carried table, a config merge only of
 * carried keys. Throws with the reason; the boot step reports the step as
 * failed and goes on.
 */
export function assertJournalStepAllowed(step: PendingRestoreStep, roots: RestoreRootDirs): void {
  switch (step.kind) {
    case "moveFile": {
      if (step.root !== "state" && step.root !== "home") {
        throw new Error(`restore step refused: unknown root ${String(step.root)}`);
      }
      if (typeof step.to !== "string" || !isSafeRelativePath(step.to) || isRestoreInternalPath(step.to)) {
        throw new Error(`restore step refused: unsafe path ${String(step.to)}`);
      }
      const entry = resolveCensusPathOwner(pathCandidates(step.to, logicalRootsAt(step.root, roots)));
      const key = entry ? censusKey(entry.store) : null;
      if (!entry || entry.owner !== "instance" || entry.snapshot === true || key === VAULT_STORE_KEY) {
        throw new Error(`restore step refused: ${step.root}:${step.to} is not a path a restore writes`);
      }
      return;
    }
    case "replaceDatabase": {
      if (step.root !== "state" && step.root !== "home") {
        throw new Error(`restore step refused: unknown root ${String(step.root)}`);
      }
      const snapshot = logicalRootsAt(step.root, roots).some((root) => {
        const entry =
          typeof step.to === "string" && isSafeRelativePath(step.to)
            ? CENSUS_BY_KEY.get(censusKey({ kind: "path", root, path: step.to }))
            : undefined;
        return entry?.owner === "instance" && entry.snapshot === true;
      });
      if (!snapshot) {
        throw new Error(`restore step refused: ${step.root}:${String(step.to)} is not a database a restore replaces`);
      }
      return;
    }
    case "insertRows": {
      const entry = isRowDumpDatabase(step.database) ? censusTableEntry(step.database, step.table) : undefined;
      if (entry?.owner !== "instance") {
        throw new Error(
          `restore step refused: ${String(step.database)}:${String(step.table)} is not a table a restore fills`,
        );
      }
      return;
    }
    case "mergeConfig": {
      const refused = (Array.isArray(step.keys) ? step.keys : []).filter(
        (key) => typeof key !== "string" || isPrototypeKey(key) || censusConfigEntry(key)?.owner !== "instance",
      );
      if (!Array.isArray(step.keys) || refused.length > 0) {
        throw new Error(`restore step refused: config keys a restore never merges: ${refused.map(String).join(", ")}`);
      }
      return;
    }
    case "clearMigrationMarkers":
      return;
  }
  throw new Error(`restore step refused: unknown kind ${String((step as { kind?: unknown }).kind)}`);
}
