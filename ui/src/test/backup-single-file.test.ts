/** @vitest-environment jsdom */

/**
 * Restore takes a backup downloaded as one file: the tar's entries are read
 * from their headers in the browser and each handed on as a slice of the
 * dropped file, so the parts and the manifest go on exactly as if they had
 * been dropped one by one, and the note travelling with them is passed over.
 * A tar this could not have written (a path, a link, a bad checksum) is
 * refused whole.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readDrop, readTarEntries } from "@/pages/backups/restore/part-reader";
import { bytesOf, installBlobReaders, manifestFile, tarHeader, tarOf, zipPart } from "./backup-fixtures";

beforeAll(() => installBlobReaders());

const NOTE = "A Player One backup\n\nMade: 1 October 2026\n";

async function entryOf(file: File): Promise<{ name: string; data: Uint8Array }> {
  return { name: file.name, data: await bytesOf(file) };
}

/** What the restore goes on with: per part its identity and size; the manifest's; what was refused. */
function shape(read: Awaited<ReturnType<typeof readDrop>>) {
  return {
    parts: read.parts.map((part) => ({
      key: part.key,
      exportId: part.exportId,
      partNumber: part.partNumber,
      bytes: part.bytes,
      encrypted: part.encrypted,
      identifiedBy: part.identifiedBy,
    })),
    manifest: read.manifest ? { key: read.manifest.key, exportId: read.manifest.exportId, partCount: read.manifest.partCount } : null,
    rejected: read.rejected,
  };
}

describe("a backup downloaded as one file", () => {
  it("restores as the same parts and manifest as the files dropped one by one, passing over the note", async () => {
    const parts = [zipPart("abc", 1, undefined, 700), zipPart("abc", 2, undefined, 40)];
    const manifest = manifestFile("abc", 2);
    const single = tarOf([
      ...(await Promise.all([...parts, manifest].map(entryOf))),
      { name: "info.txt", data: new TextEncoder().encode(NOTE) },
    ]);

    const fromOne = await readDrop([single]);
    const fromMany = await readDrop([...parts, manifest]);
    expect(shape(fromOne)).toEqual(shape(fromMany));
    expect(fromOne.rejected).toEqual([]);
    expect(fromOne.parts.map((part) => part.partNumber)).toEqual([1, 2]);
    // Each part is the very bytes it was, a slice of the dropped file, never a copy read whole.
    for (const [index, part] of fromOne.parts.entries()) {
      expect(await bytesOf(part.file)).toEqual(await bytesOf(parts[index]));
    }
    expect(fromOne.manifest?.partCount).toBe(2);
  });

  it("lists every entry with where its bytes are", async () => {
    const one = await entryOf(zipPart("abc", 1, undefined, 600));
    const two = await entryOf(zipPart("abc", 2));
    expect(await readTarEntries(tarOf([one, two]))).toEqual({
      entries: [
        { name: one.name, offset: 512, size: one.data.length },
        { name: two.name, offset: 512 + Math.ceil(one.data.length / 512) * 512 + 512, size: two.data.length },
      ],
      missing: null,
    });
  });

  it("names what a file cut short is missing, and still hands on the parts that are whole", async () => {
    const one = await entryOf(zipPart("abc", 1, undefined, 600));
    const two = await entryOf(zipPart("abc", 2));
    const whole = tarOf([one, two]);
    // Cut inside the second part.
    const inside = new File([whole.slice(0, 512 + Math.ceil(one.data.length / 512) * 512 + 512 + 10)], "export-abc.tar");
    const read = await readDrop([inside]);
    expect(read.parts.map((part) => part.partNumber)).toEqual([1]);
    expect(read.rejected).toEqual([{ name: `${two.name} (in export-abc.tar)`, reason: "cutShort" }]);
    // Cut cleanly after the first part, before the archive's closing blocks.
    const after = new File([whole.slice(0, 512 + Math.ceil(one.data.length / 512) * 512)], "export-abc.tar");
    expect((await readDrop([after])).rejected).toEqual([
      { name: `Whatever followed ${one.name} (in export-abc.tar)`, reason: "cutShort" },
    ]);
  });

  it("reads the single file's entries one at a time, never every part at once", async () => {
    const parts = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => entryOf(zipPart("abc", n, undefined, 300))));
    const single = tarOf([...parts, await entryOf(manifestFile("abc", 6))]);
    const original = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!;
    const read = original.value as (this: Blob) => Promise<ArrayBuffer>;
    let reading = 0;
    let most = 0;
    Object.defineProperty(Blob.prototype, "arrayBuffer", {
      configurable: true,
      value: async function arrayBuffer(this: Blob) {
        reading += 1;
        most = Math.max(most, reading);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return await read.call(this);
        } finally {
          reading -= 1;
        }
      },
    });
    try {
      const dropped = await readDrop([single]);
      expect(dropped.parts).toHaveLength(6);
    } finally {
      Object.defineProperty(Blob.prototype, "arrayBuffer", original);
    }
    expect(most).toBe(1);
  });

  it("refuses an archive it could not have written: a path, a folder, a link or a bad checksum", async () => {
    const part = await bytesOf(zipPart("abc", 1));
    const hostile: Array<[string, Uint8Array]> = [
      ["a path up", tarHeader("../export-abc-part-001.zip", part.length)],
      ["a folder", tarHeader("parts/export-abc-part-001.zip", part.length)],
      ["a prefix", tarHeader("export-abc-part-001.zip", part.length, { prefix: "../.." })],
      ["a symbolic link", tarHeader("export-abc-part-001.zip", 0, { type: "2" })],
      ["a directory", tarHeader("parts", 0, { type: "5" })],
      ["a bad checksum", tarHeader("export-abc-part-001.zip", part.length, { checksum: 1 })],
    ];
    for (const [what, header] of hostile) {
      const file = tarOf([header, part, new Uint8Array((512 - (part.length % 512)) % 512)], `${what}.tar`);
      const read = await readDrop([file]);
      expect(read.parts, what).toEqual([]);
      expect(read.rejected, what).toEqual([{ name: `${what}.tar`, reason: "notBackup" }]);
    }
  });

  it("refuses an archive inside the single file", async () => {
    const inner = tarOf([await entryOf(zipPart("abc", 1))], "export-inner.tar");
    const outer = tarOf([await entryOf(inner)]);
    const read = await readDrop([outer]);
    expect(read.parts).toEqual([]);
    // Named by the entry it found inside.
    expect(read.rejected).toEqual([{ name: "export-inner.tar", reason: "notBackup" }]);
  });
});

describe("the note that travels with a backup", () => {
  it("is passed over without a word, alone or beside the parts, whatever the browser renamed it", async () => {
    const note = (name: string) => new File([NOTE], name, { type: "text/plain" });
    const alone = await readDrop([note("export-abc-info.txt")]);
    expect(alone).toEqual({ parts: [], manifest: null, rejected: [] });
    const beside = await readDrop([zipPart("abc", 1), note("export-abc-info (1).txt"), note("info.txt"), manifestFile("abc", 1)]);
    expect(beside.rejected).toEqual([]);
    expect(beside.parts).toHaveLength(1);
    expect(beside.manifest?.exportId).toBe("abc");
  });

  it("is not a way past the reader: a large file with the note's name is still looked at", async () => {
    const big = new File([new Uint8Array(70 * 1024)], "info.txt");
    const read = await readDrop([big]);
    expect(read.rejected).toEqual([{ name: "info.txt", reason: "notBackup" }]);
  });
});
