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
// Nothing in the archive widens what this writes. Every entry the bundle lists
// must resolve through this instance's census to the `instance` owner
// (restore-census.ts), and only a full restore (the background apply passes a
// hold) may stage the part at all. Installed plugins and hooks are kept aside
// until Go live, and the rows that grant access arrive held or revoked:
// webhook endpoints disabled, API keys revoked to be reissued, A2A pairings
// only when this instance serves the source's A2A origin, never the source's
// own identity row or service key.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore", steps 2 to 4).

import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { isPlatformOwnedProfile } from "../agents/auth-profiles/credential-state.js";
import type { AuthProfileCredential, MachineSignInCredential } from "../agents/auth-profiles/types.js";
import { markIdentityRecheckDue } from "../agents/harnesses/machine-sign-in-identity.js";
import { keepTargetProviderMetaKey } from "../agents/providers/store.js";
import { shouldAutostart, type AutostartCandidate } from "../agents/tools/host-app/reconciler.js";
import { PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, PLAYER_ONE_PLAN_META_KEY } from "../canon/player-one-plans.js";
import { instanceSpaceNames, MEMORY_SPACES_TABLE, restorableConnectedRows } from "../memory-space-registry/restore.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { remapRestoredOperatorParticipationRows } from "../sidebar/operator-participation.js";
import { VERSION } from "../version.js";
import type { ApplyContext, EntityApplier } from "./apply-types.js";
import { withRestoredContactAvatars } from "./contact-list-pictures.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_ID,
  INSTANCE_ENTITY_TYPE,
  PENDING_RESTORE_JOURNAL_PATH,
  censusKey,
  isSafeRelativePath,
  restoreStagingDir,
  type HeldItem,
  type InstanceBundle,
  type PendingRestoreJournal,
  type PendingRestoreStep,
} from "./full-contracts.js";
import { safeStagingPath } from "./import-archive.js";
import { importVaultItems, readVaultItemsJsonl, type VaultImportSummary } from "./instance-vault.js";
import { HELD_CODE_STORES, bundleCensusProblems, isPrototypeKey, resolveRestorableFile } from "./restore-census.js";
import {
  heldCodeStagingDir,
  heldItemName,
  heldSecretProviders,
  holdA2aGrantRows,
  holdApiKeyRows,
  holdChannelAccountsInConfig,
  holdHooksInConfig,
  holdWebhookRows,
  sameA2aOrigin,
  withoutSelfPeerRows,
} from "./restore-hold.js";
import {
  RESTORE_HOLD_MARKER_PATH,
  mkdirParentUnderRoot,
  assertNoSymlinkBelow,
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
  /** API keys that arrive revoked, by name, to be reissued. */
  revokedApiKeys: string[];
  /** True when the source's A2A pairings stayed behind, because this instance serves another A2A origin. */
  a2aLeftBehind: boolean;
  /** Public addresses of hosted apps, which stay with the source. */
  hostedAppAddresses: string[];
  /**
   * The registry ids of the memories connected from an account that the
   * restore brings: connected rows in the archive's own dump that name none of
   * the instance's own spaces. The only ones whose places the import writes.
   */
  connectedMemoryIds: string[];
}

const preparedByImport = new Map<string, PreparedInstanceRestore>();

/** The state root's database file a phone-line hold is applied to. */
const PHONE_LINES_DB_PATH = "phone-lines.db";
const PROVIDERS_DB_PATH = "providers.db";
/** The hosted-site mounts file, whose absolute paths name the source's roots. */
const SITE_MOUNTS_PATH = "site-mounts.json";
/** The canonical auth store, where the target keeps its own platform credentials. */
const AUTH_PROFILES_PATH = "agents/default/agent/auth-profiles.json";

/** Removes both staging directories of an import, and the plugins and hooks it kept aside. */
export function removeInstanceStaging(importId: string, roots: RestoreRootDirs = resolveRestoreRoots()): void {
  for (const rel of [restoreStagingDir(importId), heldCodeStagingDir(importId)]) {
    for (const dir of new Set([roots.state, roots.home])) {
      const abs = resolveUnderRoot(dir, rel);
      assertNoSymlinkBelow(dir, abs);
      rmSync(abs, { recursive: true, force: true });
    }
  }
}

/** Write flags that never follow a link at the file itself (`O_NOFOLLOW` where the platform has it). */
const STAGED_FILE_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);

/** Opens a staged file for writing under a root: no link on the way, none at the file. */
function openStagedFile(dir: string, destination: string): number {
  mkdirParentUnderRoot(dir, destination);
  return openSync(destination, STAGED_FILE_FLAGS, 0o600);
}

/** Streams one archive entry to a staged file, verifying its SHA-256; a mismatch deletes the file and throws. */
async function copyVerified(
  archive: InstanceArchiveSource,
  archivePath: string,
  dir: string,
  destination: string,
  sha256: string,
): Promise<void> {
  const fd = openStagedFile(dir, destination);
  const hash = createHash("sha256");
  const hashing = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(await archive.openStream(archivePath), hashing, createWriteStream(destination, { fd }));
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

function writeStagedFile(dir: string, destination: string, content: string): void {
  const fd = openStagedFile(dir, destination);
  try {
    writeFileSync(fd, content, "utf-8");
  } finally {
    closeSync(fd);
  }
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

/** Refuses a bundle that asks for anything the census does not give the `instance` owner. */
export function assertBundle(bundle: InstanceBundle, roots: RestoreRootDirs): void {
  if (!bundle || bundle.bundleVersion !== 1) {
    throw new Error("instance part: unsupported bundle version");
  }
  const problems = bundleCensusProblems(bundle, roots);
  if (problems.length > 0) {
    throw new Error(`instance part: ${problems.slice(0, 5).join("; ")}`);
  }
}

/**
 * The hosted-site registry as this instance takes it: every site's folder
 * inside its workspace, the source's paths rewritten to this instance's roots,
 * and no public address (an address belongs to the source's deployment and is
 * given again here). Lists the apps that would autostart, which the hold keeps
 * down until Go live, and the addresses left with the source.
 */
export function prepareRestoredSiteMounts(
  mounts: unknown,
  sourceRoots: InstanceBundle["sourceRoots"],
  roots: RestoreRootDirs,
): { mounts: Record<string, unknown>; heldApps: string[]; heldAppNames: Record<string, string>; addresses: string[] } {
  if (!mounts || typeof mounts !== "object" || Array.isArray(mounts)) {
    throw new Error("instance part: the hosted-site registry is not a registry");
  }
  const heldApps: string[] = [];
  const heldAppNames: Record<string, string> = {};
  const addresses: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(rewriteSourceRootPaths(mounts, sourceRoots, roots) as object)) {
    if (isPrototypeKey(id) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`instance part: hosted site ${id} is not a site`);
    }
    const mount = { ...(raw as Record<string, unknown>) };
    const dirPath = mount.dirPath;
    if (dirPath !== undefined && dirPath !== "" && (typeof dirPath !== "string" || !isSafeRelativePath(dirPath))) {
      throw new Error(`instance part: hosted site ${id} serves a folder outside its workspace`);
    }
    const app = mount.app && typeof mount.app === "object" ? { ...(mount.app as Record<string, unknown>) } : null;
    if (app?.urlBinding && typeof app.urlBinding === "object") {
      const domain = (app.urlBinding as { domain?: unknown }).domain;
      if (typeof domain === "string" && domain) {
        addresses.push(domain);
      }
      delete app.urlBinding;
    }
    if (app) {
      mount.app = app;
    }
    if (shouldAutostart(mount as AutostartCandidate)) {
      heldApps.push(id);
      const name = heldItemName(mount.name, id);
      if (name) {
        heldAppNames[id] = name;
      }
    }
    out[id] = mount;
  }
  return { mounts: out, heldApps, heldAppNames, addresses };
}

/**
 * The canonical auth store as this instance takes it: the source's platform
 * credentials (its own infrastructure keys, which name vault items the vault
 * import never brings) replaced by this instance's own.
 */
export function keepTargetPlatformProfiles(staged: unknown, live: unknown): unknown {
  const profilesOf = (store: unknown): Record<string, unknown> => {
    const profiles = store && typeof store === "object" ? (store as { profiles?: unknown }).profiles : undefined;
    return profiles && typeof profiles === "object" && !Array.isArray(profiles)
      ? (profiles as Record<string, unknown>)
      : {};
  };
  const managed = (id: string, credential: unknown): boolean =>
    Boolean(credential) &&
    typeof credential === "object" &&
    isPlatformOwnedProfile(id, credential as AuthProfileCredential);
  if (!staged || typeof staged !== "object" || Array.isArray(staged)) {
    return staged;
  }
  const profiles: Record<string, unknown> = {};
  for (const [id, credential] of Object.entries(profilesOf(staged))) {
    if (!managed(id, credential)) {
      profiles[id] = credential;
    }
  }
  for (const [id, credential] of Object.entries(profilesOf(live))) {
    if (managed(id, credential)) {
      profiles[id] = credential;
    }
  }
  return { ...(staged as Record<string, unknown>), profiles };
}

/**
 * The restored auth store with every sign-in held on a computer marked for an identity recheck
 * (`identityRecheckDue`): it was copied from elsewhere, so who is signed in there is read again on this installation
 * before a session starts on it. Only `machine` entries are touched; their secrets are none.
 */
export function markRestoredMachineSignIns(store: unknown): unknown {
  if (!store || typeof store !== "object" || Array.isArray(store)) {
    return store;
  }
  const raw = (store as { profiles?: unknown }).profiles;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return store;
  }
  const profiles: Record<string, unknown> = {};
  for (const [id, credential] of Object.entries(raw as Record<string, unknown>)) {
    profiles[id] =
      credential && typeof credential === "object" && (credential as { type?: unknown }).type === "machine"
        ? markIdentityRecheckDue(credential as MachineSignInCredential)
        : credential;
  }
  return { ...(store as Record<string, unknown>), profiles };
}

function readJsonOrNull(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as unknown;
  } catch {
    return null;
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
    if (entity.id !== INSTANCE_ENTITY_ID) {
      throw new Error(`instance part: unexpected entity id ${entity.id}`);
    }
    const importId = ctx.importId;
    if (!importId) {
      throw new Error("instance part: the import id is required to stage it");
    }
    if (!ctx.hold) {
      // Only the full restore (startApply, after its fresh check) passes a
      // hold; an import of chosen items never stages the instance part.
      throw new Error("instance part: only a full restore into a fresh instance stages it");
    }
    const roots = resolveRestoreRoots();
    if (existsSync(resolveUnderRoot(roots.state, PENDING_RESTORE_JOURNAL_PATH))) {
      throw new Error("a full restore is already waiting for its restart");
    }
    const archive = archiveSource(ctx);
    const bundle = JSON.parse(
      (await archive.readBuffer(entity.path || INSTANCE_ARCHIVE_PATHS.primary)).toString("utf-8"),
    ) as InstanceBundle;
    assertBundle(bundle, roots);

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
    const heldCode = new Map<string, Extract<HeldItem, { kind: "installedCode" }>>();
    let hostedAppAddresses: string[] = [];

    for (const file of bundle.files) {
      const resolved = resolveRestorableFile(file.root, file.path, { includesSecrets: bundle.includesSecrets, roots }); // secret-scan-ok: a flag field, not a credential
      if ("problem" in resolved) {
        throw new Error(`instance part: ${resolved.problem}`);
      }
      const root = targetRootFor(file.root, roots);
      const dir = rootDir(root, roots);
      const store = resolved.entry.store.kind === "path" ? resolved.entry.store.path : "";
      const codeStore = (HELD_CODE_STORES as Record<string, "plugins" | "hooks">)[censusKey(resolved.entry.store)];
      if (codeStore) {
        // An installed plugin or hook runs code: kept aside, put in place at Go live.
        const name = file.path.slice(store.length + 1).split("/")[0];
        const staged = resolveUnderRoot(dir, `${heldCodeStagingDir(importId)}/${file.path}`);
        await copyVerified(archive, file.archivePath, dir, staged, file.sha256);
        if (file.mode !== null) {
          chmodSync(staged, file.mode & 0o777);
        }
        if (name) {
          heldCode.set(`${codeStore}:${name}`, { kind: "installedCode", store: codeStore, name });
        }
        continue;
      }
      const from = `${stagingRel}/files/${file.root}/${file.path}`;
      const staged = resolveUnderRoot(dir, from);
      await copyVerified(archive, file.archivePath, dir, staged, file.sha256);
      if (file.root === "state" && file.path === SITE_MOUNTS_PATH) {
        // Hosted-site mounts name absolute paths under the source's roots.
        const prepared = prepareRestoredSiteMounts(
          JSON.parse(readFileSync(staged, "utf-8")) as unknown,
          bundle.sourceRoots,
          roots,
        );
        writeStagedFile(dir, staged, `${JSON.stringify(prepared.mounts, null, 2)}\n`);
        held.push(
          ...prepared.heldApps.map((id): HeldItem => {
            const name = prepared.heldAppNames[id];
            return { kind: "hostedApp", id, ...(name ? { name } : {}) };
          }),
        );
        hostedAppAddresses = prepared.addresses;
      }
      if (file.root === "home" && file.path === AUTH_PROFILES_PATH) {
        // Note: `boot-restore.ts` removes any stale target `auth-profiles.arc.json`
        // sidecar when moving this staged store into place, so restoring an older
        // pre-`arcFormat` backup never grafts the target's old sidecar onto it.
        const live = readJsonOrNull(resolveUnderRoot(dir, AUTH_PROFILES_PATH));
        const merged = markRestoredMachineSignIns(
          keepTargetPlatformProfiles(JSON.parse(readFileSync(staged, "utf-8")) as unknown, live),
        );
        writeStagedFile(dir, staged, `${JSON.stringify(merged, null, 2)}\n`);
      }
      if (file.mode !== null) {
        // Permission bits only: a restore never makes a file setuid or setgid.
        chmodSync(staged, file.mode & 0o777);
      }
      steps.push({ kind: "moveFile", root, from, to: file.path });
    }
    held.push(...heldCode.values());

    for (const database of bundle.databases) {
      const root = targetRootFor(database.root, roots);
      const dir = rootDir(root, roots);
      const from = `${stagingRel}/databases/${database.root}/${database.path}`;
      const staged = resolveUnderRoot(dir, from);
      await copyVerified(archive, database.archivePath, dir, staged, database.sha256);
      // Without secrets a line's key does not travel, so it cannot answer on
      // the target anyway and the checklist lists it to reconnect instead.
      // The Player One AI plan marker (`meta.planCheck`: the revision handled, the plans the operator removed) is this
      // install's, like its platform accounts (`keepTargetPlatformProfiles`): the source's would replay its own state.
      if (root === "state" && database.path === PROVIDERS_DB_PATH) {
        keepTargetProviderMetaKey(
          staged,
          resolveUnderRoot(dir, database.path),
          PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
          PLAYER_ONE_PLAN_META_KEY,
        );
      }
      if (root === "state" && database.path === PHONE_LINES_DB_PATH && bundle.includesSecrets) {
        const { holdPhoneLinesWithNamesInStagedStore } = await import("../voice/telephony/line-store.js");
        for (const line of holdPhoneLinesWithNamesInStagedStore(staged, heldAt)) {
          const name = heldItemName(line.name, line.id);
          held.push({ kind: "phoneLine", id: line.id, ...(name ? { name } : {}) });
        }
      }
      steps.push({ kind: "replaceDatabase", root, from, to: database.path });
    }

    if (bundle.configKeys.length > 0) {
      const archived = JSON.parse(
        (await archive.readBuffer(INSTANCE_ARCHIVE_PATHS.config)).toString("utf-8"),
      ) as unknown;
      // Only the keys the bundle lists, each one the census carries (assertBundle).
      const config: Record<string, unknown> = {};
      for (const key of bundle.configKeys) {
        if (archived && typeof archived === "object" && Object.hasOwn(archived, key)) {
          config[key] = (archived as Record<string, unknown>)[key];
        }
      }
      held.push(...holdChannelAccountsInConfig(config));
      held.push(...holdHooksInConfig(config));
      held.push(...heldSecretProviders(config));
      const from = `${stagingRel}/config.json`;
      writeStagedFile(roots.state, resolveUnderRoot(roots.state, from), `${JSON.stringify(config, null, 2)}\n`);
      steps.push({ kind: "mergeConfig", from, keys: Object.keys(config) });
    }

    // A2A pairings name this instance by its A2A origin; they are restored
    // only where that origin is the same, and otherwise re-paired.
    const a2aHere = sameA2aOrigin(bundle.sourceA2aOrigin, resolveA2aExpectedOrigin());
    let a2aLeftBehind = false;
    let revokedApiKeys: string[] = [];
    let connectedMemoryIds: string[] = [];
    const writeRows = (staged: string, rows: Array<Record<string, unknown>>): void => {
      writeStagedFile(
        roots.state,
        staged,
        rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : ""),
      );
    };
    for (const dump of bundle.rows) {
      if (dump.database === "1p.db" && dump.table.startsWith("a2a_") && !a2aHere) {
        a2aLeftBehind ||= dump.table === "a2a_peers" && dump.rowCount > 0;
        continue;
      }
      const from = `${stagingRel}/rows/${dump.database}/${dump.table}.jsonl`;
      const staged = resolveUnderRoot(roots.state, from);
      const readRows = async () =>
        parseJsonLines<Record<string, unknown>>(await readVerified(archive, dump.archivePath, dump.sha256));
      if (dump.database === "orchestration.db" && dump.table === "webhook_endpoints") {
        const rows = await readRows();
        held.push(...holdWebhookRows(rows));
        writeRows(staged, rows);
      } else if (dump.database === "1p.db" && dump.table === "api_keys") {
        const keys = holdApiKeyRows(await readRows(), heldAt);
        revokedApiKeys = keys.revoked; // secret-scan-ok: key names, not credentials
        writeRows(staged, keys.rows);
      } else if (dump.database === "1p.db" && dump.table === "a2a_peers") {
        // Never the source's own identity: this instance keeps its own.
        writeRows(staged, withoutSelfPeerRows(await readRows()));
      } else if (dump.database === "1p.db" && dump.table === "a2a_grants") {
        // A paired instance is let in only after Go live.
        const rows = await readRows();
        held.push(...holdA2aGrantRows(rows));
        writeRows(staged, rows);
      } else if (dump.database === "1p.db" && dump.table === MEMORY_SPACES_TABLE) {
        // Only connected rows that name none of the instance's own spaces, this
        // import's among them (written above, in this transaction), go to the
        // boot step; their ids are the only connected memories whose places
        // the import writes (`import-connected-memories.ts`).
        const rows = restorableConnectedRows(
          await readRows(),
          instanceSpaceNames(getPlayerOneDb(), getOrchestrationDb()),
        );
        connectedMemoryIds = rows.map((row) => String(row.id));
        writeRows(staged, rows);
      } else if (dump.database === "1p.db" && dump.table === "session_operator_last") {
        // Single-person backups restored onto another Arc carry the source's user
        // id (`devices/auth-users.json` stays target-owned); remap that sole id to
        // this Arc's primary owner while keeping multi-person dumps per-person.
        writeRows(staged, remapRestoredOperatorParticipationRows(await readRows(), getPlayerOneDb()));
      } else if (dump.database === "orchestration.db" && dump.table === "contacts") {
        // Contacts in no list: no picture travels with them, so a row keeps
        // only a picture it may show here (contact-list-pictures.ts).
        writeRows(staged, withRestoredContactAvatars(await readRows()));
      } else {
        await copyVerified(archive, dump.archivePath, roots.state, staged, dump.sha256);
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
      revokedApiKeys,
      a2aLeftBehind,
      hostedAppAddresses,
      connectedMemoryIds,
    });
    return true;
  },
};

/** The staged instance part of an import, if its applier ran in this process. */
export function peekPreparedInstanceRestore(importId: string): PreparedInstanceRestore | null {
  return preparedByImport.get(importId) ?? null;
}

/** What the hold marker records: the import whose hold it is, so a boot can tell a marker no hold owns. */
export interface RestoreHoldMarker {
  importId: string;
  createdAt: string;
}

/**
 * After the import's transaction committed: records the hold (`recordHold`,
 * before anything else, so the marker always has a hold to answer to), then
 * writes the hold marker and the pending-restore journal the boot step reads,
 * and returns what the staging held. Null when the import staged no instance
 * part. If the marker or the journal cannot be written, the marker is removed
 * again with the staged files, so a restore that will not happen holds
 * nothing down; whatever `recordHold` recorded is the caller's to settle.
 */
export function commitPreparedInstanceRestore(params: {
  importId: string;
  exportId: string;
  now?: () => Date;
  recordHold?: (prepared: PreparedInstanceRestore) => void;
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
  params.recordHold?.(prepared);
  const markerPath = resolveUnderRoot(roots.state, RESTORE_HOLD_MARKER_PATH);
  const journalPath = resolveUnderRoot(roots.state, PENDING_RESTORE_JOURNAL_PATH);
  try {
    // The hold first: from here until Go live no channel account starts and no
    // hosted app autostarts, whatever the restored config says.
    const marker: RestoreHoldMarker = { importId: params.importId, createdAt: journal.createdAt };
    writeFileDurably(markerPath, `${JSON.stringify(marker)}\n`);
    writeFileDurably(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  } catch (error) {
    for (const path of [journalPath, markerPath]) {
      rmSync(path, { force: true });
    }
    // Only the instance part's own staging: plugins kept aside stay for Go
    // live, which the recorded hold still lists.
    for (const dir of new Set([roots.state, roots.home])) {
      rmSync(resolveUnderRoot(dir, restoreStagingDir(params.importId)), { recursive: true, force: true });
    }
    throw error;
  }
  return prepared;
}
