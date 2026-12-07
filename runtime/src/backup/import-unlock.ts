// `backup.import.unlock`: the passphrase of one encrypted import.
//
// The operator enters the passphrase once per import. It is checked against a
// part's age header, so a wrong passphrase is refused in about a second (one
// scrypt run) and before gigabytes move. The import's own header decides: a
// staged encrypted part's, or else the one the move listing carried before any
// part arrived. Only while the import has neither does the caller's header
// (the browser reads it from the dropped part) stand in, and never once the
// import holds a passphrase: a passphrase that opened the caller's header proves
// nothing about the import's parts, so it neither clears the wrong-passphrase
// count nor replaces a passphrase the import already holds.
//
// A right one is held in this process's memory for that import only: as bytes
// that are zeroed when the import is forgotten (done, failed, cancelled or
// expired), next to the file keys of the parts already opened, so each part's
// scrypt runs once. It is never written to disk, never logged and never
// returned; a restart forgets it and the import asks again.
//
// The registry is on the global object: the plugin loader evaluates the backup
// domain a second time (`backup-state.plugin-graph.test.ts`), and a passphrase
// entered through one graph must open parts read through the other.

import { createHash } from "node:crypto";
import { basename } from "node:path";
import type yauzl from "yauzl";
import { createAuthRateLimiter, type AuthRateLimiter } from "../gateway/auth-rate-limit.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { writeAudit } from "./audit.js";
import { MAX_BACKUP_PASSPHRASE_LENGTH, parsePartFileName, type UnlockRefusalCode } from "./full-contracts.js";
import { PartLockedError, setEncryptedPartOpener } from "./import-archive.js";
import { listStagedPartPaths, refreshStagedImport } from "./import-staging.js";
import { pullAgeHeaderBase64 } from "./move/readers.js";
import {
  BackupPassphrase,
  checkPassphraseAgainstHeader,
  openAgePart,
  passphraseUnlocker,
  readAgeHeader,
  type AgeHeader,
  type AgeUnlocker,
} from "./part-encryption.js";
import { noteImportUnlocked } from "./restore-state.js";

const log = createSubsystemLogger("backup");

/** How long an unlocked import keeps its passphrase: the life of its staging. */
export const IMPORT_UNLOCK_TTL_MS = 24 * 60 * 60 * 1000;

/** Wrong passphrases allowed per import before it refuses for a while. */
const MAX_WRONG_PASSPHRASES = 10;
const WRONG_PASSPHRASE_WINDOW_MS = 15 * 60 * 1000;

interface ImportUnlock {
  passphrase: BackupPassphrase;
  /** The header the passphrase was checked against; a later unlock with no header of the import's own is checked against it. */
  headerBytes: Buffer;
  /** File keys already opened, by the SHA-256 of their part's header. */
  fileKeys: Map<string, Buffer>;
  timer: NodeJS.Timeout;
}

const UNLOCKS = Symbol.for("player-one.backup.importUnlocks");
const LIMITER = Symbol.for("player-one.backup.importUnlockLimiter");

function unlocks(): Map<string, ImportUnlock> {
  return resolveGlobalMap<string, ImportUnlock>(UNLOCKS);
}

function limiter(): AuthRateLimiter {
  return resolveGlobalSingleton(LIMITER, () =>
    createAuthRateLimiter({
      maxAttempts: MAX_WRONG_PASSPHRASES,
      windowMs: WRONG_PASSPHRASE_WINDOW_MS,
      lockoutMs: WRONG_PASSPHRASE_WINDOW_MS,
      exemptLoopback: false,
      pruneIntervalMs: 0,
    }),
  );
}

const IMPORT_ID_RE = /^[0-9a-z]{1,64}$/i;

/** Plain wording of each refusal, for the RPC error message. */
export const UNLOCK_REFUSAL_MESSAGES: Record<UnlockRefusalCode, string> = {
  invalid_request: "The unlock request is not valid.",
  passphrase_required: "Enter the backup's passphrase.",
  wrong_passphrase: "That passphrase does not open this backup.",
  too_many_attempts: "Too many wrong passphrases for this backup. Wait 15 minutes and try again.",
  not_encrypted: "This backup is not encrypted, so it needs no passphrase.",
  no_part: "Add a part of the backup first, so the passphrase can be checked.",
  integrity: "This backup's part has been altered and cannot be trusted.",
  unsupported: "This part's encryption header cannot be read.",
};

/** What is staged for an import: an encrypted part to check against, only plain parts, or nothing yet. */
type StagedParts = { kind: "encrypted"; path: string } | { kind: "plain" } | { kind: "none" };

/** Reads the import's staged parts through the staging owner's listing (canonical names). */
function findStagedParts(importId: string): StagedParts {
  const parts = listStagedPartPaths(importId);
  const encrypted = parts.find((part) => parsePartFileName(basename(part.path))?.encrypted);
  if (encrypted) {
    return { kind: "encrypted", path: encrypted.path };
  }
  return parts.length > 0 ? { kind: "plain" } : { kind: "none" };
}

/** The header a passphrase is checked against, and whether it is the import's own. */
type UnlockHeader = { bytes: Buffer; own: boolean } | { refusal: UnlockRefusalCode };

/**
 * The import's own header (a staged encrypted part's, else the pull listing's);
 * without one, the header the held passphrase was checked against; without a
 * held passphrase, the caller's.
 */
async function unlockHeader(importId: string, callerHeaderBase64: string | undefined): Promise<UnlockHeader> {
  const staged = findStagedParts(importId);
  if (staged.kind === "plain") {
    return { refusal: "not_encrypted" };
  }
  if (staged.kind === "encrypted") {
    try {
      return { bytes: (await readAgeHeader(staged.path)).bytes, own: true };
    } catch {
      return { refusal: "unsupported" };
    }
  }
  // A pull knows the first part's header from the old instance's listing
  // before any part arrives (move/readers.ts).
  const fromPull = pullAgeHeaderBase64(importId);
  if (fromPull) {
    return { bytes: Buffer.from(fromPull, "base64"), own: true };
  }
  const held = unlocks().get(importId);
  if (held) {
    return { bytes: held.headerBytes, own: false };
  }
  if (callerHeaderBase64 !== undefined) {
    return { bytes: Buffer.from(callerHeaderBase64, "base64"), own: false };
  }
  return { refusal: "no_part" };
}

/**
 * Checks `passphrase` against the import's header (`unlockHeader`) and, when
 * it opens it, keeps it for this import. Every check counts against the
 * import's limit before it runs; only one against the import's own header
 * clears the count. A passphrase the import holds is replaced only by one that
 * opens the import's own header and that the held one has not already opened.
 * The passphrase string is copied into bytes at once; the caller should drop
 * its own reference.
 */
export async function unlockImport(params: {
  importId: string;
  passphrase: unknown;
  ageHeaderBase64?: unknown;
  /** Who unlocked, for the audit. */
  actor: string;
  /** Where the passphrase came from, for the audit: a Vault item (by id) or typed. Never the value. */
  source?: UnlockSource;
  /**
   * Check only against the import's own header (a staged part's, or the pull
   * listing's), never one the caller or an earlier unlock supplied: an agent's
   * unlock, so a code from the Vault cannot be tested against a header the
   * agent made (`agent-tools/import-unlock-run.ts`).
   */
  ownHeaderOnly?: boolean;
}): Promise<{ ok: true } | { ok: false; refusal: UnlockRefusalCode }> {
  const { importId, actor } = params;
  if (!IMPORT_ID_RE.test(importId)) {
    return { ok: false, refusal: "invalid_request" };
  }
  if (
    typeof params.passphrase !== "string" ||
    params.passphrase.length === 0 ||
    params.passphrase.length > MAX_BACKUP_PASSPHRASE_LENGTH
  ) {
    return { ok: false, refusal: "passphrase_required" };
  }
  if (
    params.ageHeaderBase64 !== undefined &&
    (typeof params.ageHeaderBase64 !== "string" || params.ageHeaderBase64.length > 128 * 1024)
  ) {
    return { ok: false, refusal: "invalid_request" };
  }
  const subject = { identity: `import:${importId}` };
  if (!limiter().check(subject).allowed) {
    return { ok: false, refusal: "too_many_attempts" };
  }

  const header = await unlockHeader(importId, params.ageHeaderBase64);
  if ("refusal" in header) {
    return { ok: false, refusal: header.refusal };
  }
  if (params.ownHeaderOnly && !header.own) {
    return { ok: false, refusal: "no_part" };
  }
  // Every try counts against the import, against the header it is checked
  // on (the same parts staged again as a new import share it, so re-staging
  // gives no fresh tries) and against a Vault item's code (one item cannot be
  // tried on many headers). Counted now, in the same step as the limit check
  // and before the check is awaited, so tries sent in parallel cannot pass
  // the limit together.
  const subjects = [
    subject,
    { identity: `header:${createHash("sha256").update(header.bytes).digest("hex")}` },
    ...(params.source?.kind === "vault" ? [{ identity: `vault:${params.source.itemId}` }] : []),
  ];
  if (subjects.some((entry) => !limiter().check(entry).allowed)) {
    return { ok: false, refusal: "too_many_attempts" };
  }
  for (const entry of subjects) {
    limiter().recordFailure(entry);
  }

  const passphrase = BackupPassphrase.from(params.passphrase);
  let check: Awaited<ReturnType<typeof checkPassphraseAgainstHeader>>;
  try {
    check = await checkPassphraseAgainstHeader(header.bytes, passphrase);
  } catch (error) {
    passphrase.dispose();
    throw error;
  }
  if (check.result !== "ok") {
    passphrase.dispose();
    writeAudit(actor, "import.unlock", importId, { outcome: check.result, ...sourceDetail(params.source) });
    return { ok: false, refusal: check.result === "not_age" ? "not_encrypted" : check.result };
  }
  if (header.own) {
    for (const entry of subjects) {
      limiter().reset(entry);
    }
  }
  const digest = headerDigest(check.header);
  const held = unlocks().get(importId);
  if (held && (!header.own || held.fileKeys.has(digest))) {
    // The import keeps the passphrase it holds: this one opened no header of
    // the import's own, or the held one already opens the same header.
    passphrase.dispose();
    check.fileKey.fill(0);
  } else {
    forgetImportUnlock(importId);
    const timer = setTimeout(() => forgetImportUnlock(importId), IMPORT_UNLOCK_TTL_MS);
    timer.unref?.();
    unlocks().set(importId, {
      passphrase,
      headerBytes: Buffer.from(check.header.bytes),
      fileKeys: new Map([[digest, check.fileKey]]),
      timer,
    });
  }
  writeAudit(actor, "import.unlock", importId, { outcome: "unlocked", ...sourceDetail(params.source) });
  try {
    noteImportUnlocked(importId);
  } catch (error) {
    // Only the wording of a later ask depends on it; the unlock itself stands.
    log.warn(`import ${importId} unlocked but not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Encrypted parts open through this registry from now on, and the import
  // reads its manifest from the parts already staged, so it learns its part
  // count. A part that fails there is the staging's to report; the passphrase
  // itself was right.
  setEncryptedPartOpener(openEncryptedStagedPart);
  try {
    await refreshStagedImport(importId);
  } catch (error) {
    log.warn(
      `import ${importId} unlocked but not refreshed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { ok: true };
}

/** Where an unlock's passphrase came from: the page's field, a code an agent was given, or a Vault item. */
export type UnlockSource = { kind: "typed" } | { kind: "vault"; itemId: string };

function sourceDetail(source: UnlockSource | undefined): Record<string, string> {
  if (!source) {
    return {};
  }
  return source.kind === "vault" ? { source: "vault", vaultItemId: source.itemId } : { source: "typed" };
}

function headerDigest(header: AgeHeader): string {
  return createHash("sha256").update(header.bytes).digest("hex");
}

/** True while the import holds a passphrase. */
export function isImportUnlocked(importId: string): boolean {
  return unlocks().has(importId);
}

/**
 * The unlocker for one import's parts. Throws `PartLockedError` while the
 * import holds no passphrase; the reader checks every header's MAC after.
 */
export function importPartUnlocker(importId: string): AgeUnlocker {
  return async (header) => {
    const entry = unlocks().get(importId);
    if (!entry) {
      throw new PartLockedError();
    }
    const digest = headerDigest(header);
    const cached = entry.fileKeys.get(digest);
    if (cached) {
      return Buffer.from(cached);
    }
    const fileKey = await passphraseUnlocker(entry.passphrase)(header);
    entry.fileKeys.set(digest, Buffer.from(fileKey));
    return fileKey;
  };
}

/**
 * Opens one staged encrypted part of an import as a zip, read in place: the
 * opener lane 3's part dispatcher (`openStagedPartZip`) uses for `.age` parts.
 * Lazy and not auto-closed, like its plain parts: the caller closes the zip,
 * which closes the part and zeroes its key. Throws `PartLockedError` while
 * the import is locked.
 */
export function openEncryptedStagedPart(path: string, importId: string): Promise<yauzl.ZipFile> {
  return openAgePart(path, importPartUnlocker(importId), { lazyEntries: true, autoClose: false });
}

/** Forgets an import's passphrase and file keys, zeroing them: when the import is done, cancelled, failed or expired. */
export function forgetImportUnlock(importId: string): void {
  const entry = unlocks().get(importId);
  if (!entry) {
    return;
  }
  unlocks().delete(importId);
  clearTimeout(entry.timer);
  entry.passphrase.dispose();
  for (const key of entry.fileKeys.values()) {
    key.fill(0);
  }
  entry.fileKeys.clear();
}
