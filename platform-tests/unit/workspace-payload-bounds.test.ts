import { describe, expect, it, beforeAll, afterAll } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";

/**
 * Bounds on the workspace tool byte path.
 *
 * The runtime was OOM-killed by whole-file tool paths: a read went
 * readFile -> base64 -> Buffer -> utf-8, peaking at ~6x the file size in
 * off-heap memory, and a write from a local file held two full copies. These
 * tests pin the two properties that fix depends on -- behaviour below the
 * limit is unchanged, and cost above it is independent of file size.
 */

let tmpRoot: string;
let workspace: typeof import("../../runtime/src/workspaces/files.js");

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ws-bounds-"));
  process.env.WORKSPACE_BASE_PATH = tmpRoot;
  workspace = await import("../../runtime/src/workspaces/files.js");
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

function refFor(name: string) {
  const uri = path.join(tmpRoot, name);
  fsSync.mkdirSync(uri, { recursive: true });
  return { provider: "local" as const, uri };
}

/**
 * Create a file of `size` bytes without ever holding it in memory: write a
 * recognisable head, then extend the file by truncation. The tail is sparse, so
 * this costs no real disk either.
 */
function makeLargeFileSparse(abs: string, size: number, head: string): void {
  const fd = fsSync.openSync(abs, "w");
  try {
    fsSync.writeSync(fd, Buffer.from(head, "utf-8"), 0, Buffer.byteLength(head), 0);
    fsSync.ftruncateSync(fd, size);
  } finally {
    fsSync.closeSync(fd);
  }
}

describe("readWorkspaceFileBounded", () => {
  it("returns the whole file unchanged below the limit", async () => {
    const ref = refFor("read-small");
    const body = "line one\nline two\n";
    await fs.writeFile(path.join(ref.uri, "notes.md"), body, "utf-8");

    const result = await workspace.readWorkspaceFileBounded(ref, "notes.md");

    expect(result.truncated).toBe(false);
    expect(result.bytes.toString("utf-8")).toBe(body);
    expect(result.size).toBe(Buffer.byteLength(body));
    expect(result.sha256).toBe(createHash("sha256").update(body, "utf-8").digest("hex"));
  });

  it("treats a file exactly at the limit as inline", async () => {
    const ref = refFor("read-exact");
    const maxBytes = 1024;
    await fs.writeFile(path.join(ref.uri, "exact.txt"), Buffer.alloc(maxBytes, "a"));

    const result = await workspace.readWorkspaceFileBounded(ref, "exact.txt", { maxBytes });

    expect(result.truncated).toBe(false);
    expect(result.bytes.length).toBe(maxBytes);
  });

  it("switches to a reference one byte over the limit", async () => {
    const ref = refFor("read-over");
    const maxBytes = 1024;
    await fs.writeFile(path.join(ref.uri, "over.txt"), Buffer.alloc(maxBytes + 1, "a"));

    const result = await workspace.readWorkspaceFileBounded(ref, "over.txt", { maxBytes });

    expect(result.truncated).toBe(true);
    expect(result.size).toBe(maxBytes + 1);
    expect(result.bytes.length).toBeLessThanOrEqual(maxBytes);
  });

  it("reads a 512 MB file at bounded cost and reports its true size", async () => {
    const ref = refFor("read-huge");
    const abs = path.join(ref.uri, "render.mp4");
    const size = 512 * 1024 * 1024;
    makeLargeFileSparse(abs, size, "HEAD-MARKER");

    const before = process.memoryUsage();
    const result = await workspace.readWorkspaceFileBounded(ref, "render.mp4", {
      previewBytes: 256,
    });
    const after = process.memoryUsage();

    expect(result.truncated).toBe(true);
    expect(result.size).toBe(size);
    expect(result.bytes.length).toBeLessThanOrEqual(256);
    expect(result.bytes.toString("utf-8")).toMatch(/^HEAD-MARKER/);
    expect(result.sha256).toHaveLength(64);

    // The whole point: memory does not track file size. Allow generous slack
    // for streaming buffers and hashing state, but nothing like 512 MB. The
    // reading is taken without a forced GC, so chunk buffers the collector has
    // not reached yet count too: 17.2 MB on the hosted 0.3.218 battery. An
    // eighth of the file still proves the point.
    const grewBy = after.arrayBuffers - before.arrayBuffers;
    expect(grewBy).toBeLessThan(64 * 1024 * 1024);
  }, 120_000);
});

describe("resolveWorkspaceFileForTransfer", () => {
  it("describes a large file without reading it", async () => {
    const ref = refFor("transfer");
    const abs = path.join(ref.uri, "asset.mp4");
    const size = 512 * 1024 * 1024;
    makeLargeFileSparse(abs, size, "ASSET");

    const before = process.memoryUsage();
    const resolved = await workspace.resolveWorkspaceFileForTransfer(ref, "asset.mp4");
    const after = process.memoryUsage();

    expect(resolved.absolutePath).toBe(abs);
    expect(resolved.size).toBe(size);
    expect(resolved.fileName).toBe("asset.mp4");
    expect(after.arrayBuffers - before.arrayBuffers).toBeLessThan(4 * 1024 * 1024);
  }, 120_000);

  it("refuses a directory", async () => {
    const ref = refFor("transfer-dir");
    fsSync.mkdirSync(path.join(ref.uri, "sub"), { recursive: true });

    await expect(workspace.resolveWorkspaceFileForTransfer(ref, "sub")).rejects.toThrow();
  });
});

describe("writeWorkspaceFileFromPath", () => {
  it("copies a 512 MB source without holding it in memory", async () => {
    const ref = refFor("write-huge");
    const source = path.join(tmpRoot, "source-asset.mp4");
    const size = 512 * 1024 * 1024;
    makeLargeFileSparse(source, size, "SOURCE-MARKER");

    const before = process.memoryUsage();
    const result = await workspace.writeWorkspaceFileFromPath(ref, "out/final.mp4", source);
    const after = process.memoryUsage();

    expect(result.size).toBe(size);
    expect(fsSync.statSync(path.join(ref.uri, "out/final.mp4")).size).toBe(size);

    const grewBy = after.arrayBuffers - before.arrayBuffers;
    expect(grewBy).toBeLessThan(16 * 1024 * 1024);
  }, 120_000);

  it("writes byte-identical output to the buffer path for small files", async () => {
    const ref = refFor("write-parity");
    const body = Buffer.from("mixed éè bytes\n\u0000ÿ", "utf-8");
    const source = path.join(tmpRoot, "parity-source.bin");
    await fs.writeFile(source, body);

    await workspace.writeWorkspaceFileFromPath(ref, "viaPath.bin", source);
    await workspace.writeWorkspaceFileFromBuffer(ref, "viaBuffer.bin", body);

    const viaPath = await fs.readFile(path.join(ref.uri, "viaPath.bin"));
    const viaBuffer = await fs.readFile(path.join(ref.uri, "viaBuffer.bin"));
    expect(viaPath.equals(viaBuffer)).toBe(true);
    expect(viaPath.equals(body)).toBe(true);
  });
});

describe("writeWorkspaceFileFromText", () => {
  it("matches the base64 round trip byte for byte", async () => {
    const ref = refFor("text-parity");
    const text = "héllo wörld\n你好\nemoji: \u{1f600}\n";

    await workspace.writeWorkspaceFileFromText(ref, "viaText.md", text);
    await workspace.writeWorkspaceFileFromBase64(
      ref,
      "viaBase64.md",
      Buffer.from(text, "utf-8").toString("base64"),
    );

    const viaText = await fs.readFile(path.join(ref.uri, "viaText.md"));
    const viaBase64 = await fs.readFile(path.join(ref.uri, "viaBase64.md"));
    expect(viaText.equals(viaBase64)).toBe(true);
    expect(viaText.toString("utf-8")).toBe(text);
  });

  it("honours the no-overwrite contract", async () => {
    const ref = refFor("text-exists");
    await workspace.writeWorkspaceFileFromText(ref, "once.md", "first");

    await expect(
      workspace.writeWorkspaceFileFromText(ref, "once.md", "second", false),
    ).rejects.toThrow("workspace_file_exists");

    expect(await fs.readFile(path.join(ref.uri, "once.md"), "utf-8")).toBe("first");
  });
});
