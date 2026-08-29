import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildZipFromDir, summarizeDirForZip } from "../../easyclaw/src/workspaces/zip-builder.js";

/**
 * The workspace directory download, pinned before it moves.
 *
 * There is no zip library behind this: the module writes the ZIP container
 * itself (local file headers, central directory, EOCD), so every offset, size
 * and CRC in the archive is arithmetic that a relocation can quietly break. A
 * byte wrong in the central directory does not throw -- it produces a file
 * whose only symptom is that the user's unzip tool refuses it, hours later and
 * on their machine. So these tests read the archive back the way an unzip tool
 * does: parse the EOCD, walk the central directory, follow each entry's local
 * offset, inflate, and compare against the file that went in. The CRC is
 * checked against `zlib.crc32`, an implementation this module does not share.
 *
 * `summarizeDirForZip` is the pre-download confirmation dialog's numbers, and
 * its contract is that it walks EXACTLY what the zip would package. The two
 * walks are pinned against each other rather than separately, because the value
 * of the dialog is that it does not lie about what is coming.
 */

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zip-builder-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relativePath: string, contents: string | Buffer): string {
  const absolute = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
  return absolute;
}

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const EOCD_SIZE = 22;

type ZipEntry = {
  name: string;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  /** What a reader gets back out: inflated when deflated, raw when stored. */
  contents: Buffer;
};

/** Read an archive the way an unzip tool does: EOCD, central directory, then each local entry. */
function readZip(zip: Buffer): ZipEntry[] {
  const eocd = zip.length - EOCD_SIZE;
  expect(eocd, "archive is shorter than an EOCD record").toBeGreaterThanOrEqual(0);
  expect(zip.readUInt32LE(eocd)).toBe(EOCD_SIGNATURE);
  // No archive comment is ever written, so the EOCD is exactly the last 22 bytes.
  expect(zip.readUInt16LE(eocd + 20)).toBe(0);
  expect(zip.readUInt16LE(eocd + 4), "multi-disk fields").toBe(0);
  expect(zip.readUInt16LE(eocd + 6), "multi-disk fields").toBe(0);

  const count = zip.readUInt16LE(eocd + 8);
  expect(zip.readUInt16LE(eocd + 10), "this-disk count differs from the total").toBe(count);
  const centralSize = zip.readUInt32LE(eocd + 12);
  const centralStart = zip.readUInt32LE(eocd + 16);
  expect(centralStart + centralSize, "central directory does not end at the EOCD").toBe(eocd);

  const entries: ZipEntry[] = [];
  let cursor = centralStart;
  for (let index = 0; index < count; index += 1) {
    expect(zip.readUInt32LE(cursor)).toBe(CENTRAL_HEADER_SIGNATURE);
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const dosTime = zip.readUInt16LE(cursor + 12);
    const dosDate = zip.readUInt16LE(cursor + 14);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.toString("utf-8", cursor + 46, cursor + 46 + nameLength);

    // Follow the offset the central directory advertises, which is the only way
    // a reader finds the bytes at all.
    expect(zip.readUInt32LE(localOffset)).toBe(LOCAL_HEADER_SIGNATURE);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    expect(zip.toString("utf-8", localOffset + 30, localOffset + 30 + localNameLength)).toBe(name);
    expect(zip.readUInt16LE(localOffset + 10), "local time differs from central").toBe(dosTime);
    expect(zip.readUInt16LE(localOffset + 12), "local date differs from central").toBe(dosDate);
    expect(zip.readUInt32LE(localOffset + 14), "local crc differs from central").toBe(crc);
    expect(zip.readUInt32LE(localOffset + 18), "local size differs from central").toBe(
      compressedSize,
    );
    expect(zip.readUInt32LE(localOffset + 22), "local size differs from central").toBe(
      uncompressedSize,
    );

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const stored = zip.subarray(dataStart, dataStart + compressedSize);
    const contents = method === 8 ? zlib.inflateRawSync(stored) : Buffer.from(stored);

    entries.push({
      name,
      flags,
      method,
      dosTime,
      dosDate,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset,
      contents,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  expect(cursor, "central directory entries do not fill the directory").toBe(eocd);
  return entries;
}

function byName(entries: ZipEntry[]): Map<string, ZipEntry> {
  return new Map(entries.map((entry) => [entry.name, entry]));
}

/**
 * Deterministic bytes with no structure for deflate to find: a hash chain from
 * a fixed seed. A cheap arithmetic pattern is NOT incompressible -- it has a
 * short period, deflate finds it, and the "stored" branch is never exercised.
 */
function incompressibleBytes(length: number): Buffer {
  const parts: Buffer[] = [];
  let block = createHash("sha256").update("zip-builder-pin").digest();
  for (let written = 0; written < length; written += block.length) {
    parts.push(block);
    block = createHash("sha256").update(block).digest();
  }
  return Buffer.concat(parts).subarray(0, length);
}

describe("buildZipFromDir writes an archive a reader can open", () => {
  it("packages every regular file, dotfiles included, under a posix relative name", async () => {
    write("top.txt", "top level");
    write("nested/inner.txt", "one down");
    write("nested/deeper/leaf.txt", "two down");
    write(".hidden", "dotfiles are packaged, the same as the walk the summary reports");
    fs.mkdirSync(path.join(root, "empty-dir"));

    const entries = byName(readZip(await buildZipFromDir(root, root)));

    // Directories are not entries; only the files under them are.
    expect([...entries.keys()].toSorted()).toEqual([
      ".hidden",
      "nested/deeper/leaf.txt",
      "nested/inner.txt",
      "top.txt",
    ]);
    expect(entries.get("nested/deeper/leaf.txt")!.contents.toString("utf-8")).toBe("two down");
    expect(entries.get("top.txt")!.contents.toString("utf-8")).toBe("top level");
  });

  it("round-trips the bytes and the CRC of every entry", async () => {
    const compressible = Buffer.from("agency ".repeat(400), "utf-8");
    const incompressible = incompressibleBytes(4096);
    write("compressible.txt", compressible);
    write("incompressible.bin", incompressible);

    const entries = byName(readZip(await buildZipFromDir(root, root)));

    for (const [name, source] of [
      ["compressible.txt", compressible],
      ["incompressible.bin", incompressible],
    ] as const) {
      const entry = entries.get(name)!;
      expect(entry.contents.equals(source), `${name} did not round-trip`).toBe(true);
      expect(entry.uncompressedSize).toBe(source.length);
      // zlib's CRC-32, not the module's own table.
      expect(entry.crc).toBe(zlib.crc32(source));
    }
  });

  it("deflates when that is smaller and stores verbatim when it is not", async () => {
    const compressible = Buffer.from("agency ".repeat(400), "utf-8");
    const incompressible = incompressibleBytes(4096);
    write("compressible.txt", compressible);
    write("incompressible.bin", incompressible);

    const entries = byName(readZip(await buildZipFromDir(root, root)));

    const deflated = entries.get("compressible.txt")!;
    expect(deflated.method, "compressible content should be deflated").toBe(8);
    expect(deflated.compressedSize).toBeLessThan(deflated.uncompressedSize);

    const storedEntry = entries.get("incompressible.bin")!;
    expect(storedEntry.method, "incompressible content should be stored").toBe(0);
    expect(storedEntry.compressedSize).toBe(storedEntry.uncompressedSize);
  });

  it("marks every name as UTF-8 and keeps a non-ASCII name readable", async () => {
    write("rapport-févr.txt", "accents survive");

    const entries = readZip(await buildZipFromDir(root, root));

    expect(entries).toHaveLength(1);
    // Bit 11 of the general-purpose flags is what tells a reader the name is
    // UTF-8 rather than CP437; without it accented names come back mangled.
    expect(entries[0].flags & 0x0800).toBe(0x0800);
    expect(entries[0].name).toBe("rapport-févr.txt");
  });

  it("stamps each entry with its own modification time, in DOS local time", async () => {
    write("dated.txt", "when");
    const when = new Date(2021, 4, 17, 14, 35, 21); // local time, odd seconds
    fs.utimesSync(path.join(root, "dated.txt"), when, when);

    const [entry] = readZip(await buildZipFromDir(root, root));

    expect(entry.dosDate & 0x1f).toBe(when.getDate());
    expect((entry.dosDate >> 5) & 0xf).toBe(when.getMonth() + 1);
    expect(((entry.dosDate >> 9) & 0x7f) + 1980).toBe(when.getFullYear());
    expect((entry.dosTime >> 11) & 0x1f).toBe(when.getHours());
    expect((entry.dosTime >> 5) & 0x3f).toBe(when.getMinutes());
    // DOS timestamps carry two-second resolution, so an odd second rounds down.
    expect((entry.dosTime & 0x1f) * 2).toBe(20);
  });

  it("leaves symlinks out of the archive rather than following them", async () => {
    write("real.txt", "inside the workspace");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "zip-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "not the workspace's to hand out");
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
      fs.symlinkSync(outside, path.join(root, "escape-dir"));

      const entries = byName(readZip(await buildZipFromDir(root, root)));

      expect([...entries.keys()]).toEqual(["real.txt"]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("writes a valid empty archive for an empty directory", async () => {
    const zip = await buildZipFromDir(root, root);

    expect(zip).toHaveLength(EOCD_SIZE);
    expect(readZip(zip)).toEqual([]);
  });

  it("refuses to build past the 500 MB cap with workspace_zip_too_large", async () => {
    // The cap is on the archive under construction, so the only way to reach it
    // is a payload that large. A sparse file costs no disk and reads back as
    // zeroes; the guard fires before compression, so nothing deflates 500 MB.
    const handle = fs.openSync(path.join(root, "huge.bin"), "w");
    fs.ftruncateSync(handle, 500 * 1024 * 1024 + 1);
    fs.closeSync(handle);

    await expect(buildZipFromDir(root, root)).rejects.toThrow("workspace_zip_too_large");
  }, 60_000);
});

describe("summarizeDirForZip describes the archive before it is built", () => {
  it("counts what the zip would package, and samples the largest files first", async () => {
    write("small.txt", "a");
    write("nested/medium.txt", "b".repeat(500));
    write("nested/deeper/large.txt", "c".repeat(5_000));
    write(".hidden", "d".repeat(50));

    const summary = await summarizeDirForZip(root);

    expect(summary.fileCount).toBe(4);
    expect(summary.dirCount).toBe(2);
    expect(summary.totalBytes).toBe(1 + 500 + 5_000 + 50);
    expect(summary.truncated).toBe(false);
    expect(summary.sample.map((file) => file.path)).toEqual([
      "nested/deeper/large.txt",
      "nested/medium.txt",
      ".hidden",
      "small.txt",
    ]);
    expect(summary.sample[0].size).toBe(5_000);
  });

  it("walks exactly what the zip packages, so the dialog cannot overstate it", async () => {
    write("top.txt", "one");
    write("nested/inner.txt", "two");
    write(".hidden", "three");
    fs.mkdirSync(path.join(root, "empty-dir"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "zip-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "x");
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));

      const summary = await summarizeDirForZip(root);
      const packaged = readZip(await buildZipFromDir(root, root));

      expect(summary.fileCount).toBe(packaged.length);
      expect(summary.sample.map((file) => file.path).toSorted()).toEqual(
        packaged.map((entry) => entry.name).toSorted(),
      );
      expect(summary.totalBytes).toBe(
        packaged.reduce((total, entry) => total + entry.uncompressedSize, 0),
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("caps the sample at ten files however many there are", async () => {
    for (let index = 0; index < 25; index += 1) {
      write(`file-${index}.txt`, "x".repeat(index + 1));
    }

    const summary = await summarizeDirForZip(root);

    expect(summary.fileCount).toBe(25);
    expect(summary.sample).toHaveLength(10);
    expect(summary.sample[0].path).toBe("file-24.txt");
    expect(summary.sample.at(-1)!.path).toBe("file-15.txt");
  });

  it("reports zeroes for an empty directory rather than failing", async () => {
    expect(await summarizeDirForZip(root)).toEqual({
      fileCount: 0,
      dirCount: 0,
      totalBytes: 0,
      sample: [],
      truncated: false,
    });
  });

  it("skips an entry it cannot stat instead of abandoning the summary", async () => {
    if (process.getuid?.() === 0) {
      // root ignores the directory mode, so the unreadable case cannot be staged.
      return;
    }
    write("readable.txt", "counted");
    const locked = path.join(root, "locked");
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, "hidden-from-stat.txt"), "not counted");
    // Readable but not searchable: readdir lists the child, stat on it is denied.
    fs.chmodSync(locked, 0o400);
    try {
      const summary = await summarizeDirForZip(root);

      expect(summary.fileCount).toBe(1);
      expect(summary.dirCount).toBe(1);
      expect(summary.totalBytes).toBe("counted".length);
      expect(summary.sample.map((file) => file.path)).toEqual(["readable.txt"]);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it("stops at twenty thousand files and says the counts are lower bounds", async () => {
    const many = path.join(root, "many");
    fs.mkdirSync(many);
    for (let index = 0; index < 20_001; index += 1) {
      fs.writeFileSync(path.join(many, `f${index}.txt`), "x");
    }

    const summary = await summarizeDirForZip(root);

    expect(summary.truncated).toBe(true);
    expect(summary.fileCount).toBe(20_000);
    // The walk abandons the rest, so the byte total is a floor, not a total.
    expect(summary.totalBytes).toBe(20_000);
  }, 60_000);
});
