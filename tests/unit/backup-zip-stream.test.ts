import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { ZipPartWriter, sha256File } from "../../easyclaw/src/backup/zip-stream.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-zip-"));
});

afterEach(() => {
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** A real zip starts with the local-file-header magic "PK\x03\x04". */
function isZipFile(path: string): boolean {
  const fd = nodeFs.openSync(path, "r");
  try {
    const buf = Buffer.alloc(4);
    nodeFs.readSync(fd, buf, 0, 4, 0);
    return buf[0] === 0x50 && buf[1] === 0x4b;
  } finally {
    nodeFs.closeSync(fd);
  }
}

describe("ZipPartWriter", () => {
  it("rolls over into multiple parts once appended bytes pass the threshold", async () => {
    // Regression for the dead-rollover bug: archiver.pointer() lagged, so a
    // pointer()-based check never fired. We now track appended bytes ourselves.
    const w = new ZipPartWriter({
      outDir: tmpDir,
      exportId: "exp1",
      partBytesThreshold: 1024,
      compressionLevel: 0,
    });
    for (let i = 0; i < 6; i++) {
      await w.append(`f${i}.bin`, Buffer.alloc(1024, i));
    }
    const parts = await w.close();
    expect(parts.length).toBeGreaterThan(1);
    for (let i = 0; i < parts.length; i++) {
      expect(parts[i].partNumber).toBe(i + 1);
      expect(nodeFs.existsSync(parts[i].path)).toBe(true);
      // sha256 in the written-part metadata matches the file on disk.
      expect(parts[i].sha256).toBe(await sha256File(parts[i].path));
    }
  });

  it("produces a single valid zip part below the threshold", async () => {
    const w = new ZipPartWriter({
      outDir: tmpDir,
      exportId: "exp2",
      partBytesThreshold: 10 * 1024 * 1024,
    });
    await w.append("a.txt", "hello");
    await w.append("b.txt", "world");
    const parts = await w.close();
    expect(parts.length).toBe(1);
    expect(isZipFile(parts[0].path)).toBe(true);
    expect(parts[0].bytes).toBeGreaterThan(0);
  });

  it("returns [] for an empty writer", async () => {
    const w = new ZipPartWriter({ outDir: tmpDir, exportId: "exp3" });
    const parts = await w.close();
    expect(parts).toEqual([]);
  });

  it("ensureOpen opens a part so openPartNumber counts the manifest's part", async () => {
    const w = new ZipPartWriter({ outDir: tmpDir, exportId: "exp4" });
    expect(w.openPartNumber).toBe(0);
    await w.ensureOpen();
    expect(w.openPartNumber).toBe(1);
    await w.append("x.txt", "y");
    const parts = await w.close();
    expect(parts.length).toBe(1);
  });
});
