// `backup.import.unlock`: the passphrase of one encrypted import.
//
// The operator enters the passphrase once per import. It is checked against a
// part's age header, either one already staged or the header the move listing
// carried before any part arrived, so a wrong passphrase is refused in about a
// second (one scrypt run) and before gigabytes move. A right one is held in this
// process's memory for that import only: as bytes that are zeroed when the
// import is forgotten, next to the file keys of the parts already opened, so
// each part's scrypt runs once. It is never written to disk, never logged and
// never returned; a restart forgets it and the import asks again.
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

const log = createSubsystemLogger("backup");

/** How long an unlocked import keeps its passphrase: the life of its staging. */
export const IMPORT_UNLOCK_TTL_MS = 24 * 60 * 60 * 1000;

/** Wrong passphrases allowed per import before it refuses for a while. */
const MAX_WRONG_PASSPHRASES = 10;
const WRONG_PASSPHRASE_WINDOW_MS = 15 * 60 * 1000;

interface ImportUnlock {
  passphrase: BackupPassphrase;
  /** File keys already opened, by the SHA-256 of their part's header. */
  fileKeys: Map<string, Buffer>;
  timer: NodeJS.Timeout;
}

const UNLOCKS = Symbol.for("easy.backup.importUnlocks");
const LIMITER = Symbol.for("easy.backup.importUnlockLimiter");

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

/**
 * Checks `passphrase` against the header and, when it opens it, keeps it for
 * this import. A second unlock replaces the first. The passphrase string is
 * copied into bytes at once; the caller should drop its own reference.
 */
export async function unlockImport(params: {
  importId: string;
  passphrase: unknown;
  ageHeaderBase64?: unknown;
  /** Who unlocked, for the audit. */
  actor: string;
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
  const subject = { identity: `import:${importId}` };
  if (!limiter().check(subject).allowed) {
    return { ok: false, refusal: "too_many_attempts" };
  }

  let headerBytes: Buffer;
  if (params.ageHeaderBase64 !== undefined) {
    if (typeof params.ageHeaderBase64 !== "string" || params.ageHeaderBase64.length > 128 * 1024) {
      return { ok: false, refusal: "invalid_request" };
    }
    headerBytes = Buffer.from(params.ageHeaderBase64, "base64");
  } else {
    const staged = findStagedParts(importId);
    if (staged.kind === "plain") {
      return { ok: false, refusal: "not_encrypted" };
    }
    if (staged.kind === "none") {
      // A pull knows the first part's header from the old instance's listing
      // before any part arrives (move/readers.ts).
      const fromPull = pullAgeHeaderBase64(importId);
      if (!fromPull) {
        return { ok: false, refusal: "no_part" };
      }
      headerBytes = Buffer.from(fromPull, "base64");
    } else {
      try {
        headerBytes = (await readAgeHeader(staged.path)).bytes;
      } catch {
        return { ok: false, refusal: "unsupported" };
      }
    }
  }

  const passphrase = BackupPassphrase.from(params.passphrase);
  let check: Awaited<ReturnType<typeof checkPassphraseAgainstHeader>>;
  try {
    check = await checkPassphraseAgainstHeader(headerBytes, passphrase);
  } catch (error) {
    passphrase.dispose();
    throw error;
  }
  if (check.result !== "ok") {
    passphrase.dispose();
    if (check.result === "wrong_passphrase") {
      limiter().recordFailure(subject);
    }
    writeAudit(actor, "import.unlock", importId, { outcome: check.result });
    return { ok: false, refusal: check.result === "not_age" ? "not_encrypted" : check.result };
  }
  limiter().reset(subject);
  forgetImportUnlock(importId);
  const timer = setTimeout(() => forgetImportUnlock(importId), IMPORT_UNLOCK_TTL_MS);
  timer.unref?.();
  unlocks().set(importId, {
    passphrase,
    fileKeys: new Map([[headerDigest(check.header), check.fileKey]]),
    timer,
  });
  writeAudit(actor, "import.unlock", importId, { outcome: "unlocked" });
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
