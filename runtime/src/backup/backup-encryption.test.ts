// age encryption of backup parts (part-encryption.ts).
//
// The vectors in test/fixtures/age-cctv are the C2SP/CCTV age test vectors,
// age/testdata at commit 4448f2097b2daa812c91a26141f9f36c2096b9ca
// (https://github.com/C2SP/CCTV), copied byte for byte (0BSD, CC0 or Unlicense;
// no attribution required). Kept: every scrypt vector, and the format vectors
// (header, stanza, MAC, STREAM) that do not depend on the recipient type; those
// run with the vector's own `file key`, since only the scrypt recipient is
// implemented. Left out: armour and the X25519 and hybrid recipient vectors.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { inflateSync } from "node:zlib";
import archiver from "archiver";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type yauzl from "yauzl";
import { AGE_FILE_MAGIC, MAX_BACKUP_PASSPHRASE_LENGTH, MIN_BACKUP_PASSPHRASE_LENGTH } from "./full-contracts.js";
import {
  AGE_CHUNK_BYTES,
  AgeError,
  AgePartReader,
  BackupPassphrase,
  checkBackupPassphrase,
  checkPassphraseAgainstHeader,
  createAgeDecryptStream,
  createAgeEncryptStream,
  isAgeFileStart,
  openAgePart,
  parseAgeHeader,
  passphrasePartEncryption,
  passphraseUnlocker,
  readAgeHeaderBase64,
  type AgeUnlocker,
} from "./part-encryption.js";
import { ZipPartWriter } from "./zip-stream.js";

const VECTOR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../test/fixtures/age-cctv");
/** Low work factor for speed; the default (18) is exercised once, for the timing. */
const FAST = { logN: 10 };

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-age-"));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function passphrase(value = "correct horse battery staple"): BackupPassphrase {
  return BackupPassphrase.from(value);
}

async function encrypt(plaintext: Buffer, pass = passphrase(), logN = FAST.logN): Promise<Buffer> {
  const out: Buffer[] = [];
  await pipeline(Readable.from(chunked(plaintext)), await createAgeEncryptStream(pass, { logN }), collect(out));
  return Buffer.concat(out);
}

/** Feeds a buffer in uneven pieces, so chunk boundaries never line up with writes. */
function* chunked(data: Buffer): Generator<Buffer> {
  let offset = 0;
  let step = 1;
  while (offset < data.length) {
    const take = Math.min(data.length - offset, 1 + ((step * 7919) % 40_000));
    yield data.subarray(offset, offset + take);
    offset += take;
    step += 1;
  }
}

function collect(into: Buffer[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      into.push(Buffer.from(chunk));
      callback();
    },
  });
}

/** Decrypts through the stream; returns what was released and the error, if any. */
async function decrypt(ciphertext: Buffer, unlock: AgeUnlocker): Promise<{ released: Buffer; error: unknown }> {
  const out: Buffer[] = [];
  let error: unknown = null;
  try {
    await pipeline(Readable.from(chunked(ciphertext)), createAgeDecryptStream(unlock), collect(out));
  } catch (caught) {
    error = caught;
  }
  return { released: Buffer.concat(out), error };
}

function writeTemp(name: string, data: Buffer): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, data);
  return file;
}

async function readAllRandomAccess(file: string, unlock: AgeUnlocker): Promise<Buffer> {
  const reader = await AgePartReader.open(file, unlock);
  try {
    return await reader.read(0, reader.plaintextSize);
  } finally {
    await reader.close();
  }
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

const errorCode = (error: unknown): string | null => (error instanceof AgeError ? error.code : null);

// ---------------------------------------------------------------------------
// The C2SP/CCTV vectors
// ---------------------------------------------------------------------------

type Vector = {
  name: string;
  expect: "success" | "no match" | "HMAC failure" | "header failure" | "payload failure";
  payload?: string;
  fileKey?: Buffer;
  passphrases: string[];
  file: Buffer;
};

function loadVectors(): Vector[] {
  return fs
    .readdirSync(VECTOR_DIR)
    .toSorted()
    .map((name) => {
      const raw = fs.readFileSync(path.join(VECTOR_DIR, name));
      const split = raw.indexOf("\n\n");
      const meta = new Map<string, string[]>();
      for (const line of raw.subarray(0, split).toString("utf8").split("\n")) {
        const [key, value] = [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)];
        meta.set(key, [...(meta.get(key) ?? []), value]);
      }
      const body = raw.subarray(split + 2);
      return {
        name,
        expect: meta.get("expect")![0] as Vector["expect"],
        payload: meta.get("payload")?.[0],
        fileKey: meta.has("file key") ? Buffer.from(meta.get("file key")![0], "hex") : undefined,
        passphrases: meta.get("passphrase") ?? [],
        file: meta.get("compressed")?.[0] === "zlib" ? inflateSync(body) : body,
      };
    });
}

const EXPECTED_CODES: Record<Vector["expect"], string[]> = {
  success: [],
  "no match": ["no_match"],
  "HMAC failure": ["hmac"],
  "header failure": ["header", "not_age"],
  "payload failure": ["payload"],
};

describe("age test vectors (C2SP/CCTV)", () => {
  const vectors = loadVectors();

  it("loads the pinned set", () => {
    expect(vectors.length).toBe(81);
    expect(vectors.filter((vector) => vector.passphrases.length > 0).length).toBe(25);
  });

  for (const vector of vectors) {
    it(`${vector.name}: ${vector.expect}`, async () => {
      // Passphrase vectors run the real scrypt unwrap; the others inject the
      // vector's file key, which exercises the header, MAC and STREAM rules.
      const unlock: AgeUnlocker =
        vector.passphrases.length > 0
          ? passphraseUnlocker(BackupPassphrase.from(vector.passphrases[0]))
          : async () => {
              if (!vector.fileKey) {
                throw new AgeError("no_match", "no file key");
              }
              return Buffer.from(vector.fileKey);
            };
      const { released, error } = await decrypt(vector.file, unlock);
      if (vector.expect === "success") {
        expect(error).toBeNull();
      } else {
        expect(EXPECTED_CODES[vector.expect]).toContain(errorCode(error));
      }
      // Everything released must be exactly what the reference implementation
      // releases, even when decryption fails part-way.
      if (vector.payload) {
        expect(sha256(released)).toBe(vector.payload);
      }
      // The random-access reader agrees on every success and refuses every
      // payload failure (it never releases a chunk it has not authenticated).
      if (vector.expect === "success" || vector.expect === "payload failure") {
        const file = writeTemp(`vector-${vector.name}`, vector.file);
        const read = readAllRandomAccess(file, unlock);
        if (vector.expect === "success") {
          expect(sha256(await read)).toBe(vector.payload);
        } else {
          await expect(read).rejects.toBeInstanceOf(AgeError);
        }
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Round trips and failure modes of our own output
// ---------------------------------------------------------------------------

describe("part encryption round trip", () => {
  const sizes = [0, 1, AGE_CHUNK_BYTES - 1, AGE_CHUNK_BYTES, AGE_CHUNK_BYTES + 1, 3 * AGE_CHUNK_BYTES, 200_003];

  for (const size of sizes) {
    it(`round-trips ${size} bytes through the stream and the random-access reader`, async () => {
      const plaintext = randomBytes(size);
      const pass = passphrase();
      const ciphertext = await encrypt(plaintext, pass);
      expect(ciphertext.subarray(0, AGE_FILE_MAGIC.length).toString("latin1")).toBe(AGE_FILE_MAGIC);
      expect(isAgeFileStart(ciphertext)).toBe(true);

      const { released, error } = await decrypt(ciphertext, passphraseUnlocker(pass));
      expect(error).toBeNull();
      expect(released.equals(plaintext)).toBe(true);

      const file = writeTemp(`round-${size}.age`, ciphertext);
      const reader = await AgePartReader.open(file, passphraseUnlocker(pass));
      try {
        expect(reader.plaintextSize).toBe(size);
        expect((await reader.read(0, size)).equals(plaintext)).toBe(true);
        if (size > 10) {
          const start = Math.floor(size / 3);
          const end = Math.min(size, start + AGE_CHUNK_BYTES + 17);
          expect((await reader.read(start, end)).equals(plaintext.subarray(start, end))).toBe(true);
        }
      } finally {
        await reader.close();
      }
    });
  }

  it("writes the header age writes: one scrypt stanza with a 16-byte salt and the work factor", async () => {
    const ciphertext = await encrypt(Buffer.from("hello"));
    const header = parseAgeHeader(ciphertext);
    expect(header.stanzas).toHaveLength(1);
    expect(header.stanzas[0].type).toBe("scrypt");
    expect(Buffer.from(header.stanzas[0].args[0], "base64")).toHaveLength(16);
    expect(header.stanzas[0].args[1]).toBe(String(FAST.logN));
    expect(header.stanzas[0].body).toHaveLength(32);
  });

  it("gives every part its own salt and file key", async () => {
    const encryption = passphrasePartEncryption(passphrase(), FAST);
    const outputs: Buffer[] = [];
    for (let part = 0; part < 2; part += 1) {
      const out: Buffer[] = [];
      await pipeline(
        Readable.from([Buffer.from("same plaintext")]),
        await encryption.createEncryptStream(),
        collect(out),
      );
      outputs.push(Buffer.concat(out));
    }
    const [first, second] = outputs.map((output) => parseAgeHeader(output));
    expect(first.stanzas[0].args[0]).not.toBe(second.stanzas[0].args[0]);
    expect(first.stanzas[0].body.equals(second.stanzas[0].body)).toBe(false);
    expect(outputs[0].equals(outputs[1])).toBe(false);
  });

  it("the part writer's parts, encrypted with a passphrase, are age files that open in place", async () => {
    const pass = passphrase();
    const outDir = fs.mkdtempSync(path.join(tmp, "writer-"));
    const writer = new ZipPartWriter({
      outDir,
      exportId: "abc123",
      partBytesThreshold: 100_000,
      encryption: passphrasePartEncryption(pass, FAST),
    });
    const first = randomBytes(150_000);
    const second = randomBytes(80_000);
    await writer.append("files/state/first.bin", first);
    await writer.append("files/state/second.bin", second);
    const parts = await writer.close();
    expect(parts.map((part) => part.filename)).toEqual([
      "export-abc123-part-001.zip.age",
      "export-abc123-part-002.zip.age",
    ]);
    const read = new Map<string, Buffer>();
    for (const part of parts) {
      const bytes = fs.readFileSync(part.path);
      expect(isAgeFileStart(bytes)).toBe(true);
      expect(part.sha256).toBe(sha256(bytes));
      for (const [name, data] of await readZip(await openAgePart(part.path, passphraseUnlocker(pass)))) {
        read.set(name, data);
      }
    }
    expect(read.get("files/state/first.bin")!.equals(first)).toBe(true);
    expect(read.get("files/state/second.bin")!.equals(second)).toBe(true);
  });

  it("an encrypted zip part opens in place and reads its entries back", async () => {
    const pass = passphrase();
    const file = path.join(tmp, "export-abc-part-001.zip.age");
    const archive = archiver("zip", { zlib: { level: 6 } });
    const big = randomBytes(300_000);
    const written = pipeline(archive, await createAgeEncryptStream(pass, FAST), fs.createWriteStream(file));
    archive.append(Buffer.from('{"v":1}'), { name: "part.json", store: true });
    archive.append(big, { name: "files/state/big.bin" });
    await archive.finalize();
    await written;

    const zip = await openAgePart(file, passphraseUnlocker(pass));
    const entries = await readZip(zip);
    expect([...entries.keys()]).toEqual(["part.json", "files/state/big.bin"]);
    expect(entries.get("part.json")!.toString()).toBe('{"v":1}');
    expect(entries.get("files/state/big.bin")!.equals(big)).toBe(true);
    // Nothing readable in the file itself: entry names are not in clear.
    expect(fs.readFileSync(file).includes(Buffer.from("files/state/big.bin"))).toBe(false);
  });
});

function readZip(zip: yauzl.ZipFile): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, Buffer>();
    zip.on("entry", (entry: yauzl.Entry) => {
      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
          reject(error);
          return;
        }
        const parts: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => parts.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => {
          entries.set(entry.fileName, Buffer.concat(parts));
          zip.readEntry();
        });
      });
    });
    zip.on("end", () => {
      zip.close();
      resolve(entries);
    });
    zip.on("error", reject);
    zip.readEntry();
  });
}

describe("part encryption refusals", () => {
  const plaintext = randomBytes(3 * AGE_CHUNK_BYTES + 5000);
  let pass: BackupPassphrase;
  let ciphertext: Buffer;
  let headerLength: number;

  beforeAll(async () => {
    pass = passphrase();
    ciphertext = await encrypt(plaintext, pass);
    headerLength = parseAgeHeader(ciphertext).bytes.length;
  });

  it("refuses a wrong passphrase from the header alone, in about a second at the backup's work factor", async () => {
    const right = passphrase("the right passphrase");
    const part = await encrypt(Buffer.from("secret"), right, 18);
    const headerOnly = parseAgeHeader(part).bytes;
    const started = performance.now();
    const check = await checkPassphraseAgainstHeader(headerOnly, passphrase("a wrong passphrase"));
    const elapsed = performance.now() - started;
    expect(check.result).toBe("wrong_passphrase");
    // One scrypt at 2^18: about 0.8 s on the dev box; generous for CI.
    expect(elapsed).toBeLessThan(10_000);
    const ok = await checkPassphraseAgainstHeader(headerOnly, right);
    expect(ok.result).toBe("ok");
    if (ok.result === "ok") {
      expect(ok.fileKey).toHaveLength(16);
      ok.fileKey.fill(0);
    }
  });

  it("refuses a wrong passphrase through the stream and the reader, releasing nothing", async () => {
    const wrong = passphraseUnlocker(passphrase("not the passphrase"));
    const { released, error } = await decrypt(ciphertext, wrong);
    expect(errorCode(error)).toBe("no_match");
    expect(released.length).toBe(0);
    await expect(readAllRandomAccess(writeTemp("wrong.age", ciphertext), wrong)).rejects.toMatchObject({
      code: "no_match",
    });
  });

  it("detects truncation at a chunk boundary, inside a chunk, before the payload and inside the header", async () => {
    const payloadStart = headerLength + 16;
    const cuts = {
      "after the first chunk": payloadStart + AGE_CHUNK_BYTES + 16,
      "inside the second chunk": payloadStart + AGE_CHUNK_BYTES + 16 + 1000,
      "before the payload": payloadStart,
      "inside the header": headerLength - 10,
    };
    for (const [label, cut] of Object.entries(cuts)) {
      const truncated = ciphertext.subarray(0, cut);
      const { released, error } = await decrypt(truncated, passphraseUnlocker(pass));
      expect(error, label).toBeInstanceOf(AgeError);
      // Whatever came out is an authenticated prefix, never more.
      expect(plaintext.subarray(0, released.length).equals(released), label).toBe(true);
      expect(released.length, label).toBeLessThan(plaintext.length);
      await expect(
        readAllRandomAccess(writeTemp("truncated.age", truncated), passphraseUnlocker(pass)),
        label,
      ).rejects.toBeInstanceOf(Error);
    }
  });

  it("detects a flipped byte in the MAC, the stanza, the nonce and the payload", async () => {
    const macByte = headerLength - 5;
    const stanzaBodyByte = parseAgeHeader(ciphertext).macInput.length - 10;
    const nonceByte = headerLength + 3;
    const secondChunkByte = headerLength + 16 + AGE_CHUNK_BYTES + 16 + 100;
    const cases: Array<[string, number, string[]]> = [
      ["MAC", macByte, ["header", "hmac"]],
      ["stanza body", stanzaBodyByte, ["header", "no_match"]],
      ["payload nonce", nonceByte, ["payload"]],
      ["second chunk", secondChunkByte, ["payload"]],
    ];
    for (const [label, offset, codes] of cases) {
      const tampered = Buffer.from(ciphertext);
      tampered[offset] ^= 0x01;
      const { released, error } = await decrypt(tampered, passphraseUnlocker(pass));
      expect(codes, label).toContain(errorCode(error));
      expect(plaintext.subarray(0, released.length).equals(released), label).toBe(true);
      if (label === "second chunk") {
        expect(released.length, label).toBe(AGE_CHUNK_BYTES);
        const reader = await AgePartReader.open(writeTemp("flipped.age", tampered), passphraseUnlocker(pass));
        try {
          expect((await reader.read(0, 100)).equals(plaintext.subarray(0, 100))).toBe(true);
          await expect(reader.read(AGE_CHUNK_BYTES, AGE_CHUNK_BYTES + 10)).rejects.toMatchObject({ code: "payload" });
        } finally {
          await reader.close();
        }
      }
    }
  });

  it("refuses trailing data after the last chunk", async () => {
    const extended = Buffer.concat([ciphertext, Buffer.from("x")]);
    const { error } = await decrypt(extended, passphraseUnlocker(pass));
    expect(errorCode(error)).toBe("payload");
    await expect(
      readAllRandomAccess(writeTemp("extended.age", extended), passphraseUnlocker(pass)),
    ).rejects.toMatchObject({ code: "payload" });
  });

  it("hands each of two concurrent reads its own bytes, while the other replaces the cached chunk", async () => {
    const file = writeTemp("concurrent.age", ciphertext);
    const reader = await AgePartReader.open(file, passphraseUnlocker(pass));
    const probe = await fs.promises.open(file, "r");
    const fileHandle = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> };
    await probe.close();
    const read = fileHandle.read;
    // Each file read is held back, then both are let go in one step, so the two
    // reads decrypt their chunks back to back.
    const held: Array<() => void> = [];
    const spy = vi.spyOn(fileHandle, "read").mockImplementation(function (this: unknown, ...args: unknown[]) {
      return read.apply(this, args).then((value) => new Promise((resolve) => held.push(() => resolve(value))));
    });
    try {
      const first = reader.read(0, 100);
      const second = reader.read(AGE_CHUNK_BYTES, AGE_CHUNK_BYTES + 100);
      await vi.waitFor(() => expect(held).toHaveLength(2));
      for (const release of held.splice(0)) {
        release();
      }
      const [a, b] = await Promise.all([first, second]);
      expect(a.equals(plaintext.subarray(0, 100))).toBe(true);
      expect(b.equals(plaintext.subarray(AGE_CHUNK_BYTES, AGE_CHUNK_BYTES + 100))).toBe(true);
    } finally {
      spy.mockRestore();
      await reader.close();
    }
  });

  it("tells a non-age file apart", async () => {
    const zip = Buffer.from("PK\x03\x04 a plain zip part");
    expect(isAgeFileStart(zip)).toBe(false);
    expect((await checkPassphraseAgainstHeader(zip, pass)).result).toBe("not_age");
    const { error } = await decrypt(zip, passphraseUnlocker(pass));
    expect(errorCode(error)).toBe("not_age");
  });

  it("reads a part's header for the move listing", async () => {
    const file = writeTemp("listing.age", ciphertext);
    const header = Buffer.from(await readAgeHeaderBase64(file), "base64");
    expect(header.equals(ciphertext.subarray(0, headerLength))).toBe(true);
    expect((await checkPassphraseAgainstHeader(header, pass)).result).toBe("ok");
  });
});

describe("the passphrase", () => {
  it("never prints, serialises or logs its value, and is gone after dispose", async () => {
    const secret = "canary-passphrase-6f1d"; // secret-scan-ok: a test canary, not a credential
    const pass = BackupPassphrase.from(secret);
    expect(JSON.stringify({ pass })).not.toContain(secret);
    expect(String(pass)).not.toContain(secret);
    expect(inspect(pass)).not.toContain(secret);
    expect(inspect({ nested: { pass } }, { depth: 5 })).not.toContain(secret);
    pass.dispose();
    expect(pass.disposed).toBe(true);
    await expect(pass.use(async () => undefined)).rejects.toThrow("passphrase_disposed");
  });

  it("is checked before any key is derived", () => {
    expect(checkBackupPassphrase(undefined)).toEqual({ ok: false, problem: "passphrase_required" });
    expect(checkBackupPassphrase("")).toEqual({ ok: false, problem: "passphrase_required" });
    // The contract's bounds, exactly at each edge.
    expect(checkBackupPassphrase("x".repeat(MIN_BACKUP_PASSPHRASE_LENGTH - 1))).toEqual({
      ok: false,
      problem: "weak_passphrase",
    });
    expect(checkBackupPassphrase("x".repeat(MIN_BACKUP_PASSPHRASE_LENGTH))).toEqual({ ok: true });
    expect(checkBackupPassphrase("x".repeat(MAX_BACKUP_PASSPHRASE_LENGTH))).toEqual({ ok: true });
    expect(checkBackupPassphrase("x".repeat(MAX_BACKUP_PASSPHRASE_LENGTH + 1))).toEqual({
      ok: false,
      problem: "passphrase_too_long",
    });
    expect(() => BackupPassphrase.from("x".repeat(MAX_BACKUP_PASSPHRASE_LENGTH + 1))).toThrow("invalid_passphrase");
  });
});

// ---------------------------------------------------------------------------
// Interoperability with the open-source `age` tool, when it is on PATH
// ---------------------------------------------------------------------------

function onPath(command: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

const AGE_BINARY = onPath("age");
// age reads a passphrase from the terminal only; `script` (util-linux) gives it one.
const SCRIPT_BINARY = onPath("script");

/** Runs `age` with its terminal fed `input`. */
function runAge(args: string[], input: string): void {
  const command = [AGE_BINARY!, ...args].map((arg) => `'${arg.replace(/'/g, "'\\''")}'`).join(" ");
  const result = spawnSync(SCRIPT_BINARY!, ["-qec", command, "/dev/null"], {
    input,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.status !== 0) {
    throw new Error(`age exited ${result.status}`);
  }
}

describe.skipIf(!AGE_BINARY || !SCRIPT_BINARY || process.platform === "win32")("the age tool (on PATH)", () => {
  it("decrypts a part we wrote, at the backup's work factor", async () => {
    const secret = "an interop passphrase";
    const plaintext = randomBytes(2 * AGE_CHUNK_BYTES + 777);
    const encrypted = writeTemp("ours.zip.age", await encrypt(plaintext, BackupPassphrase.from(secret), 18));
    const output = path.join(tmp, "ours.out");
    runAge(["-d", "-o", output, encrypted], `${secret}\n`);
    expect(fs.readFileSync(output).equals(plaintext)).toBe(true);
  });

  it("writes a file we decrypt", async () => {
    const secret = "another interop passphrase";
    const plaintext = randomBytes(AGE_CHUNK_BYTES * 2);
    const input = writeTemp("theirs.bin", plaintext);
    const encrypted = path.join(tmp, "theirs.age");
    runAge(["-p", "-o", encrypted, input], `${secret}\n${secret}\n`);
    const { released, error } = await decrypt(
      fs.readFileSync(encrypted),
      passphraseUnlocker(BackupPassphrase.from(secret)),
    );
    expect(error).toBeNull();
    expect(released.equals(plaintext)).toBe(true);
  });
});
