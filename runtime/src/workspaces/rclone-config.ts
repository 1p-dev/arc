/**
 * The gateway's own rclone config file.
 *
 * Google Drive is configless: its remote is built as a connection string in the
 * argv of a short-lived child, so no token ever reaches a file. Every other
 * provider -- Dropbox, OneDrive, Box, SharePoint and the credential-form ones
 * -- is a NAMED remote, and a named remote lives in an rclone config file with
 * its token in it. Until 2026-09-13 that file belonged to the `rclone-rcd`
 * sidecar: the connect path created the section over the rc API (`config/create`)
 * and the daemon wrote it onto its own PVC subPath, which the gateway container
 * cannot see. Removing the sidecar therefore stranded every non-Drive tenant.
 *
 * So the gateway keeps the file itself, at `<stateDir>/rclone/rclone.conf`
 * (never a literal path: the state dir is /data/state on a k8s tenant and
 * something else on every other kind of host, so it comes from the canon
 * resolver through `resolveRcloneChildPaths`). The rules it is held to are the
 * ones the vault and the voice credentials are held to, because the contents
 * are the same kind of thing:
 *
 *   - owner-only, mode 0600, and a file that is group or world readable is
 *     REFUSED rather than used -- naming the path and the expected mode, never
 *     the contents;
 *   - written atomically, temp file then rename, so a crash mid-write cannot
 *     leave a half-parsed section behind;
 *   - changed only where it has to be: a file that cannot be read, is not UTF-8
 *     or is encrypted is refused and left alone, never taken for an empty one,
 *     and a change to one remote keeps every other byte (`rclone-config-text.ts`);
 *   - never logged, never quoted into an error. Errors here name keys and
 *     paths; the values are tokens.
 *
 * The file is also written by rclone itself: a child given `--config=<path>`
 * saves a refreshed OAuth token back into it, which is exactly what we want
 * (the refresh survives the process) and is why {@link hardenRcloneConfigMode}
 * re-asserts the mode after a run rather than trusting rclone's umask.
 *
 * Format: rclone's config is INI. One `[section]` per remote, `key = value` to
 * end of line, no continuations. A token is a single-line JSON object, so a
 * value carrying a newline is a bug we refuse rather than a case we escape.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { createAsyncLock, writeTextAtomic } from "../infra/json-files.js";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import type { RcloneChildPaths } from "./rclone-child.js";
import {
  appendRcloneConfigBlock,
  isEncryptedRcloneConfig,
  rcloneSectionNameOf,
  replaceRcloneConfigSection,
} from "./rclone-config-text.js";

/** Owner read/write and nothing else. The vault's discipline, for the same reason. */
export const RCLONE_CONFIG_MODE = 0o600;

/** Bits that must not be set: group and world, read or write or execute. */
const OPEN_MODE_BITS = 0o077;

export type RcloneConfigSection = Record<string, string>;

/** Section name to its key/value pairs, in the order the file carries them. */
export type RcloneConfigSections = Map<string, RcloneConfigSection>;

/** Environment variables the chart sets when it mounts the sidecar's old PVC. */
export const RCLONE_LEGACY_CONFIG_PATH_ENV = "RCLONE_LEGACY_CONFIG_PATH";
export const RCLONE_LEGACY_CACHE_PATH_ENV = "RCLONE_LEGACY_CACHE_PATH";

// ---------------------------------------------------------------------------
// Parsing and rendering
// ---------------------------------------------------------------------------

/**
 * Read an rclone config file's sections.
 *
 * Deliberately forgiving: a key outside any section, a blank line, a `#` or `;`
 * comment and a line with no `=` are all skipped rather than raised. This
 * parses a file rclone wrote, and a file we may have to import from a pod that
 * has been running for a year; refusing the whole file over one odd line would
 * strand every remote in it.
 */
export function parseRcloneConfig(text: string): RcloneConfigSections {
  const sections: RcloneConfigSections = new Map();
  let current: RcloneConfigSection | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const name = rcloneSectionNameOf(line);
    if (name !== undefined) {
      if (!name) {
        current = undefined;
        continue;
      }
      current = sections.get(name) ?? {};
      sections.set(name, current);
      continue;
    }
    if (!current) {
      continue;
    }
    const separator = line.indexOf("=");
    if (separator < 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    if (!key) {
      continue;
    }
    current[key] = line.slice(separator + 1).trim();
  }
  return sections;
}

/** rclone's own spelling: `[name]`, then `key = value`, then a blank line. */
export function renderRcloneConfig(sections: RcloneConfigSections): string {
  const blocks: string[] = [];
  for (const [name, section] of sections) {
    const lines = [`[${name}]`];
    for (const [key, value] of Object.entries(section)) {
      lines.push(`${key} = ${value}`);
    }
    blocks.push(`${lines.join("\n")}\n`);
  }
  return blocks.join("\n");
}

/**
 * A section name has to survive a round trip through the file, and a value has
 * to stay on one line. Neither check ever quotes the value: the value is a
 * token.
 */
function assertWritableSection(name: string, section: RcloneConfigSection): void {
  if (!name.trim() || /[[\]\r\n]/.test(name)) {
    throw new Error("rclone_config_remote_name_invalid");
  }
  for (const [key, value] of Object.entries(section)) {
    if (!key.trim() || /[\r\n=]/.test(key)) {
      throw new Error(`rclone_config_key_invalid: ${JSON.stringify(key)}`);
    }
    if (/[\r\n]/.test(value)) {
      // The key is safe to name; the value is not.
      throw new Error(`rclone_config_value_has_newline: ${key}`);
    }
  }
}

/** Config-file values are text. Booleans and numbers arrive from rc payloads. */
export function toRcloneConfigValue(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export function isOpenMode(mode: number): boolean {
  return (mode & OPEN_MODE_BITS) !== 0;
}

function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

/**
 * Refuse a config file anyone but its owner can read.
 *
 * The file holds OAuth refresh tokens for a customer's Dropbox, OneDrive or Box
 * account. A mode that lets the group read it is a finding, not a preference,
 * and the honest response is to stop and say which file and what it should be
 * -- an operator can fix it in one command, and a silent `chmod` would hide the
 * fact that something else set it.
 *
 * A file that does not exist is not a fault: there is nothing to protect yet.
 * Windows reports modes it does not enforce, so the check is POSIX-only.
 */
export async function assertRcloneConfigPermissions(configPath: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  let mode: number;
  try {
    mode = (await fs.stat(configPath)).mode;
  } catch {
    return;
  }
  if (isOpenMode(mode)) {
    throw new Error(
      `rclone_config_permissions: ${configPath} is mode ${formatMode(mode)} and holds cloud-account tokens; ` +
        `it must be ${formatMode(RCLONE_CONFIG_MODE)} (owner only). Fix it with chmod 600 and retry.`,
    );
  }
}

/**
 * Put the mode back after rclone has written the file itself (a refreshed OAuth
 * token). Best effort by design: this runs after a sync that has already
 * succeeded, and failing that sync because a chmod did not take would be a
 * worse answer than the next operation's permission check refusing the file.
 */
export async function hardenRcloneConfigMode(configPath: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  try {
    const stat = await fs.stat(configPath);
    if (isOpenMode(stat.mode)) {
      await fs.chmod(configPath, RCLONE_CONFIG_MODE);
    }
  } catch {
    // Nothing to harden, or a filesystem without modes.
  }
}

// ---------------------------------------------------------------------------
// Reading and writing sections
// ---------------------------------------------------------------------------

// One writer at a time per process. Two connects landing together would
// otherwise read the same file, each add its own section and the second write
// would drop the first -- the read-modify-write that atomic rename does not
// solve on its own.
const configLock = createAsyncLock();

async function nothingAt(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * The config's text, "" when there is no file yet. Any other file whose
 * remotes cannot be seen throws: taken for an empty one, the next write would
 * drop every remote in it. The errors name the path and the step, never the
 * contents.
 */
async function readRcloneConfigText(configPath: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(configPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    // A link to a file that is gone (a volume not mounted) also answers ENOENT, and is not a first use.
    if (code === "ENOENT" && (await nothingAt(configPath))) {
      return "";
    }
    throw new Error(
      `rclone_config_unreadable: ${configPath} holds the cloud drives' sign-ins and could not be read (${code}), ` +
        "so it was left as it is. Make it a file the gateway's user can read and retry.",
      { cause: error },
    );
  }
  const text = decodeUtf8ForEdit(bytes, configPath);
  if (isEncryptedRcloneConfig(text)) {
    throw new Error(
      `rclone_config_encrypted: ${configPath} is encrypted by rclone, so its cloud drives cannot be changed here ` +
        "and it was left as it is. Remove the encryption with `rclone config encryption remove` and retry.",
    );
  }
  return text;
}

export async function readRcloneConfigSection(
  configPath: string,
  name: string,
): Promise<RcloneConfigSection | undefined> {
  return parseRcloneConfig(await readRcloneConfigText(configPath)).get(name);
}

/** The file a write has to replace: the one a link leads to, or the path itself when there is no file yet. */
async function resolveWriteTarget(configPath: string): Promise<string> {
  try {
    return await fs.realpath(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && (await nothingAt(configPath))) {
      return configPath;
    }
    throw error;
  }
}

async function writeRcloneConfigText(configPath: string, text: string): Promise<void> {
  // The rename would replace a link itself and leave a removed drive's secret in the file it leads to.
  await writeTextAtomic(await resolveWriteTarget(configPath), text, {
    mode: RCLONE_CONFIG_MODE,
    ensureDirMode: 0o700,
  });
}

/**
 * Create or replace one remote's section -- the file-side twin of the daemon's
 * `config/create`, and deliberately a REPLACE: that is what the rc endpoint
 * does, and the Dropbox namespace repair depends on it (it re-creates a remote
 * under its own name to add `root_namespace`).
 */
export async function upsertRcloneConfigSection(input: {
  configPath: string;
  name: string;
  type: string;
  parameters: Record<string, unknown>;
}): Promise<void> {
  const section: RcloneConfigSection = { type: input.type };
  for (const [key, value] of Object.entries(input.parameters)) {
    const text = toRcloneConfigValue(value);
    if (text !== undefined) {
      section[key] = text;
    }
  }
  assertWritableSection(input.name, section);
  await configLock(async () => {
    await assertRcloneConfigPermissions(input.configPath);
    const current = await readRcloneConfigText(input.configPath);
    const block = renderRcloneConfig(new Map([[input.name, section]]));
    const replaced = replaceRcloneConfigSection(current, input.name.trim(), block);
    await writeRcloneConfigText(
      input.configPath,
      replaced.found ? replaced.text : appendRcloneConfigBlock(current, block),
    );
  });
}

/**
 * Remove a remote's section. Answers whether there was one, never throws for
 * absence. A config that cannot be read throws rather than answering false: the
 * caller would report the account disconnected with its secret still on disk.
 */
export async function removeRcloneConfigSection(input: { configPath: string; name: string }): Promise<boolean> {
  return await configLock(async () => {
    await assertRcloneConfigPermissions(input.configPath);
    const removed = replaceRcloneConfigSection(await readRcloneConfigText(input.configPath), input.name.trim(), null);
    if (!removed.found) {
      return false;
    }
    await writeRcloneConfigText(input.configPath, removed.text);
    return true;
  });
}

// ---------------------------------------------------------------------------
// The one-time import of the sidecar's state
// ---------------------------------------------------------------------------

export type LegacyRcloneSources = { configPath?: string; cachePath?: string };

/**
 * Where the sidecar's state is, if the chart has mounted it.
 *
 * Both are environment variables rather than derived paths on purpose: the old
 * state lives on a PVC subPath that only ops can mount, and where they mount it
 * is their decision, not ours. Absent means "this tenant never had a daemon, or
 * ops have not mounted it" -- an ordinary case, not a fault.
 */
export function resolveLegacyRcloneSources(env: NodeJS.ProcessEnv = process.env): LegacyRcloneSources {
  const configPath = env[RCLONE_LEGACY_CONFIG_PATH_ENV]?.trim();
  const cachePath = env[RCLONE_LEGACY_CACHE_PATH_ENV]?.trim();
  return { configPath: configPath || undefined, cachePath: cachePath || undefined };
}

export type LegacyImportStatus =
  | "imported"
  | "already_imported"
  | "no_legacy_path"
  | "legacy_unreadable"
  | "legacy_empty"
  | "own_config_not_empty"
  | "own_config_unreadable"
  | "refused_permissions";

export type LegacyImportResult = {
  status: LegacyImportStatus;
  /** How many remote sections were copied. Zero for every status but "imported". */
  remotes: number;
  /** An operator-facing sentence for the statuses that want explaining. */
  detail?: string;
};

/** The marker that says the import has already happened. Never holds a secret. */
export function legacyConfigMarkerPath(home: string): string {
  return path.join(home, "legacy-config-import.json");
}

export function legacyCacheMarkerPath(home: string): string {
  return path.join(home, "legacy-cache-import.json");
}

async function markerExists(markerPath: string): Promise<boolean> {
  try {
    await fs.stat(markerPath);
    return true;
  } catch {
    return false;
  }
}

async function writeMarker(markerPath: string, record: Record<string, unknown>): Promise<void> {
  await writeTextAtomic(markerPath, `${JSON.stringify(record, null, 2)}\n`, {
    mode: RCLONE_CONFIG_MODE,
    ensureDirMode: 0o700,
  });
}

/**
 * Copy the sidecar's remotes into the gateway's own config, once, ever.
 *
 * Five conditions have to hold, and each of them protects something different:
 *
 *   - the marker is absent: an import that ran once must never run again, or a
 *     remote the customer disconnected would come back from the dead;
 *   - our own config is empty: a tenant who has connected an account since the
 *     switch has the truth already, and the legacy file is the stale copy. One
 *     that cannot be read is not empty: it is reported and left alone, without
 *     throwing, because the configless drives come through here too;
 *   - the legacy file is readable: ops may not have mounted it, which is the
 *     normal case on a tenant that never had a daemon;
 *   - the legacy file is owner-only: it holds the same tokens ours does, and a
 *     world-readable source is a finding to report, not state to adopt;
 *   - it has at least one section: an empty file is nothing to import.
 *
 * The legacy file is never written and never deleted. It stays on the PVC as
 * the fallback if this goes wrong, and it costs nothing to leave there.
 */
export async function importLegacyRcloneConfig(input: {
  configPath: string;
  legacyPath?: string;
  markerPath: string;
}): Promise<LegacyImportResult> {
  const legacyPath = input.legacyPath?.trim();
  if (!legacyPath) {
    return { status: "no_legacy_path", remotes: 0 };
  }
  if (await markerExists(input.markerPath)) {
    return { status: "already_imported", remotes: 0 };
  }
  // Held from the look at our own config to the write, so a connect between the two is not written over.
  return await configLock(async () => await importLegacySections({ ...input, legacyPath }));
}

async function importLegacySections(input: {
  configPath: string;
  legacyPath: string;
  markerPath: string;
}): Promise<LegacyImportResult> {
  const { legacyPath } = input;
  let own: string;
  try {
    own = await readRcloneConfigText(input.configPath);
  } catch (error) {
    return { status: "own_config_unreadable", remotes: 0, detail: (error as Error).message };
  }
  if (parseRcloneConfig(own).size > 0) {
    return { status: "own_config_not_empty", remotes: 0 };
  }

  if (process.platform !== "win32") {
    let mode: number;
    try {
      mode = (await fs.stat(legacyPath)).mode;
    } catch {
      return { status: "legacy_unreadable", remotes: 0 };
    }
    if (isOpenMode(mode)) {
      return {
        status: "refused_permissions",
        remotes: 0,
        detail:
          `${legacyPath} is mode ${formatMode(mode)} and holds cloud-account tokens; ` +
          `it must be ${formatMode(RCLONE_CONFIG_MODE)} (owner only) before it can be imported. ` +
          "Fix it with chmod 600 on the volume and restart the gateway.",
      };
    }
  }

  let bytes: Buffer;
  try {
    bytes = await fs.readFile(legacyPath);
  } catch {
    return { status: "legacy_unreadable", remotes: 0 };
  }
  let text: string;
  try {
    text = decodeUtf8ForEdit(bytes, legacyPath);
  } catch (error) {
    return { status: "legacy_unreadable", remotes: 0, detail: (error as Error).message };
  }
  const sections = parseRcloneConfig(text);
  if (sections.size === 0) {
    return { status: "legacy_empty", remotes: 0 };
  }

  await writeRcloneConfigText(input.configPath, appendRcloneConfigBlock(own, renderRcloneConfig(sections)));
  await writeMarker(input.markerPath, {
    importedAt: new Date().toISOString(),
    source: legacyPath,
    remotes: sections.size,
    // Names, never contents: a remote name is `<provider>-<uuid>`.
    names: [...sections.keys()],
  });
  return { status: "imported", remotes: sections.size };
}

// ---------------------------------------------------------------------------
// The one-time import of the sidecar's bisync listings
// ---------------------------------------------------------------------------

/** `<session>.path1.lst`, and the `-old`/`-new`/`-err` variants beside it. */
const BISYNC_LISTING_PATTERN = /^(.+)\.(path1|path2)\.lst(?:-old|-new|-err)?$/;

export function bisyncListingSession(fileName: string): string | undefined {
  return BISYNC_LISTING_PATTERN.exec(fileName)?.[1];
}

export type LegacyCacheImportResult = {
  status: "imported" | "already_imported" | "no_legacy_path" | "legacy_unreadable" | "nothing_to_import";
  /** Bisync pairs whose prior listings were brought across. */
  pairs: number;
  files: number;
};

/**
 * Bring the sidecar's bisync listings across, so the first child pass of a pair
 * is not a re-baseline.
 *
 * A re-baseline is safe -- it is additive and deletes nothing -- but it is also
 * a full pass over both sides of every mount at once, on the first sync after a
 * release. Copying the listings the daemon already had makes the switch
 * invisible instead. Only pairs with NO local listing are copied: a pair the
 * child has already synced has newer state than the sidecar ever will, and
 * overwriting it with an older listing would make bisync propagate the
 * difference as a change.
 *
 * Lock files are never copied. A `.lck` from a daemon that is gone is exactly
 * the stale lock the mount manager has to recover from.
 */
export async function importLegacyBisyncListings(input: {
  bisyncWorkdir: string;
  legacyCachePath?: string;
  markerPath: string;
}): Promise<LegacyCacheImportResult> {
  const legacyCachePath = input.legacyCachePath?.trim();
  if (!legacyCachePath) {
    return { status: "no_legacy_path", pairs: 0, files: 0 };
  }
  if (await markerExists(input.markerPath)) {
    return { status: "already_imported", pairs: 0, files: 0 };
  }

  // The chart may mount the cache root or the bisync directory inside it;
  // rclone's own layout is `<cache>/bisync`, so prefer that when it is there.
  let sourceDir = legacyCachePath;
  try {
    const nested = path.join(legacyCachePath, "bisync");
    if ((await fs.stat(nested)).isDirectory()) {
      sourceDir = nested;
    }
  } catch {
    // The mounted path is the bisync directory itself, or is not there at all.
  }

  let names: string[];
  try {
    names = await fs.readdir(sourceDir);
  } catch {
    return { status: "legacy_unreadable", pairs: 0, files: 0 };
  }

  const bySession = new Map<string, string[]>();
  for (const name of names) {
    const session = bisyncListingSession(name);
    if (!session) {
      continue;
    }
    const files = bySession.get(session) ?? [];
    files.push(name);
    bySession.set(session, files);
  }
  if (bySession.size === 0) {
    return { status: "nothing_to_import", pairs: 0, files: 0 };
  }

  await fs.mkdir(input.bisyncWorkdir, { recursive: true, mode: 0o700 });
  let pairs = 0;
  let copied = 0;
  for (const [session, files] of bySession) {
    const localBaseline = path.join(input.bisyncWorkdir, `${session}.path1.lst`);
    try {
      await fs.stat(localBaseline);
      continue; // this pair has local state already; it wins.
    } catch {
      // no local listing for this pair -- bring the daemon's across.
    }
    let broughtOne = false;
    for (const file of files) {
      try {
        await fs.copyFile(path.join(sourceDir, file), path.join(input.bisyncWorkdir, file));
        copied += 1;
        broughtOne = true;
      } catch {
        // One unreadable listing is one pair that re-baselines, not a failure
        // of the import: the rest of the pairs are still worth having.
      }
    }
    if (broughtOne) {
      pairs += 1;
    }
  }

  await writeMarker(input.markerPath, {
    importedAt: new Date().toISOString(),
    source: sourceDir,
    pairs,
    files: copied,
  });
  return { status: pairs > 0 ? "imported" : "nothing_to_import", pairs, files: copied };
}

// ---------------------------------------------------------------------------
// The once-per-process entry point
// ---------------------------------------------------------------------------

type PreparedState = { configPath: string; promise: Promise<void> };
let prepared: PreparedState | null = null;

export function resetRcloneConfigPreparationForTests(): void {
  prepared = null;
}

/**
 * Everything a child needs in place before it runs, done once per process: the
 * directories, the legacy config import and the legacy listing import. Held on
 * a promise rather than a flag so a burst of syncs at boot waits for one import
 * instead of racing four.
 */
export async function prepareRcloneChildState(input: {
  paths: RcloneChildPaths;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (prepared && prepared.configPath === input.paths.configPath) {
    return await prepared.promise;
  }
  const promise = (async () => {
    const legacy = resolveLegacyRcloneSources(input.env ?? process.env);
    const config = await importLegacyRcloneConfig({
      configPath: input.paths.configPath,
      legacyPath: legacy.configPath,
      markerPath: legacyConfigMarkerPath(input.paths.home),
    });
    if (config.status === "imported") {
      console.info(
        `[workspace-sync] imported ${config.remotes} rclone remote${config.remotes === 1 ? "" : "s"} ` +
          `from the legacy daemon config into the gateway's own config`,
      );
    } else if (config.detail) {
      console.warn(`[workspace-sync] legacy rclone config not imported: ${config.detail}`);
    }

    const cache = await importLegacyBisyncListings({
      bisyncWorkdir: input.paths.bisyncWorkdir,
      legacyCachePath: legacy.cachePath,
      markerPath: legacyCacheMarkerPath(input.paths.home),
    });
    if (cache.status === "imported") {
      console.info(
        `[workspace-sync] imported bisync listings for ${cache.pairs} pair${cache.pairs === 1 ? "" : "s"} ` +
          `(${cache.files} files) from the legacy cache, so the first child pass does not re-baseline`,
      );
    }
  })();
  prepared = { configPath: input.paths.configPath, promise };
  try {
    await promise;
  } catch (error) {
    // A failed preparation must not be cached as done: the next operation tries
    // again rather than running against state that was never set up.
    prepared = null;
    throw error;
  }
}

/**
 * Prepare the state and then refuse an open config file. Called by every
 * operation that reads or writes a NAMED remote -- the configless Drive path
 * never touches this file and must not be blocked by it.
 */
export async function prepareRcloneNamedConfig(input: {
  paths: RcloneChildPaths;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  await prepareRcloneChildState(input);
  await assertRcloneConfigPermissions(input.paths.configPath);
  return input.paths.configPath;
}
