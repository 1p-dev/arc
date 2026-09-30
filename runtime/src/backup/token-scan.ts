// The export-time token scan.
//
// A backup made without "Include secrets" must hold no credential. The packers
// redact what they know is secret (`redact.ts` by key name, the secret target
// registry by config path, `isSecretPath` by file name, the census by store),
// and this is the backstop for what none of them knows about: every text entry
// the archive writer appends is scanned for a credential's own shape, and the
// first one found fails the export, naming the entry. A store that starts
// holding secrets is caught here the first time it is backed up, rather than
// found later in a customer's download.
//
// The shapes are the logs' own dictionary (`TOKEN_SHAPE_PATTERNS` in
// `logging/redact.ts`), so what the logs would mask is exactly what a
// secrets-off backup may not carry. The consequence differs, though: a masked
// log line costs nothing, a refused backup costs the operator a decision. So a
// match fails the export only when it also looks random (letters and digits
// mixed), which is what keeps `fold_root_path` or `re_authenticate_session`
// in a workspace file from reading as a Fold or Resend key. A PEM block fails
// whatever it holds, unless it is the logs' own redacted form.

import { createReadStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { isMaskedToken, TOKEN_SHAPE_PATTERNS } from "../logging/redact.js";
import { ZipPartWriter, type ZipPartWriterOptions } from "./zip-stream.js";

/** Bytes read from a file per scan step. */
const SCAN_CHUNK_BYTES = 1024 * 1024;
/** Characters carried from one step to the next, longer than any shape but a PEM block, which fits too. */
const SCAN_OVERLAP_CHARS = 16 * 1024;
/** A NUL in the first bytes makes an entry binary: images, archives, database files. */
const BINARY_SNIFF_BYTES = 8 * 1024;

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

let compiledPatterns: RegExp[] | null = null;

/** The shared dictionary, compiled with the flags the logs use. */
function tokenShapePatterns(): RegExp[] {
  compiledPatterns ??= TOKEN_SHAPE_PATTERNS.map((source) => new RegExp(source, "gi"));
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
      if (!isMaskedToken(candidate) && looksRandom(candidate)) {
        return true;
      }
    }
  }
  return false;
}

/** A NUL byte near the start marks an entry as binary, which the scan skips. */
export function isBinaryPrefix(prefix: Buffer): boolean {
  return prefix.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/** Scans one in-memory entry; throws `TokenShapeError` naming it. */
export function assertNoTokenShape(archivePath: string, data: Buffer | string): void {
  if (Buffer.isBuffer(data)) {
    if (isBinaryPrefix(data)) {
      return;
    }
    data = data.toString("utf8");
  }
  if (hasTokenShape(data)) {
    throw new TokenShapeError(archivePath);
  }
}

/**
 * Scans one file from disk in bounded steps, carrying an overlap so a shape
 * that straddles two steps is still seen. Binary files are skipped.
 */
export async function assertFileHasNoTokenShape(sourcePath: string, archivePath: string): Promise<void> {
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let first = true;
  for await (const chunk of createReadStream(sourcePath, { highWaterMark: SCAN_CHUNK_BYTES })) {
    const bytes = chunk as Buffer;
    if (first) {
      first = false;
      if (isBinaryPrefix(bytes)) {
        return;
      }
    }
    const text = carry + decoder.write(bytes);
    if (hasTokenShape(text)) {
      throw new TokenShapeError(archivePath);
    }
    carry = text.slice(-SCAN_OVERLAP_CHARS);
  }
  const rest = decoder.end();
  if (rest && hasTokenShape(carry + rest)) {
    throw new TokenShapeError(archivePath);
  }
}

/**
 * The archive writer an export uses: the zip part writer, plus the token scan
 * on every text entry when secrets are not included, plus a running count of
 * the uncompressed bytes appended (the manifest summary's `restoredBytes`).
 */
export class ObservedZipPartWriter extends ZipPartWriter {
  readonly #scanForTokenShapes: boolean;
  #appendedBytes = 0;

  constructor(options: ZipPartWriterOptions & { scanForTokenShapes: boolean }) {
    super(options);
    this.#scanForTokenShapes = options.scanForTokenShapes;
  }

  /** Uncompressed bytes appended through this writer so far. */
  get appendedBytes(): number {
    return this.#appendedBytes;
  }

  override async append(name: string, data: Buffer | string): Promise<void> {
    if (this.#scanForTokenShapes) {
      assertNoTokenShape(name, data);
    }
    await super.append(name, data);
    this.#appendedBytes += Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data);
  }

  override async appendFile(sourcePath: string, name: string): Promise<void> {
    if (this.#scanForTokenShapes) {
      await assertFileHasNoTokenShape(sourcePath, name);
    }
    const size = this.fileSize(sourcePath);
    await super.appendFile(sourcePath, name);
    this.#appendedBytes += size;
  }
}
