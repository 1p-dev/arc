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

const NOTE = "An Easy backup\n\nMade: 1 October 2026\n";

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

  it("lists every entry with where its bytes are, and only the whole ones of a file cut short", async () => {
    const one = await entryOf(zipPart("abc", 1, undefined, 600));
    const two = await entryOf(zipPart("abc", 2));
    const whole = tarOf([one, two]);
    expect(await readTarEntries(whole)).toEqual([
      { name: one.name, offset: 512, size: one.data.length },
      { name: two.name, offset: 512 + Math.ceil(one.data.length / 512) * 512 + 512, size: two.data.length },
    ]);
    const cut = new File([whole.slice(0, 512 + one.data.length + 600)], "export-abc.tar");
    expect(await readTarEntries(cut)).toEqual([{ name: one.name, offset: 512, size: one.data.length }]);
    // A cut file still gives the parts that are whole; the restore then asks for the rest.
    const read = await readDrop([cut]);
    expect(read.parts.map((part) => part.partNumber)).toEqual([1]);
    expect(read.rejected).toEqual([]);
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
