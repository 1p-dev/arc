/**
 * Where a peer's picture lives once this instance has imported it.
 *
 * THE POINT OF KEEPING IT LOCAL. The operator's ruling asked for the shared
 * agent's face in the local chat, and the honest way to give it is to copy the
 * bytes, not to hand the browser a URL on somebody else's host. A remote `<img
 * src>` is a request from the operator's machine to a peer every time a chat
 * renders: a tracking pixel by construction, a way to learn when somebody is
 * reading, and a picture that can change under an approval nobody gave again.
 * `{02n}` already refused absolute and data URLs in
 * `ui/src/lib/remoteAuthorPresentation.ts` for exactly this reason; this module
 * is the other half -- the thing that makes a same-origin path possible.
 *
 * A LEAF, DELIBERATELY. `gateway/session-utils.ts` builds the roster's avatar
 * URLs on every `agents.list`, so it has to be able to ask this module whether
 * a file exists without dragging the A2A store, the database or anything else
 * into that graph. Nothing here imports beyond `node:fs`, `node:path`, the
 * canon path resolver and `agents/avatar-cache.ts` (itself a leaf), and
 * `plugin-graph-budget.test.ts` is what keeps it that way.
 *
 * THE PATH GOES THROUGH THE CANON RESOLVER, because AGENTS.md says every path
 * does: the state directory is `/data/state` on k8s and somewhere under the
 * user's home on bare metal, and a check that passed on one proves nothing
 * about the other.
 *
 * TWO KINDS OF KEY, ONE DIRECTORY. A pairing that has not happened yet has no
 * local agent id, and the person pasting the link still has to see the picture
 * before they ask for access -- so a preview is keyed on a FINGERPRINT of the
 * share token (never the token: a filename is not a place for a secret) and
 * pruned on age, and an imported agent is keyed on its own local agent id and
 * lives as long as the roster row does.
 *
 * WHICH PICTURE A COPY IS. A copy imported from another instance may carry the
 * version the sender gave it (`picture-version.ts`), kept beside it in a small
 * `<key>.version` file, so the next message or card refresh can tell a changed
 * picture from this one without fetching. Never served: the route answers only
 * for the three picture types.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AVATAR_OPEN_FLAGS } from "../../agents/avatar-cache.js";
import { playerOneStatePath, isWithin } from "../../canon/paths.js";

/** Under the state dir, beside the other A2A state. */
const SHARED_AVATAR_DIRNAME = "shared-avatars";

/** The prefix that marks a key as belonging to a link nobody has paired with yet. */
const PENDING_AVATAR_KEY_PREFIX = "pending-";

/**
 * The only three image types a peer may send, and the only three extensions
 * that can appear on disk.
 *
 * No SVG, which is the whole reason this is a list rather than "whatever the
 * peer's content-type said": an SVG is a document with script and external
 * references in it, served from this instance's own origin once it is local,
 * which is the shape of a stored cross-site scripting hole. GIF is left out
 * too -- nothing needs an animated face, and every format admitted is another
 * decoder a stranger's bytes reach.
 *
 * DO NOT REDUCE THIS TO ONE ENTRY, although a reader will be tempted. Since the
 * import re-encodes through `encodeAvatarWebp` (`picture-encode.ts`), everything
 * WRITTEN here is now a WebP -- but the list has two other jobs. It is what
 * `findA2aSharedAvatar` reads with, so a `.png` (what every build before the
 * full-size pictures wrote) or a `.jpg` left by a build before the re-encode
 * landed still resolves instead of silently becoming a missing face; and it is
 * the allowlist the PUBLISHING side checks a served content type against
 * (`http/share-route.ts`), which is what stops an operator's SVG avatar
 * reaching a stranger.
 */
export const A2A_SHARED_AVATAR_TYPES = [
  { contentType: "image/png", ext: ".png" },
  { contentType: "image/jpeg", ext: ".jpg" },
  { contentType: "image/webp", ext: ".webp" },
] as const;

export type A2aSharedAvatarType = (typeof A2A_SHARED_AVATAR_TYPES)[number];

/**
 * A key is a filename, so it is held to what a filename may be.
 *
 * Local agent ids are already normalized to this shape by `normalizeAgentId`
 * and a pending key is built here, so nothing legitimate is refused; the check
 * is here because a path segment that came from anywhere else must never be
 * able to leave this directory.
 */
const KEY_PATTERN = "[a-z0-9][a-z0-9-]{0,63}";
const KEY_RE = new RegExp(`^${KEY_PATTERN}$`);

export function isA2aSharedAvatarKey(value: unknown): value is string {
  return typeof value === "string" && KEY_RE.test(value);
}

/**
 * What a picture version looks like (`picture-version.ts` makes them): the
 * base64url alphabet, bounded. Here because the store keeps them and this
 * module imports nothing.
 */
export const A2A_PICTURE_VERSION_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** Beside a copy, the version its sender gave it. Not a picture extension, so never served. */
const VERSION_SUFFIX = ".version";

/** What each key's version file said, so a message costs no read. Cleared on every write and remove. */
const storedVersions = new Map<string, string | null>();

/** The key a link that has not been paired with yet stores its preview under. */
export function pendingA2aSharedAvatarKey(shareTokenFingerprint: string): string {
  return `${PENDING_AVATAR_KEY_PREFIX}${shareTokenFingerprint.toLowerCase()}`;
}

function sharedAvatarDir(): string {
  return playerOneStatePath("a2a", SHARED_AVATAR_DIRNAME);
}

/**
 * A file's path with a name of its own beside it, for a write that must never
 * follow a link planted at the target and never leave half a file there.
 */
function tempPathBeside(filePath: string): string {
  return `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

/**
 * Write `data` to `filePath` by writing a temporary file in the same folder
 * and renaming it over the target. A rename REPLACES a link at the target
 * instead of writing through it (so a link planted at `<key>.webp` pointing at
 * `1p.json` is never written to), and it is all or nothing, so a process that
 * dies mid-write leaves the old picture, never a truncated one.
 */
function writeFileViaTempSync(filePath: string, data: Buffer | string): void {
  const temp = tempPathBeside(filePath);
  try {
    fs.writeFileSync(temp, data, { flag: "wx" });
    fs.renameSync(temp, filePath);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

async function writeFileViaTemp(filePath: string, data: Buffer | string): Promise<void> {
  const temp = tempPathBeside(filePath);
  try {
    await fsp.writeFile(temp, data, { flag: "wx" });
    await fsp.rename(temp, filePath);
  } catch (error) {
    await fsp.rm(temp, { force: true });
    throw error;
  }
}

/** The file for a key and a type, checked to be inside the directory it names. */
function sharedAvatarPath(key: string, ext: string): string | null {
  const root = path.resolve(sharedAvatarDir());
  const candidate = path.resolve(root, `${key}${ext}`);
  // Belt and braces over `KEY_RE`: the containment check is the one that has to
  // hold if the shape check is ever loosened.
  return isWithin(root, candidate) ? candidate : null;
}

export type A2aSharedAvatarFile = {
  filePath: string;
  contentType: string;
  modifiedMs: number;
  size: number;
};

/**
 * The stored picture for a key, or null.
 *
 * Synchronous, and that is the reason this function exists in this shape: it is
 * called once per imported agent while `agents.list` is being built, which is
 * already a synchronous pass that stats one file per agent
 * (`session-utils.ts`'s `buildAgentAvatarUrl`). Three stats in the worst case,
 * on a handful of rows.
 */
export function findA2aSharedAvatar(key: string): A2aSharedAvatarFile | null {
  if (!isA2aSharedAvatarKey(key)) {
    return null;
  }
  for (const type of A2A_SHARED_AVATAR_TYPES) {
    const filePath = sharedAvatarPath(key, type.ext);
    if (!filePath) {
      continue;
    }
    const stat = statRegularFileSync(filePath);
    if (stat) {
      return { filePath, contentType: type.contentType, modifiedMs: stat.mtimeMs, size: stat.size };
    }
  }
  return null;
}

/**
 * The stat of a plain file, opened once and never through a link, or null. A
 * link at `<key>.<ext>` (planted, or left by a restore) is not followed to a
 * file elsewhere, a folder or a pipe is no picture, and the answer is the
 * opened file's own, so nothing is checked by path and then read by path.
 */
function statRegularFileSync(filePath: string): fs.Stats | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, AVATAR_OPEN_FLAGS);
    const stat = fs.fstatSync(fd);
    return stat.isFile() ? stat : null;
  } catch {
    // Not this extension, or not a plain file.
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Write a picture, replacing whatever was there.
 *
 * Every other extension for the same key is removed once the new file is in
 * place, so a peer that changes format between two refreshes leaves one file
 * rather than two, and `findA2aSharedAvatar` cannot start answering with the
 * older one because it happens to come first in the list. The file is written
 * through a temporary one and renamed (`writeFileViaTemp`), never through a
 * link at the target.
 */
export async function writeA2aSharedAvatar(params: {
  key: string;
  bytes: Buffer;
  type: A2aSharedAvatarType;
  /**
   * The version the sender gave this picture, kept beside it. Without one any
   * version from before is forgotten, so a later versioned message fetches
   * once rather than trusting a version this copy is not.
   */
  version?: string;
}): Promise<A2aSharedAvatarFile | null> {
  const filePath = isA2aSharedAvatarKey(params.key) ? sharedAvatarPath(params.key, params.type.ext) : null;
  if (!filePath) {
    return null;
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  // The new file first, then the others: a failure between the two leaves the
  // old picture served, never none.
  await writeFileViaTemp(filePath, params.bytes);
  await removeA2aSharedAvatar(params.key, { except: params.type.ext });
  const version = params.version && A2A_PICTURE_VERSION_PATTERN.test(params.version) ? params.version : null;
  const versionPath = sharedAvatarPath(params.key, VERSION_SUFFIX);
  if (versionPath && version) {
    await writeFileViaTemp(versionPath, version);
  }
  storedVersions.set(params.key, version);
  const stat = await fsp.stat(filePath);
  return { filePath, contentType: params.type.contentType, modifiedMs: stat.mtimeMs, size: stat.size };
}

/**
 * The version the sender gave the copy under `key`, or null when it has none
 * (no copy, a copy kept before versions existed, or one this instance made
 * itself). Synchronous and read once per key: after that, from memory.
 */
export function readA2aSharedAvatarVersion(key: string): string | null {
  if (!isA2aSharedAvatarKey(key)) {
    return null;
  }
  const remembered = storedVersions.get(key);
  if (remembered !== undefined) {
    return remembered;
  }
  let version: string | null = null;
  const versionPath = sharedAvatarPath(key, VERSION_SUFFIX);
  try {
    const text = versionPath ? fs.readFileSync(versionPath, "utf8").trim() : "";
    version = A2A_PICTURE_VERSION_PATTERN.test(text) ? text : null;
  } catch {
    // None kept.
  }
  storedVersions.set(key, version);
  return version;
}

/**
 * `writeA2aSharedAvatar`, synchronously, for a caller that cannot await: a
 * one-time migration's `run`, which the runner holds inside a synchronous
 * transaction (`migrations/2026-09-23-operator-card-from-branding.ts`). The
 * bytes must already have been through `picture-encode.ts`, like every other
 * picture this store keeps.
 */
export function writeA2aSharedAvatarSync(params: {
  key: string;
  bytes: Buffer;
  type: A2aSharedAvatarType;
  /** As `writeA2aSharedAvatar`'s: kept beside the copy, else any earlier one is forgotten. */
  version?: string | null;
}): A2aSharedAvatarFile | null {
  const filePath = isA2aSharedAvatarKey(params.key) ? sharedAvatarPath(params.key, params.type.ext) : null;
  if (!filePath) {
    return null;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // The new file first, then the others, as the async writer does.
  writeFileViaTempSync(filePath, params.bytes);
  for (const type of A2A_SHARED_AVATAR_TYPES) {
    const other = type.ext === params.type.ext ? null : sharedAvatarPath(params.key, type.ext);
    if (other) {
      fs.rmSync(other, { force: true });
    }
  }
  const version = params.version && A2A_PICTURE_VERSION_PATTERN.test(params.version) ? params.version : null;
  const versionPath = sharedAvatarPath(params.key, VERSION_SUFFIX);
  if (versionPath) {
    if (version) {
      writeFileViaTempSync(versionPath, version);
    } else {
      fs.rmSync(versionPath, { force: true });
    }
  }
  storedVersions.set(params.key, version);
  const stat = fs.statSync(filePath);
  return { filePath, contentType: params.type.contentType, modifiedMs: stat.mtimeMs, size: stat.size };
}

/** Forget a key's picture, and the version beside it. Safe when there is none. */
export async function removeA2aSharedAvatar(key: string, options?: { except?: string }): Promise<void> {
  if (!isA2aSharedAvatarKey(key)) {
    return;
  }
  storedVersions.delete(key);
  const versionPath = sharedAvatarPath(key, VERSION_SUFFIX);
  if (versionPath) {
    await fsp.rm(versionPath, { force: true });
  }
  for (const type of A2A_SHARED_AVATAR_TYPES) {
    if (options?.except === type.ext) {
      continue;
    }
    const filePath = sharedAvatarPath(key, type.ext);
    if (!filePath) {
      continue;
    }
    await fsp.rm(filePath, { force: true });
  }
}

/**
 * How many previews for unpaired links are kept at once.
 *
 * BY COUNT AS WELL AS BY AGE, because age alone is not a bound. Each preview is
 * up to a few hundred kilobytes, `a2a.share.preview` is management rather than
 * human-only, and nothing throttles it locally -- the rate limiter is on the
 * SERVING side. A loop over distinct tokens would otherwise fill the state
 * directory, which is the volume that also holds `1p.json`. The same
 * shape `pairing-decoy.ts` bounds its table with, and for the same reason.
 */
const MAX_PENDING_PREVIEWS = 64;

/**
 * Drop previews for links nobody went on to pair with.
 *
 * A preview is written by anybody who can reach the preview RPC, so it is
 * bounded by time AND by count rather than left to accumulate. Only the pending
 * prefix is touched: an imported agent's picture belongs to its roster row and
 * is removed with it.
 */
export async function pruneA2aSharedAvatarPreviews(params: {
  olderThanMs: number;
  now?: () => number;
}): Promise<number> {
  const at = (params.now ?? Date.now)();
  const root = sharedAvatarDir();
  let removed = 0;
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch {
    return 0;
  }
  const survivors: Array<{ filePath: string; modifiedMs: number }> = [];
  for (const entry of entries) {
    if (!entry.startsWith(PENDING_AVATAR_KEY_PREFIX)) {
      continue;
    }
    const filePath = path.resolve(root, entry);
    if (!isWithin(path.resolve(root), filePath)) {
      continue;
    }
    try {
      const stat = await fsp.stat(filePath);
      if (at - stat.mtimeMs > params.olderThanMs) {
        await fsp.rm(filePath, { force: true });
        removed += 1;
      } else {
        survivors.push({ filePath, modifiedMs: stat.mtimeMs });
      }
    } catch {
      // Gone under us, which is the outcome anyway.
    }
  }
  // Then the count, oldest first. Age alone bounds nothing against a caller
  // that can write faster than the window expires.
  if (survivors.length > MAX_PENDING_PREVIEWS) {
    survivors.sort((left, right) => left.modifiedMs - right.modifiedMs);
    for (const stale of survivors.slice(0, survivors.length - MAX_PENDING_PREVIEWS)) {
      try {
        await fsp.rm(stale.filePath, { force: true });
        removed += 1;
      } catch {
        // Gone under us.
      }
    }
  }
  return removed;
}

/**
 * Where the browser asks this instance for an imported picture.
 *
 * On the LEAF rather than on the service, because three very different callers
 * need it and only one of them may pull in a database: the route that serves
 * it, this feature's service, and `gateway/session-utils.ts`, which builds
 * every roster row's avatar URL on every `agents.list` and must not import the
 * A2A store to do it.
 *
 * It sits under `/__avatars__` beside the project avatars, which is the same
 * trick for the same reason: the UI already turns a leading-slash path into a
 * request at the gateway (`ui/src/lib/agentAvatar.ts`), so nothing new has to
 * learn anything.
 */
export const A2A_SHARED_AVATAR_URL_PREFIX = "/__avatars__/shared";

/**
 * The path for a key, fingerprinted by the file's mtime.
 *
 * The `?v=` is the avatar cache contract's (`agents/avatar-cache.ts`), not a
 * spelling of our own: a request whose stamp matches the file is answered
 * immutably and a refresh changes the URL, so a new picture cannot be hidden
 * behind a cached old one.
 */
export function a2aSharedAvatarPath(key: string, modifiedMs: number): string {
  return `${A2A_SHARED_AVATAR_URL_PREFIX}/${encodeURIComponent(key)}?v=${Math.floor(modifiedMs).toString(36)}`;
}

/** `a2aSharedAvatarPath`'s spelling, with or without its stamp: the prefix, a key, an optional `?v=`. */
const STORED_PICTURE_PATH = new RegExp(`^${A2A_SHARED_AVATAR_URL_PREFIX}/(${KEY_PATTERN})(?:\\?v=[0-9a-z]{1,16})?$`);

/**
 * The key a stored picture's path names, read back from where it was kept (a
 * contact row's `avatarRef`): exactly as `a2aSharedAvatarPath` spells it, with
 * or without its `?v=` stamp, or null for any other value. Stricter than the
 * route's parser on purpose, since a stored value that is not this spelling
 * was not written by this store.
 */
export function a2aSharedAvatarKeyOfPath(value: unknown): string | null {
  // The pattern is anchored on the prefix, so it is the whole check.
  return typeof value === "string" ? (STORED_PICTURE_PATH.exec(value)?.[1] ?? null) : null;
}

/** The path for whatever is stored under a key right now, or null. */
export function findA2aSharedAvatarPath(key: string): string | null {
  const found = findA2aSharedAvatar(key);
  return found ? a2aSharedAvatarPath(key, found.modifiedMs) : null;
}
