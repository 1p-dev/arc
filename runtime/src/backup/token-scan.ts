// The export-time token scan.
//
// A backup made without "Include secrets" must hold no credential. The packers
// redact what they know is secret (`redact.ts` by key name, the secret target
// registry by config path, `isSecretPath` by file name, the census by store),
// and this is the backstop for what none of them knows about: every text entry
// the archive writer appends is scanned for a credential's own shape.
//
// What a hit does depends on whose data it is (ruled 2026-09-30):
// - A system store, anything the `instance` packer carries (under
//   `instance/`: the config, the JSON stores, row dumps): the export fails,
//   naming the entry. A store that starts holding secrets is caught the first
//   time it is backed up, rather than found later in a customer's download.
// - The customer's own content, everything else (workspace files, uploads,
//   transcripts after the chat packer's redaction, and all of a selective
//   export): a warning naming the entry, and the export goes on. It is their
//   own file going to their own computer, and a false positive must never
//   block a backup. The warnings reach the `export.ready` audit entry and
//   `backup.export.status` (`ExportWarning`).
//
// The shapes are the logs' own dictionary (`TOKEN_SHAPE_PATTERNS` in
// `logging/redact.ts`), so what the logs would mask is exactly what a
// secrets-off backup flags. The consequence differs, though: a masked log line
// costs nothing, a refused backup costs the operator a decision. So a match
// counts only when it also looks random (letters and digits mixed), which is
// what keeps `fold_root_path` or `re_authenticate_session` in a workspace file
// from reading as a Fold or Resend key; and a match written as an environment
// variable's name (`FOLD_TOKEN_G1`) is a name, not a key. A PEM block counts only when it holds
// a private key (`PRIVATE KEY` in its label, an encrypted one included), unless
// it is the logs' own redacted form: a certificate or a public key is not a
// secret, so the scan reads a filtered view of the dictionary, whose own PEM
// entry masks any label in the logs (ruled 2026-09-30).
//
// The scan's view also adds shapes the logs' dictionary does not hold
// (`SCAN_ONLY_TOKEN_SHAPES`): GitHub OAuth, user and app tokens, Google OAuth
// access and refresh tokens, Stripe live keys, age identities, and Slack and
// Discord webhook URLs, whose path is the credential.
//
// What the scan does not do: it reads every text entry whatever its format, so
// YAML, INI and TOML files are scanned for these shapes, but only JSON is
// redacted by key name; and it skips binary entries (a NUL in the first bytes).
// The credential files that come in those formats, binary key stores included,
// are kept out by name instead (`isSecretPath` in `pack-files.ts`), and the
// stores that hold them by the census.

import { createReadStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  getDefaultRedactPatterns,
  isMaskedToken,
  redactSensitiveText,
  TOKEN_SHAPE_PATTERNS,
} from "../logging/redact.js";
import { EXPORT_WARNINGS_LISTED, INSTANCE_ARCHIVE_PATHS, type ExportWarning } from "./full-contracts.js";
import { ZipPartWriter, type ZipPartWriterOptions } from "./zip-stream.js";

/** Bytes read from a file per scan step. */
const SCAN_CHUNK_BYTES = 1024 * 1024;
/** Characters carried from one step to the next, longer than any shape but a PEM block, which fits too. */
const SCAN_OVERLAP_CHARS = 16 * 1024;
/** A NUL in the first bytes makes an entry binary: images, archives, database files. */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** Where the `instance` entity's entries live: a hit under it fails the export. */
const SYSTEM_STORE_PREFIX = `${INSTANCE_ARCHIVE_PATHS.primary.split("/")[0]}/`;

/** True for an entry the `instance` packer carries, where a credential's shape fails the export. */
export function isSystemStoreEntry(archivePath: string): boolean {
  return archivePath.startsWith(SYSTEM_STORE_PREFIX);
}

/** The export refused an entry that holds text shaped like a credential. */
export class TokenShapeError extends Error {
  constructor(readonly archivePath: string) {
    super(
      `backup: ${archivePath} holds text shaped like a credential, and this backup does not include secrets. ` +
        `Tick "Include secrets" to carry it encrypted, or remove it and try again.`,
    );
    this.name = "TokenShapeError";
  }
}

/**
 * A private key's PEM block: `PRIVATE KEY` in the label (`RSA PRIVATE KEY`,
 * `OPENSSH PRIVATE KEY`, `ENCRYPTED PRIVATE KEY`, `PGP PRIVATE KEY BLOCK`).
 */
const PRIVATE_KEY_PEM_BLOCK = String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----`;

/**
 * Credential shapes the scan looks for beyond the logs' dictionary. The token
 * is the last group, as in the dictionary, so a mask is recognised and an
 * identifier that only starts like one (no digit) is not a hit.
 */
const SCAN_ONLY_TOKEN_SHAPES: readonly string[] = [
  // GitHub OAuth, user-to-server, server-to-server and refresh tokens.
  String.raw`\b(gh[ousr]_[A-Za-z0-9]{20,})\b`,
  // Google OAuth access tokens and refresh tokens.
  String.raw`\b(ya29\.[A-Za-z0-9_-]{20,})`,
  String.raw`\b(1//0[A-Za-z0-9_-]{20,})`,
  // Stripe live secret and restricted keys.
  String.raw`\b((?:sk|rk)_live_[A-Za-z0-9]{16,})\b`,
  // An age identity (a private key).
  String.raw`\b(AGE-SECRET-KEY-1[0-9A-Z]{50,})\b`,
  // Webhook URLs whose path is the credential.
  String.raw`hooks\.slack\.com/(?:services|workflows|triggers)/([A-Za-z0-9_/-]{20,})`,
  String.raw`discord(?:app)?\.com/api/webhooks/(\d{5,}/[A-Za-z0-9_-]{20,})`,
];

let compiledPatterns: RegExp[] | null = null;

/**
 * The shared dictionary, compiled with the flags the logs use, with its PEM
 * entry (any label) narrowed to a private key's block, plus the scan's own shapes.
 */
function tokenShapePatterns(): RegExp[] {
  compiledPatterns ??= [
    ...TOKEN_SHAPE_PATTERNS.filter((source) => !source.startsWith("-----BEGIN ")),
    PRIVATE_KEY_PEM_BLOCK,
    ...SCAN_ONLY_TOKEN_SHAPES,
  ].map((source) => new RegExp(source, "gi"));
  return compiledPatterns;
}

function isRedactedPemBlock(block: string): boolean {
  const lines = block.split(/\r?\n/).filter((line) => line.trim() !== "");
  return lines.length === 3 && lines[1].trim() === "…redacted…";
}

/** Letters and digits mixed: the difference between a key and an identifier that merely starts like one. */
function looksRandom(token: string): boolean {
  return /[0-9]/.test(token) && /[A-Za-z]/.test(token);
}

/**
 * Written the way an environment variable is named: capitals and digits in
 * words joined by underscores (`FOLD_TOKEN_G1`). The dictionary matches
 * without regard to case, so the Fold key shape (`fold_` and eight more) also
 * matches such a NAME, wherever a config or a store mentions it: a key of
 * `env.vars`, a `${FOLD_TOKEN_G1}` reference. Every prefix the dictionary
 * knows is issued in lower case or carries no underscore, so a real key is
 * never written like this.
 */
function isEnvironmentVariableName(token: string): boolean {
  return /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token);
}

/** True when `text` holds a credential-shaped string the export must refuse. */
export function hasTokenShape(text: string): boolean {
  for (const pattern of tokenShapePatterns()) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const whole = match[0];
      if (whole.startsWith("-----BEGIN ")) {
        if (!isRedactedPemBlock(whole)) {
          return true;
        }
        continue;
      }
      const token = match
        .slice(1)
        .filter((group): group is string => typeof group === "string" && group.length > 0)
        .at(-1);
      const candidate = token ?? whole;
      if (!isMaskedToken(candidate) && looksRandom(candidate) && !isEnvironmentVariableName(candidate)) {
        return true;
      }
    }
  }
  return false;
}

let maskPatterns: string[] | null = null;

/**
 * `text` with every credential shape the scan knows masked the way the logs
 * mask theirs: the logs' own patterns, plus the scan's own shapes. For values a
 * packer carries masked rather than refused (database rows and snapshots).
 */
export function maskTokenShapesInText(text: string): string {
  maskPatterns ??= [...getDefaultRedactPatterns(), ...SCAN_ONLY_TOKEN_SHAPES];
  return redactSensitiveText(text, { mode: "tools", patterns: maskPatterns });
}

/** A NUL byte near the start marks an entry as binary, which the scan skips. */
export function isBinaryPrefix(prefix: Buffer): boolean {
  return prefix.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/** True when an in-memory entry is text holding a credential's shape. */
export function dataHasTokenShape(data: Buffer | string): boolean {
  if (Buffer.isBuffer(data)) {
    if (isBinaryPrefix(data)) {
      return false;
    }
    data = data.toString("utf8");
  }
  return hasTokenShape(data);
}

/** Scans one in-memory entry; throws `TokenShapeError` naming it. */
export function assertNoTokenShape(archivePath: string, data: Buffer | string): void {
  if (dataHasTokenShape(data)) {
    throw new TokenShapeError(archivePath);
  }
}

/**
 * True when a file on disk is text holding a credential's shape. Read in
 * bounded steps, carrying an overlap so a shape that straddles two steps is
 * still seen; binary files are skipped.
 */
export async function fileHasTokenShape(sourcePath: string): Promise<boolean> {
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let first = true;
  for await (const chunk of createReadStream(sourcePath, { highWaterMark: SCAN_CHUNK_BYTES })) {
    const bytes = chunk as Buffer;
    if (first) {
      first = false;
      if (isBinaryPrefix(bytes)) {
        return false;
      }
    }
    const text = carry + decoder.write(bytes);
    if (hasTokenShape(text)) {
      return true;
    }
    carry = text.slice(-SCAN_OVERLAP_CHARS);
  }
  const rest = decoder.end();
  return rest ? hasTokenShape(carry + rest) : false;
}

/** Scans one file from disk; throws `TokenShapeError` naming it. */
export async function assertFileHasNoTokenShape(sourcePath: string, archivePath: string): Promise<void> {
  if (await fileHasTokenShape(sourcePath)) {
    throw new TokenShapeError(archivePath);
  }
}

/**
 * The archive writer an export uses: the zip part writer, plus the token scan
 * on every text entry when secrets are not included (a system store's hit
 * fails the export, the customer's own content is listed as a warning), plus a
 * running count of the uncompressed bytes appended (the manifest summary's
 * `restoredBytes`).
 */
export class ObservedZipPartWriter extends ZipPartWriter {
  readonly #scanForTokenShapes: boolean;
  #appendedBytes = 0;
  readonly #warnings: ExportWarning[] = [];
  #warningCount = 0;

  constructor(options: ZipPartWriterOptions & { scanForTokenShapes: boolean }) {
    super(options);
    this.#scanForTokenShapes = options.scanForTokenShapes;
  }

  /** Uncompressed bytes appended through this writer so far. */
  get appendedBytes(): number {
    return this.#appendedBytes;
  }

  /** The customer's own entries that hold a credential's shape, at most `EXPORT_WARNINGS_LISTED`. */
  get warnings(): ExportWarning[] {
    return [...this.#warnings];
  }

  /** How many such entries there were in all. */
  get warningCount(): number {
    return this.#warningCount;
  }

  #warn(archivePath: string): void {
    this.#warningCount += 1;
    if (this.#warnings.length < EXPORT_WARNINGS_LISTED) {
      this.#warnings.push({ kind: "tokenShape", archivePath });
    }
  }

  #onTokenShape(archivePath: string): void {
    if (isSystemStoreEntry(archivePath)) {
      throw new TokenShapeError(archivePath);
    }
    this.#warn(archivePath);
  }

  /**
   * A row dump or database snapshot whose credential-shaped values were
   * masked before it was written: carried, and listed with the warnings
   * (ruled 2026-09-30), within the same cap and count, so the masking is
   * never silent.
   */
  noteMaskedStore(archivePath: string): void {
    this.#warn(archivePath);
  }

  override async append(name: string, data: Buffer | string): Promise<void> {
    if (this.#scanForTokenShapes && dataHasTokenShape(data)) {
      this.#onTokenShape(name);
    }
    await super.append(name, data);
    this.#appendedBytes += Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data);
  }

  override async appendFile(sourcePath: string, name: string): Promise<void> {
    if (this.#scanForTokenShapes && (await fileHasTokenShape(sourcePath))) {
      this.#onTokenShape(name);
    }
    const size = this.fileSize(sourcePath);
    await super.appendFile(sourcePath, name);
    this.#appendedBytes += size;
  }
}
