// The `instance` applier: stages a full restore's instance part for the boot step.
//
// Everything the `instance` entity carries (config keys, small stores, channel
// state, database snapshots, row dumps) replaces live stores that a running
// process holds open, so none of it is written live. The applier streams each
// carried file out of the archive into a staging directory beside its root
// (`<root>/.restore/<importId>/`, each root staging on itself because a rename
// across the two mounts of a Kubernetes tenant fails with EXDEV), verifies it
// against the bundle's SHA-256, applies the hold to the staged copies, and
// records one journal step per move. After the import's transaction commits,
// `commitPreparedInstanceRestore` writes the journal (`state/.restore/pending.json`)
// and the runtime restarts; `applyPendingRestore` (boot-restore.ts) puts the
// files in place before any store opens.
//
// The vault is the one live write: its items go through the vault's own
// import, which keeps their ids, before the restart.
//
// Plan: planning/backup-restore/full-export-import.md ("Restore", steps 2 to 4).

import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { VERSION } from "../version.js";
import type { ApplyContext, EntityApplier } from "./apply-types.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_TYPE,
  PENDING_RESTORE_JOURNAL_PATH,
  isSafeRelativePath,
  restoreStagingDir,
  type HeldItem,
  type InstanceBundle,
  type PendingRestoreJournal,
  type PendingRestoreStep,
} from "./full-contracts.js";
import { safeStagingPath } from "./import-archive.js";
import { importVaultItems, readVaultItemsJsonl, type VaultImportSummary } from "./instance-vault.js";
import { holdChannelAccountsInConfig, holdWebhookRows } from "./restore-hold.js";
import {
  isRestoreInternalPath,
  resolveRestoreRoots,
  resolveUnderRoot,
  rootDir,
  targetRootFor,
  writeFileDurably,
  type RestoreRootDirs,
} from "./restore-roots.js";

/**
 * What the applier reads the archive through: the `StagedArchive` the apply
 * hands an applier that sets `readsArchive` (`ctx.archive`, the parts read in
 * place), or, where the parts were extracted whole, a view over the staging
 * directory with the same two methods.
 */
export interface InstanceArchiveSource {
  openStream(name: string): Readable | Promise<Readable>;
  readBuffer(name: string): Buffer | Promise<Buffer>;
}

function extractedDirSource(stagingDir: string): InstanceArchiveSource {
  return {
    openStream: (name) => createReadStream(safeStagingPath(stagingDir, name)),
    readBuffer: (name) => readFileSync(safeStagingPath(stagingDir, name)),
  };
}

function archiveSource(ctx: ApplyContext): InstanceArchiveSource {
  const inPlace = (ctx as ApplyContext & { archive?: InstanceArchiveSource }).archive;
  return inPlace ?? extractedDirSource(ctx.stagingDir);
}

/** The staged instance part of one import, waiting for its transaction to commit. */
export interface PreparedInstanceRestore {
  importId: string;
  sourceRuntimeVersion: string;
  includesSecrets: boolean;
  steps: PendingRestoreStep[];
  /** What the staging held: channel accounts, webhooks, phone lines. */
  held: HeldItem[];
  /** What the archive left out because secrets were not ticked. */
  omitted: InstanceBundle["omitted"];
  /** Vault items the vault's own import left out, and why. */
  vaultSkipped: VaultImportSummary["skippedItems"];
}

const preparedByImport = new Map<string, PreparedInstanceRestore>();

/** The state root's database file a phone-line hold is applied to. */
const PHONE_LINES_DB_PATH = "phone-lines.db";
/** The hosted-site mounts file, whose absolute paths name the source's roots. */
const SITE_MOUNTS_PATH = "site-mounts.json";

/** Removes both staging directories of an import. */
export function removeInstanceStaging(importId: string, roots: RestoreRootDirs = resolveRestoreRoots()): void {
  const stagingRel = restoreStagingDir(importId);
  for (const dir of new Set([roots.state, roots.home])) {
    rmSync(resolveUnderRoot(dir, stagingRel), { recursive: true, force: true });
  }
}

/** Streams one archive entry to a staged file, verifying its SHA-256; a mismatch deletes the file and throws. */
async function copyVerified(
  archive: InstanceArchiveSource,
  archivePath: string,
  destination: string,
  sha256: string,
): Promise<void> {
  mkdirSync(dirname(destination), { recursive: true });
  const hash = createHash("sha256");
  const hashing = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(await archive.openStream(archivePath), hashing, createWriteStream(destination));
  if (hash.digest("hex") !== sha256) {
    rmSync(destination, { force: true });
    throw new Error(`instance part integrity: ${archivePath} does not match its checksum`);
  }
}

async function readVerified(archive: InstanceArchiveSource, archivePath: string, sha256: string): Promise<Buffer> {
  const bytes = await archive.readBuffer(archivePath);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`instance part integrity: ${archivePath} does not match its checksum`);
  }
  return bytes;
}

function writeStagedFile(destination: string, content: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content, "utf-8");
}

/** Rewrites absolute paths under the source's roots to the target's, in every string of a JSON value. */
export function rewriteSourceRootPaths(
  value: unknown,
  sourceRoots: InstanceBundle["sourceRoots"],
  roots: RestoreRootDirs,
): unknown {
  const pairs: Array<[string, string]> = (
    [
      [sourceRoots.state.replace(/\/+$/, ""), roots.state],
      [sourceRoots.home.replace(/\/+$/, ""), roots.home],
    ] satisfies Array<[string, string]>
  )
    .filter(([from]) => from.length > 1)
    // Longest first, so a root nested inside the other is matched before it.
    .toSorted((a, b) => b[0].length - a[0].length);
  const rewrite = (text: string): string => {
    for (const [from, to] of pairs) {
      // path-comparison-allow: the source instance's recorded root against paths it recorded itself: one spelling, from another machine, so this machine's home spellings and filesystem do not apply.
      if (text === from || text.startsWith(`${from}/`)) {
        return `${to}${text.slice(from.length)}`;
      }
    }
    return text;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return rewrite(node);
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  return walk(value);
}

function parseJsonLines<T>(bytes: Buffer): T[] {
  return bytes
    .toString("utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function assertBundle(bundle: InstanceBundle): void {
  if (!bundle || bundle.bundleVersion !== 1) {
    throw new Error("instance part: unsupported bundle version");
  }
  for (const entry of [...bundle.files, ...bundle.databases]) {
    if (!isSafeRelativePath(entry.path) || isRestoreInternalPath(entry.path)) {
      throw new Error(`instance part: unsafe path ${entry.path}`);
    }
  }
  for (const key of bundle.configKeys) {
    if (!/^[A-Za-z0-9_$-]+$/.test(key)) {
      throw new Error(`instance part: unsafe config key ${key}`);
    }
  }
}

/** Stages one import's `instance` entity. Registered in `apply.ts`; applied last, after every other entity. */
export const instanceApplier: EntityApplier = {
  type: INSTANCE_ENTITY_TYPE,
  // Streams straight from the parts into `.restore/<importId>/`: nothing is
  // extracted into the import's staging first.
  readsArchive: true,
  exists() {
    // The singleton is never "already there": a full restore replaces the
    // stores it carries, and the fresh check is what guards the target.
    return false;
  },
  async apply(entity, ctx) {
    const importId = ctx.importId;
    if (!importId) {
      throw new Error("instance part: the import id is required to stage it");
    }
    const roots = resolveRestoreRoots();
    if (existsSync(resolveUnderRoot(roots.state, PENDING_RESTORE_JOURNAL_PATH))) {
      throw new Error("a full restore is already waiting for its restart");
    }
    const archive = archiveSource(ctx);
    const bundle = JSON.parse(
      (await archive.readBuffer(entity.path || INSTANCE_ARCHIVE_PATHS.primary)).toString("utf-8"),
    ) as InstanceBundle;
    assertBundle(bundle);

    const stagingRel = restoreStagingDir(importId);
    // Registered before the first write, so a failure part-way removes what
    // was staged along with the rest of the import's undo.
    ctx.fsUndo?.push(() => {
      preparedByImport.delete(importId);
      removeInstanceStaging(importId, roots);
    });
    removeInstanceStaging(importId, roots);

    const steps: PendingRestoreStep[] = [];
    const held: HeldItem[] = [];
    const heldAt = Date.now();

    for (const file of bundle.files) {
      const root = targetRootFor(file.root, roots);
      const from = `${stagingRel}/files/${file.root}/${file.path}`;
      const staged = resolveUnderRoot(rootDir(root, roots), from);
      await copyVerified(archive, file.archivePath, staged, file.sha256);
      if (file.root === "state" && file.path === SITE_MOUNTS_PATH) {
        // Hosted-site mounts name absolute paths under the source's roots.
        const mounts = JSON.parse(readFileSync(staged, "utf-8")) as unknown;
        writeStagedFile(
          staged,
          `${JSON.stringify(rewriteSourceRootPaths(mounts, bundle.sourceRoots, roots), null, 2)}\n`,
        );
      }
      if (file.mode !== null) {
        chmodSync(staged, file.mode & 0o7777);
      }
      steps.push({ kind: "moveFile", root, from, to: file.path });
    }

    for (const database of bundle.databases) {
      const root = targetRootFor(database.root, roots);
      const from = `${stagingRel}/databases/${database.root}/${database.path}`;
      const staged = resolveUnderRoot(rootDir(root, roots), from);
      await copyVerified(archive, database.archivePath, staged, database.sha256);
      // Without secrets a line's key does not travel, so it cannot answer on
      // the target anyway and the checklist lists it to reconnect instead.
      if (root === "state" && database.path === PHONE_LINES_DB_PATH && bundle.includesSecrets) {
        const { holdPhoneLinesInStagedStore } = await import("../voice/telephony/line-store.js");
        for (const lineId of holdPhoneLinesInStagedStore(staged, heldAt)) {
          held.push({ kind: "phoneLine", id: lineId });
        }
      }
      steps.push({ kind: "replaceDatabase", root, from, to: database.path });
    }

    if (bundle.configKeys.length > 0) {
      const config = JSON.parse((await archive.readBuffer(INSTANCE_ARCHIVE_PATHS.config)).toString("utf-8")) as Record<
        string,
        unknown
      >;
      held.push(...holdChannelAccountsInConfig(config));
      const from = `${stagingRel}/config.json`;
      writeStagedFile(resolveUnderRoot(roots.state, from), `${JSON.stringify(config, null, 2)}\n`);
      steps.push({ kind: "mergeConfig", from, keys: bundle.configKeys });
    }

    for (const dump of bundle.rows) {
      const from = `${stagingRel}/rows/${dump.database}/${dump.table}.jsonl`;
      const staged = resolveUnderRoot(roots.state, from);
      if (dump.database === "orchestration.db" && dump.table === "webhook_endpoints") {
        const rows = parseJsonLines<Record<string, unknown>>(
          await readVerified(archive, dump.archivePath, dump.sha256),
        );
        held.push(...holdWebhookRows(rows));
        writeStagedFile(staged, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : ""));
      } else {
        await copyVerified(archive, dump.archivePath, staged, dump.sha256);
      }
      steps.push({ kind: "insertRows", database: dump.database, table: dump.table, from });
    }

    steps.push({ kind: "clearMigrationMarkers", introducedAfter: bundle.sourceRuntimeVersion });

    let vaultSkipped: VaultImportSummary["skippedItems"] = [];
    if (bundle.vault) {
      const items = readVaultItemsJsonl(await readVerified(archive, bundle.vault.archivePath, bundle.vault.sha256));
      vaultSkipped = (await importVaultItems(items)).skippedItems;
    }

    preparedByImport.set(importId, {
      importId,
      sourceRuntimeVersion: bundle.sourceRuntimeVersion,
      includesSecrets: bundle.includesSecrets, // secret-scan-ok: a flag field, not a credential
      steps,
      held,
      omitted: bundle.omitted,
      vaultSkipped,
    });
    return true;
  },
};

/** The staged instance part of an import, if its applier ran in this process. */
export function peekPreparedInstanceRestore(importId: string): PreparedInstanceRestore | null {
  return preparedByImport.get(importId) ?? null;
}

/**
 * After the import's transaction committed: writes the pending-restore
 * journal the boot step reads, and returns what the staging held. Null when
 * the import staged no instance part.
 */
export function commitPreparedInstanceRestore(params: {
  importId: string;
  exportId: string;
  now?: () => Date;
}): PreparedInstanceRestore | null {
  const prepared = preparedByImport.get(params.importId);
  if (!prepared) {
    return null;
  }
  preparedByImport.delete(params.importId);
  const journal: PendingRestoreJournal = {
    v: 1,
    importId: params.importId,
    exportId: params.exportId,
    createdAt: (params.now?.() ?? new Date()).toISOString(),
    sourceRuntimeVersion: prepared.sourceRuntimeVersion,
    targetRuntimeVersion: VERSION,
    steps: prepared.steps,
  };
  const roots = resolveRestoreRoots();
  writeFileDurably(
    resolveUnderRoot(roots.state, PENDING_RESTORE_JOURNAL_PATH),
    `${JSON.stringify(journal, null, 2)}\n`,
  );
  return prepared;
}
