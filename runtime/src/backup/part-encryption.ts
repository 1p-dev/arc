// Encryption of backup parts: the age v1 file format (https://age-encryption.org/v1)
// with the passphrase (scrypt) recipient, over node:crypto.
//
// A secrets-ticked backup writes every part as its own age file, so the
// customer can open any part with the open-source `age` tool, and nothing in a
// part, entry names included, is readable without the passphrase. Only the
// scrypt recipient and the binary format are implemented: no X25519 or hybrid
// recipients and no ASCII armour, which a backup never writes. The checks
// follow the reference implementation and are pinned by the C2SP/CCTV age test
// vectors (`backup-encryption.test.ts`).
//
// Why not the `age-encryption` package (settled 2026-09-30, plan unknown 6): it
// streams, but its ChaCha20-Poly1305 and scrypt are pure JavaScript on the main
// thread, measured at about a ninth of node:crypto's throughput, with a
// synchronous scrypt that blocks the event loop for a second per part.
//
// Secrets discipline: the passphrase lives in a `BackupPassphrase` (bytes that
// are zeroed on dispose and never print), derived keys are zeroed after use,
// plaintext is released only after its chunk authenticates, and no error
// message carries key material, the passphrase or header bytes.

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { inspect } from "node:util";
import yauzl from "yauzl";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  AGE_FILE_MAGIC,
  MAX_BACKUP_PASSPHRASE_LENGTH,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  type PassphraseRefusalCode,
} from "./full-contracts.js";
import type { PartStreamEncryption } from "./zip-stream.js";

// ---------------------------------------------------------------------------
// Constants of the format
// ---------------------------------------------------------------------------

const VERSION_LINE = AGE_FILE_MAGIC;
const SCRYPT_LABEL = Buffer.from("age-encryption.org/v1/scrypt", "latin1");
const FILE_KEY_BYTES = 16;
const PAYLOAD_NONCE_BYTES = 16;
const SCRYPT_SALT_BYTES = 16;
const TAG_BYTES = 16;
const HEADER_MAC_BYTES = 32;
/** Plaintext bytes per STREAM chunk. */
export const AGE_CHUNK_BYTES = 64 * 1024;
const SEALED_CHUNK_BYTES = AGE_CHUNK_BYTES + TAG_BYTES;
/** Base64 columns per stanza body line (48 bytes). */
const BODY_COLUMNS = 64;
/** A header longer than this is refused; ours is under 200 bytes. */
const MAX_HEADER_BYTES = 64 * 1024;
const ZERO_NONCE = Buffer.alloc(12);

/** scrypt work factor (log2 N) the backup writes: age's own default for passphrases, about a second here. */
export const BACKUP_SCRYPT_LOG_N = 18;
/** Highest work factor a part may ask for. 2^18 with r = 8 already needs 256 MiB, and every part we write uses 18. */
export const MAX_SCRYPT_LOG_N = 18;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Why an age file could not be read. `not_age`: not an age file at all;
 * `header`: malformed or unsupported header (including a work factor above
 * `MAX_SCRYPT_LOG_N`, or a missing payload nonce); `no_match`: no stanza opens
 * with this passphrase, which is a wrong passphrase; `hmac`: the passphrase
 * opened the file key but the header was altered; `payload`: a chunk failed to
 * authenticate, or the file was truncated or has trailing data.
 */
export type AgeErrorCode = "not_age" | "header" | "no_match" | "hmac" | "payload";

/** An age read failure. The message names the rule broken, never a secret or header bytes. */
export class AgeError extends Error {
  readonly code: AgeErrorCode;

  constructor(code: AgeErrorCode, message: string) {
    super(message);
    this.name = "AgeError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// The passphrase
// ---------------------------------------------------------------------------

/** Plain wording of each passphrase refusal, for the RPC error message. */
export const PASSPHRASE_REFUSAL_MESSAGES: Record<PassphraseRefusalCode, string> = {
  passphrase_required: "Choose a passphrase to encrypt this backup.",
  weak_passphrase: `That passphrase is too short. Use at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`,
  passphrase_too_long: `That passphrase is too long. Use at most ${MAX_BACKUP_PASSPHRASE_LENGTH} characters.`,
};

/**
 * Checks a passphrase from a request against the contract's bounds
 * (`MIN_BACKUP_PASSPHRASE_LENGTH`, `MAX_BACKUP_PASSPHRASE_LENGTH`), both in
 * JavaScript string length, as the Backup tab counts them. The strength meter
 * asks for more than the floor.
 */
export function checkBackupPassphrase(value: unknown): { ok: true } | { ok: false; problem: PassphraseRefusalCode } {
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, problem: "passphrase_required" };
  }
  if (value.length > MAX_BACKUP_PASSPHRASE_LENGTH) {
    return { ok: false, problem: "passphrase_too_long" };
  }
  if (value.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    return { ok: false, problem: "weak_passphrase" };
  }
  return { ok: true };
}

/**
 * A passphrase held as bytes for as long as one export or import needs it.
 * The bytes are the UTF-8 of exactly what was typed (no normalisation, so the
 * `age` tool opens the part with the same keystrokes). They are zeroed by
 * `dispose`, and the object never serialises, prints or logs its value.
 */
export class BackupPassphrase {
  #bytes: Buffer | null;

  private constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  /** Wraps a passphrase from a request; throws `invalid_passphrase` when it is empty or too long. The strength floor is the caller's (`checkBackupPassphrase`). */
  static from(value: string): BackupPassphrase {
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_BACKUP_PASSPHRASE_LENGTH) {
      throw new Error("invalid_passphrase");
    }
    return new BackupPassphrase(Buffer.from(value, "utf8"));
  }

  /** True once disposed. */
  get disposed(): boolean {
    return this.#bytes === null;
  }

  /** Runs `work` with the bytes; they must not be retained. Throws `passphrase_disposed` after `dispose`. */
  async use<T>(work: (bytes: Buffer) => Promise<T>): Promise<T> {
    if (!this.#bytes) {
      throw new Error("passphrase_disposed");
    }
    return work(this.#bytes);
  }

  /** Zeroes the bytes. Safe to call twice. */
  dispose(): void {
    this.#bytes?.fill(0);
    this.#bytes = null;
  }

  toJSON(): string {
    return "[redacted]";
  }

  toString(): string {
    return "[redacted]";
  }

  [inspect.custom](): string {
    return "BackupPassphrase [redacted]";
  }
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

// One scrypt at a time, process-wide. Each run at the backup's work factor takes
// 256 MiB and most of a second of a libuv thread; several at once would starve
// the thread pool file reads share, and could push a small pod out of memory.
// On the global object, because the plugin loader evaluates the backup domain a
// second time (`backup-state.plugin-graph.test.ts`) and a module-scoped queue
// would let each graph run its own scrypt beside the other's.
const KDF_QUEUE = Symbol.for("player-one.backup.kdfQueue");

function runSerialised<T>(work: () => Promise<T>): Promise<T> {
  const queue = resolveGlobalSingleton(KDF_QUEUE, () => ({ tail: Promise.resolve() as Promise<unknown> }));
  const run = queue.tail.then(work, work);
  queue.tail = run.catch(() => undefined);
  return run;
}

function scryptKey(passphrase: Buffer, salt: Buffer, logN: number): Promise<Buffer> {
  const N = 2 ** logN;
  return runSerialised(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scrypt(
          passphrase,
          Buffer.concat([SCRYPT_LABEL, salt]),
          32,
          { N, r: 8, p: 1, maxmem: 2 * 128 * 8 * N },
          (error, key) => (error ? reject(error) : resolve(key)),
        );
      }),
  );
}

function hkdf(ikm: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(info, "latin1"), 32));
}

function aeadSeal(key: Buffer, nonce: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_BYTES });
  const body = cipher.update(plaintext);
  cipher.final();
  return Buffer.concat([body, cipher.getAuthTag()]);
}

/** Opens a sealed box; null when it does not authenticate. Nothing is released before the tag checks. */
function aeadOpen(key: Buffer, nonce: Buffer, sealed: Buffer): Buffer | null {
  if (sealed.length < TAG_BYTES) {
    return null;
  }
  const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
  const plaintext = decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES));
  try {
    decipher.final();
  } catch {
    plaintext.fill(0);
    return null;
  }
  return plaintext;
}

/** STREAM nonce: an 88-bit big-endian chunk counter and a last-chunk flag byte. */
function streamNonce(counter: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(Math.floor(counter / 2 ** 32), 3);
  nonce.writeUInt32BE(counter >>> 0, 7);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

// ---------------------------------------------------------------------------
// Base64 as age writes it: standard alphabet, no padding, canonical
// ---------------------------------------------------------------------------

const B64_RE = /^[A-Za-z0-9+/]*$/;

function encodeB64(bytes: Buffer): string {
  return bytes.toString("base64").replace(/=+$/, "");
}

/** Strict decode: the standard alphabet, no padding, and the encoding must be the canonical one. */
function decodeB64(text: string): Buffer | null {
  if (!B64_RE.test(text) || text.length % 4 === 1) {
    return null;
  }
  const bytes = Buffer.from(text, "base64");
  return encodeB64(bytes) === text ? bytes : null;
}

// ---------------------------------------------------------------------------
// The header
// ---------------------------------------------------------------------------

/** One recipient stanza. */
export interface AgeStanza {
  /** First argument, the recipient type (`scrypt` for ours). */
  type: string;
  /** Arguments after the type. */
  args: string[];
  /** Decoded body. */
  body: Buffer;
}

/** A parsed header. */
export interface AgeHeader {
  /** Stanzas in order. */
  stanzas: AgeStanza[];
  /** The header MAC from the closing line. */
  mac: Buffer;
  /** Bytes the MAC covers: the version line through `---`. */
  macInput: Buffer;
  /** Every header byte, closing line included; the payload nonce starts right after. */
  bytes: Buffer;
}

/** True when `bytes` start like an age file (its version line). */
export function isAgeFileStart(bytes: Buffer): boolean {
  return bytes.subarray(0, VERSION_LINE.length + 1).toString("latin1") === `${VERSION_LINE}\n`;
}

/** A string argument: non-empty, printable ASCII without spaces. */
function isValidArg(value: string): boolean {
  return value.length > 0 && /^[\x21-\x7e]+$/.test(value);
}

/**
 * Parses a header from the start of `data`. Returns null while `data` could
 * still be the beginning of a valid header (the stream reader waits for more);
 * throws `AgeError` once it cannot be.
 */
function tryParseHeader(data: Buffer, final: boolean): AgeHeader | null {
  let position = 0;
  const readLine = (): string | null => {
    const end = data.indexOf(0x0a, position);
    if (end === -1 || end > MAX_HEADER_BYTES) {
      return null;
    }
    const line = data.subarray(position, end).toString("latin1");
    position = end + 1;
    return line;
  };
  const incomplete = (): null => {
    if (data.length > MAX_HEADER_BYTES) {
      throw new AgeError("header", "header too long");
    }
    if (final) {
      throw new AgeError("header", "header is truncated");
    }
    return null;
  };

  const version = readLine();
  if (version === null) {
    const seen = data.subarray(0, VERSION_LINE.length + 1).toString("latin1");
    if (!`${VERSION_LINE}\n`.startsWith(seen) && !seen.startsWith("age-encryption.org/")) {
      throw new AgeError("not_age", "not an age file");
    }
    return incomplete();
  }
  if (version !== VERSION_LINE) {
    throw new AgeError(
      version.startsWith("age-encryption.org/") ? "header" : "not_age",
      version.startsWith("age-encryption.org/") ? "unsupported age version" : "not an age file",
    );
  }

  const stanzas: AgeStanza[] = [];
  for (;;) {
    const lineStart = position;
    const line = readLine();
    if (line === null) {
      return incomplete();
    }
    if (line.startsWith("---")) {
      const parts = line.split(" ");
      if (parts[0] !== "---" || parts.length !== 2) {
        throw new AgeError("header", "malformed closing line");
      }
      const mac = decodeB64(parts[1]);
      if (!mac || mac.length !== HEADER_MAC_BYTES) {
        throw new AgeError("header", "malformed header MAC");
      }
      return {
        stanzas,
        mac,
        macInput: Buffer.from(data.subarray(0, lineStart + 3)),
        bytes: Buffer.from(data.subarray(0, position)),
      };
    }
    if (!line.startsWith("->")) {
      throw new AgeError("header", "unexpected header line");
    }
    const parts = line.split(" ");
    if (parts[0] !== "->" || parts.length < 2 || !parts.slice(1).every(isValidArg)) {
      throw new AgeError("header", "malformed stanza");
    }
    const bodyParts: Buffer[] = [];
    for (;;) {
      const bodyLine = readLine();
      if (bodyLine === null) {
        return incomplete();
      }
      if (bodyLine.length > BODY_COLUMNS) {
        throw new AgeError("header", "stanza body line too long");
      }
      const decoded = decodeB64(bodyLine);
      if (!decoded) {
        throw new AgeError("header", "malformed stanza body");
      }
      bodyParts.push(decoded);
      if (bodyLine.length < BODY_COLUMNS) {
        break;
      }
    }
    stanzas.push({ type: parts[1], args: parts.slice(2), body: Buffer.concat(bodyParts) });
  }
}

/** Parses a complete header from `data` (a header alone, or a header and its payload). */
export function parseAgeHeader(data: Buffer): AgeHeader {
  return tryParseHeader(data, true) as AgeHeader;
}

/** Reads and parses the header at the start of a file. */
export async function readAgeHeader(path: string): Promise<AgeHeader> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, MAX_HEADER_BYTES + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return parseAgeHeader(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** The header of a part as base64, as the move listing and `backup.import.unlock` carry it. */
export async function readAgeHeaderBase64(path: string): Promise<string> {
  return (await readAgeHeader(path)).bytes.toString("base64");
}

function headerMac(fileKey: Buffer, macInput: Buffer): Buffer {
  const key = hkdf(fileKey, Buffer.alloc(0), "header");
  try {
    return createHmac("sha256", key).update(macInput).digest();
  } finally {
    key.fill(0);
  }
}

/** Throws `AgeError("hmac")` unless the header MAC checks under `fileKey`. */
function verifyHeaderMac(header: AgeHeader, fileKey: Buffer): void {
  const expected = headerMac(fileKey, header.macInput);
  if (!timingSafeEqual(expected, header.mac)) {
    throw new AgeError("hmac", "header MAC does not match");
  }
}

// ---------------------------------------------------------------------------
// The scrypt recipient
// ---------------------------------------------------------------------------

/**
 * Opens the file key with a passphrase, following age's scrypt identity: an
 * scrypt stanza must be the only stanza; its salt is 16 bytes; its work factor
 * is a decimal without sign or leading zero, at most `maxLogN`; its body is
 * exactly a sealed 16-byte key. Throws `header` for a malformed stanza and
 * `no_match` when no stanza opens (the wrong passphrase). The MAC is not
 * checked here.
 */
async function unwrapWithPassphrase(header: AgeHeader, passphrase: Buffer, maxLogN: number): Promise<Buffer> {
  if (header.stanzas.some((stanza) => stanza.type === "scrypt") && header.stanzas.length !== 1) {
    throw new AgeError("header", "an scrypt stanza must be the only one");
  }
  for (const stanza of header.stanzas) {
    if (stanza.type !== "scrypt") {
      continue;
    }
    if (stanza.args.length !== 2) {
      throw new AgeError("header", "malformed scrypt stanza");
    }
    const salt = decodeB64(stanza.args[0]);
    if (!salt || salt.length !== SCRYPT_SALT_BYTES) {
      throw new AgeError("header", "malformed scrypt salt");
    }
    const workFactor = stanza.args[1];
    if (!/^[1-9][0-9]*$/.test(workFactor)) {
      throw new AgeError("header", "malformed scrypt work factor");
    }
    const logN = Number(workFactor);
    if (!Number.isSafeInteger(logN) || logN > maxLogN) {
      throw new AgeError("header", "scrypt work factor too high");
    }
    if (stanza.body.length !== FILE_KEY_BYTES + TAG_BYTES) {
      throw new AgeError("header", "malformed scrypt stanza body");
    }
    const wrapKey = await scryptKey(passphrase, salt, logN);
    try {
      const fileKey = aeadOpen(wrapKey, ZERO_NONCE, stanza.body);
      if (fileKey) {
        return fileKey;
      }
    } finally {
      wrapKey.fill(0);
    }
  }
  throw new AgeError("no_match", "the passphrase does not open this file");
}

/**
 * Supplies the file key for a header: the passphrase unwrap, or a cache in
 * front of it. The result is the caller's to zero; the header MAC is always
 * checked by the reader after this returns.
 */
export type AgeUnlocker = (header: AgeHeader) => Promise<Buffer>;

/** An unlocker that runs the scrypt unwrap with `passphrase` on every call. */
export function passphraseUnlocker(passphrase: BackupPassphrase, options: { maxLogN?: number } = {}): AgeUnlocker {
  const maxLogN = options.maxLogN ?? MAX_SCRYPT_LOG_N;
  return (header) => passphrase.use((bytes) => unwrapWithPassphrase(header, bytes, maxLogN));
}

/** Opens and MAC-checks the file key of a parsed header. */
async function openFileKey(header: AgeHeader, unlock: AgeUnlocker): Promise<Buffer> {
  const fileKey = await unlock(header);
  if (fileKey.length !== FILE_KEY_BYTES) {
    fileKey.fill(0);
    throw new AgeError("header", "file key has the wrong length");
  }
  try {
    verifyHeaderMac(header, fileKey);
  } catch (error) {
    fileKey.fill(0);
    throw error;
  }
  return fileKey;
}

/** The outcome of checking a passphrase against a header, as `backup.import.unlock` reports it. */
export type PassphraseCheck = "ok" | "wrong_passphrase" | "integrity" | "unsupported" | "not_age";

/**
 * Checks a passphrase against a part's header without touching its payload:
 * one scrypt run, so a wrong passphrase is refused in about a second. Also
 * returns the verified file key on success, for a caller that caches it.
 */
export async function checkPassphraseAgainstHeader(
  headerBytes: Buffer,
  passphrase: BackupPassphrase,
): Promise<{ result: Exclude<PassphraseCheck, "ok"> } | { result: "ok"; fileKey: Buffer; header: AgeHeader }> {
  let header: AgeHeader;
  try {
    header = parseAgeHeader(headerBytes);
  } catch (error) {
    return { result: error instanceof AgeError && error.code === "not_age" ? "not_age" : "unsupported" };
  }
  try {
    return { result: "ok", fileKey: await openFileKey(header, passphraseUnlocker(passphrase)), header };
  } catch (error) {
    if (!(error instanceof AgeError)) {
      throw error;
    }
    return {
      result: error.code === "no_match" ? "wrong_passphrase" : error.code === "hmac" ? "integrity" : "unsupported",
    };
  }
}

// ---------------------------------------------------------------------------
// Encryption
// ---------------------------------------------------------------------------

/**
 * The part writer's encryption (`ZipPartWriterOptions.encryption`, and
 * `startExport({ encryption })` for the parts and the prepared-set manifest)
 * with a passphrase: each stream is a new age file with its own file key, salt
 * and scrypt run. The caller disposes the passphrase once the export is done.
 */
export function passphrasePartEncryption(
  passphrase: BackupPassphrase,
  options: { logN?: number } = {},
): PartStreamEncryption {
  const logN = options.logN ?? BACKUP_SCRYPT_LOG_N;
  return { createEncryptStream: () => createAgeEncryptStream(passphrase, { logN }) };
}

/** A Transform that turns plaintext into one age file encrypted to `passphrase`. */
export async function createAgeEncryptStream(
  passphrase: BackupPassphrase,
  options: { logN?: number } = {},
): Promise<Transform> {
  const logN = options.logN ?? BACKUP_SCRYPT_LOG_N;
  if (!Number.isInteger(logN) || logN < 1 || logN > MAX_SCRYPT_LOG_N) {
    throw new Error("invalid_work_factor");
  }
  const fileKey = randomBytes(FILE_KEY_BYTES);
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  try {
    const wrapKey = await passphrase.use((bytes) => scryptKey(bytes, salt, logN));
    let body: Buffer;
    try {
      body = aeadSeal(wrapKey, ZERO_NONCE, fileKey);
    } finally {
      wrapKey.fill(0);
    }
    const macInput = Buffer.from(
      `${VERSION_LINE}\n-> scrypt ${encodeB64(salt)} ${logN}\n${encodeB64(body)}\n---`,
      "latin1",
    );
    const mac = headerMac(fileKey, macInput);
    const nonce = randomBytes(PAYLOAD_NONCE_BYTES);
    const prefix = Buffer.concat([macInput, Buffer.from(` ${encodeB64(mac)}\n`, "latin1"), nonce]);
    return new AgeEncryptStream(prefix, hkdf(fileKey, nonce, "payload"));
  } finally {
    fileKey.fill(0);
  }
}

class AgeEncryptStream extends Transform {
  readonly #prefix: Buffer;
  readonly #key: Buffer;
  readonly #chunk = Buffer.alloc(AGE_CHUNK_BYTES);
  #used = 0;
  #counter = 0;
  #started = false;

  constructor(prefix: Buffer, payloadKey: Buffer) {
    super();
    this.#prefix = prefix;
    this.#key = payloadKey;
  }

  #start(): void {
    if (!this.#started) {
      this.#started = true;
      this.push(this.#prefix);
    }
  }

  #seal(last: boolean): void {
    this.push(aeadSeal(this.#key, streamNonce(this.#counter, last), this.#chunk.subarray(0, this.#used)));
    this.#counter += 1;
    this.#used = 0;
  }

  override _transform(data: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      this.#start();
      let offset = 0;
      while (offset < data.length) {
        // A full chunk is sealed only once more data arrives, so the last one
        // (full or not) is sealed at flush with the last-chunk flag.
        if (this.#used === AGE_CHUNK_BYTES) {
          this.#seal(false);
        }
        const take = Math.min(AGE_CHUNK_BYTES - this.#used, data.length - offset);
        data.copy(this.#chunk, this.#used, offset, offset + take);
        this.#used += take;
        offset += take;
      }
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      this.#start();
      this.#seal(true);
      this.#wipe();
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.#wipe();
    callback(error);
  }

  #wipe(): void {
    this.#chunk.fill(0);
    this.#key.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Decryption, streaming
// ---------------------------------------------------------------------------

/** A Transform that reads one age file and releases its plaintext, one authenticated chunk at a time. */
export function createAgeDecryptStream(unlock: AgeUnlocker): Transform {
  return new AgeDecryptStream(unlock);
}

class AgeDecryptStream extends Transform {
  readonly #unlock: AgeUnlocker;
  #pending: Buffer = Buffer.alloc(0);
  #phase: "header" | "nonce" | "payload" | "done" = "header";
  #fileKey: Buffer | null = null;
  #key: Buffer | null = null;
  #counter = 0;

  constructor(unlock: AgeUnlocker) {
    super();
    this.#unlock = unlock;
  }

  override _transform(data: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.#pending = this.#pending.length > 0 ? Buffer.concat([this.#pending, data]) : data;
    this.#advance(false).then(
      () => callback(),
      (error: Error) => callback(error),
    );
  }

  override _flush(callback: TransformCallback): void {
    this.#advance(true).then(
      () => {
        this.#wipe();
        callback();
      },
      (error: Error) => {
        this.#wipe();
        callback(error);
      },
    );
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.#wipe();
    callback(error);
  }

  #wipe(): void {
    this.#fileKey?.fill(0);
    this.#key?.fill(0);
    this.#fileKey = null;
    this.#key = null;
  }

  async #advance(final: boolean): Promise<void> {
    if (this.#phase === "header") {
      const header = tryParseHeader(this.#pending, final);
      if (!header) {
        return;
      }
      this.#pending = this.#pending.subarray(header.bytes.length);
      this.#fileKey = await openFileKey(header, this.#unlock);
      this.#phase = "nonce";
    }
    if (this.#phase === "nonce") {
      if (this.#pending.length < PAYLOAD_NONCE_BYTES) {
        if (final) {
          throw new AgeError("header", "payload nonce is missing");
        }
        return;
      }
      this.#key = hkdf(this.#fileKey!, this.#pending.subarray(0, PAYLOAD_NONCE_BYTES), "payload");
      this.#fileKey!.fill(0);
      this.#pending = this.#pending.subarray(PAYLOAD_NONCE_BYTES);
      this.#phase = "payload";
    }
    if (this.#phase !== "payload") {
      if (this.#pending.length > 0) {
        throw new AgeError("payload", "trailing data after the last chunk");
      }
      return;
    }
    // A chunk with data after it is not the last, unless it authenticates as
    // the last, in which case what follows is trailing data.
    while (this.#pending.length > SEALED_CHUNK_BYTES) {
      const sealed = this.#pending.subarray(0, SEALED_CHUNK_BYTES);
      this.#pending = this.#pending.subarray(SEALED_CHUNK_BYTES);
      const notLast = this.#open(sealed, false);
      const plaintext = notLast ?? this.#open(sealed, true);
      if (!plaintext) {
        throw new AgeError("payload", "a chunk failed to authenticate");
      }
      this.push(plaintext);
      if (!notLast) {
        throw new AgeError("payload", "trailing data after the last chunk");
      }
    }
    if (!final) {
      return;
    }
    const rest = this.#pending;
    this.#pending = Buffer.alloc(0);
    if (rest.length === 0) {
      throw new AgeError("payload", "the payload has no chunks");
    }
    if (rest.length === TAG_BYTES && this.#counter > 0) {
      throw new AgeError("payload", "the last chunk is empty");
    }
    const last = this.#open(rest, true);
    if (last) {
      this.push(last);
      return;
    }
    const notLast = rest.length === SEALED_CHUNK_BYTES ? this.#open(rest, false) : null;
    if (notLast) {
      this.push(notLast);
      throw new AgeError("payload", "the file is truncated: no last chunk");
    }
    throw new AgeError("payload", "a chunk failed to authenticate");
  }

  /** Opens one chunk at the current counter; advances the counter only on success. */
  #open(sealed: Buffer, last: boolean): Buffer | null {
    const plaintext = aeadOpen(this.#key!, streamNonce(this.#counter, last), sealed);
    if (plaintext) {
      this.#counter += 1;
      if (last) {
        this.#phase = "done";
      }
    }
    return plaintext;
  }
}

// ---------------------------------------------------------------------------
// Decryption, random access: reading a zip in place
// ---------------------------------------------------------------------------

/**
 * Random access to the plaintext of one age file on disk. Every STREAM chunk
 * decrypts on its own, given its position and whether it is the last, so any
 * byte range can be read without decrypting the file to disk. The last chunk is
 * authenticated at open, so a truncated or extended part fails there; any
 * other chunk is authenticated before a byte of it is released.
 */
export class AgePartReader {
  readonly #handle: FileHandle;
  readonly #key: Buffer;
  readonly #payloadOffset: number;
  readonly #chunkCount: number;
  readonly #lastSealedBytes: number;
  /** Plaintext bytes of the file. */
  readonly plaintextSize: number;
  #cached: { index: number; plaintext: Buffer } | null = null;
  #closed = false;

  private constructor(handle: FileHandle, key: Buffer, payloadOffset: number, ciphertextBytes: number) {
    this.#handle = handle;
    this.#key = key;
    this.#payloadOffset = payloadOffset;
    this.#chunkCount = Math.ceil(ciphertextBytes / SEALED_CHUNK_BYTES);
    this.#lastSealedBytes = ciphertextBytes - (this.#chunkCount - 1) * SEALED_CHUNK_BYTES;
    this.plaintextSize = ciphertextBytes - this.#chunkCount * TAG_BYTES;
  }

  /** Opens `path`: parses the header, unlocks and MAC-checks it, and authenticates the last chunk. */
  static async open(path: string, unlock: AgeUnlocker): Promise<AgePartReader> {
    const handle = await open(path, "r");
    let key: Buffer | null = null;
    try {
      const { size } = await handle.stat();
      const head = Buffer.alloc(Math.min(size, MAX_HEADER_BYTES + 1));
      await handle.read(head, 0, head.length, 0);
      const header = parseAgeHeader(head);
      const fileKey = await openFileKey(header, unlock);
      const nonce = Buffer.alloc(PAYLOAD_NONCE_BYTES);
      const { bytesRead } = await handle.read(nonce, 0, PAYLOAD_NONCE_BYTES, header.bytes.length);
      if (bytesRead !== PAYLOAD_NONCE_BYTES) {
        fileKey.fill(0);
        throw new AgeError("header", "payload nonce is missing");
      }
      key = hkdf(fileKey, nonce, "payload");
      fileKey.fill(0);
      const payloadOffset = header.bytes.length + PAYLOAD_NONCE_BYTES;
      const ciphertextBytes = size - payloadOffset;
      if (ciphertextBytes === 0) {
        throw new AgeError("payload", "the payload has no chunks");
      }
      const lastSealed = ciphertextBytes - (Math.ceil(ciphertextBytes / SEALED_CHUNK_BYTES) - 1) * SEALED_CHUNK_BYTES;
      if (lastSealed < TAG_BYTES || (lastSealed === TAG_BYTES && ciphertextBytes > SEALED_CHUNK_BYTES)) {
        throw new AgeError("payload", "the last chunk is malformed");
      }
      const reader = new AgePartReader(handle, key, payloadOffset, ciphertextBytes);
      // Authenticates the last chunk now, so a truncated part fails to open; nothing is copied out.
      await reader.#chunk(reader.#chunkCount - 1, 0, 0);
      return reader;
    } catch (error) {
      key?.fill(0);
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  /** Plaintext bytes `[start, end)`. */
  async read(start: number, end: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.#range(start, end)) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  }

  /** A stream of plaintext bytes `[start, end)`. */
  createReadStream(start: number, end: number): Readable {
    return Readable.from(this.#range(start, end), { objectMode: false });
  }

  async *#range(start: number, end: number): AsyncGenerator<Buffer> {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > this.plaintextSize || start > end) {
      throw new RangeError("read outside the part");
    }
    let position = start;
    while (position < end) {
      const index = Math.floor(position / AGE_CHUNK_BYTES);
      const from = position - index * AGE_CHUNK_BYTES;
      const slice = await this.#chunk(index, from, end - index * AGE_CHUNK_BYTES);
      yield slice;
      position = index * AGE_CHUNK_BYTES + from + slice.length;
    }
  }

  /**
   * A copy of plaintext bytes `[from, min(to, chunk length))` of one chunk.
   * Copied before this returns, in the same step that found or decrypted the
   * chunk: the cached chunk is zeroed when another read replaces it or the
   * reader closes, which a concurrent read may do before the caller resumes.
   */
  async #chunk(index: number, from = 0, to = AGE_CHUNK_BYTES): Promise<Buffer> {
    if (this.#closed) {
      throw new Error("reader closed");
    }
    const copy = (plaintext: Buffer) => Buffer.from(plaintext.subarray(from, Math.min(plaintext.length, to)));
    if (this.#cached?.index === index) {
      return copy(this.#cached.plaintext);
    }
    const last = index === this.#chunkCount - 1;
    const sealed = Buffer.alloc(last ? this.#lastSealedBytes : SEALED_CHUNK_BYTES);
    const { bytesRead } = await this.#handle.read(
      sealed,
      0,
      sealed.length,
      this.#payloadOffset + index * SEALED_CHUNK_BYTES,
    );
    if (this.#closed) {
      throw new Error("reader closed");
    }
    const plaintext = bytesRead === sealed.length ? aeadOpen(this.#key, streamNonce(index, last), sealed) : null;
    if (!plaintext) {
      throw new AgeError("payload", "a chunk failed to authenticate");
    }
    this.#cached?.plaintext.fill(0);
    this.#cached = { index, plaintext };
    return copy(plaintext);
  }

  /** Closes the file and zeroes the key and the cached chunk. */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#cached?.plaintext.fill(0);
    this.#cached = null;
    this.#key.fill(0);
    await this.#handle.close();
  }
}

/** yauzl's reader over an `AgePartReader`; closing the zip closes the part. */
class AgeZipReader extends yauzl.RandomAccessReader {
  readonly #part: AgePartReader;

  constructor(part: AgePartReader) {
    super();
    this.#part = part;
  }

  override _readStreamForRange(start: number, end: number): Readable {
    return this.#part.createReadStream(start, end);
  }

  override close(callback: (err: Error | null) => void): void {
    this.#part.close().then(
      () => callback(null),
      (error: Error) => callback(error),
    );
  }
}

/**
 * Opens an encrypted part as a yauzl zip, read in place: nothing is decrypted
 * to disk. Options as `yauzl.open` takes them (`lazyEntries` is on by default
 * here, as every staged read uses it). The zip closes the part when it closes.
 */
export async function openAgePart(
  path: string,
  unlock: AgeUnlocker,
  options: yauzl.Options = { lazyEntries: true },
): Promise<yauzl.ZipFile> {
  const part = await AgePartReader.open(path, unlock);
  return new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.fromRandomAccessReader(new AgeZipReader(part), part.plaintextSize, options, (error, zipfile) => {
      if (error || !zipfile) {
        part.close().catch(() => undefined);
        reject(error ?? new Error("zip_open_failed"));
        return;
      }
      resolve(zipfile);
    });
  });
}
