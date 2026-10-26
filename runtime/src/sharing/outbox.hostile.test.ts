import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openOutboxSnapshot,
  readOutboxSnapshot,
  releaseOutboxSnapshot,
  snapshotForSend,
  sweepOutbox,
} from "./outbox.js";

let base: string;
let root: string;
let outside: string;
let source: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "share-outbox-hostile-"));
  root = path.join(base, "outbox");
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "share-outbox-outside-"));
  source = path.join(base, "doc.md");
  fs.writeFileSync(source, "bytes\n");
  fs.writeFileSync(path.join(outside, "snapshot"), "planted\n");
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

async function snapshotWith(tag: string, maxBytes?: number) {
  const handle = await fsp.open(source, "r");
  try {
    return await snapshotForSend({ source: handle, sendTag: tag, root, ...(maxBytes ? { maxBytes } : {}) });
  } finally {
    await handle.close();
  }
}

describe("outbox, hostile", () => {
  it.each([
    "../escape0000000",
    "0123456789ABCDEF",
    "0123456789abcde",
    "0123456789abcdef0",
    "",
    "..",
    "abc/def012345678",
  ])("a tag that is not 16 hex (%j) is refused before a path is built", async (tag) => {
    expect(await snapshotWith(tag)).toEqual({ ok: false, reason: "unsafe_tag" });
    expect(await openOutboxSnapshot(tag, { root })).toBeNull();
    await releaseOutboxSnapshot(tag, { root });
    expect(fs.existsSync(path.join(outside, "snapshot"))).toBe(true);
  });

  it("a send folder replaced by a symlink out of the root is never opened, and its release removes only the link", async () => {
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(outside, path.join(root, "0123456789abcdef"));
    expect(await openOutboxSnapshot("0123456789abcdef", { root })).toBeNull();
    expect(await readOutboxSnapshot("0123456789abcdef", 1024, { root })).toBeNull();
    await releaseOutboxSnapshot("0123456789abcdef", { root });
    expect(fs.readFileSync(path.join(outside, "snapshot"), "utf8")).toBe("planted\n");
  });

  it("an outbox root that is a symlink is refused for writing and reading, and its target is untouched", async () => {
    fs.symlinkSync(outside, root);
    expect(await snapshotWith("0123456789abcdef")).toEqual({ ok: false, reason: "unavailable" });
    expect(await openOutboxSnapshot("0123456789abcdef", { root })).toBeNull();
    await sweepOutbox(new Set(), { root });
    expect(fs.readFileSync(path.join(outside, "snapshot"), "utf8")).toBe("planted\n");
  });

  it("a snapshot file replaced by a symlink is never followed", async () => {
    expect((await snapshotWith("0123456789abcdef")).ok).toBe(true);
    const snapshot = path.join(root, "0123456789abcdef", "snapshot");
    fs.rmSync(snapshot);
    fs.symlinkSync(path.join(outside, "snapshot"), snapshot);
    expect(await readOutboxSnapshot("0123456789abcdef", 1024, { root })).toBeNull();
  });

  it("bytes over the cap are refused and leave no staging file and no snapshot", async () => {
    fs.writeFileSync(source, "x".repeat(64));
    expect(await snapshotWith("0123456789abcdef", 32)).toEqual({ ok: false, reason: "too_large" });
    expect(fs.readdirSync(path.join(root, ".staging"))).toEqual([]);
    expect(fs.existsSync(path.join(root, "0123456789abcdef"))).toBe(false);
  });

  it("a file that grows past the cap while it is read is refused on what was read", async () => {
    fs.writeFileSync(source, "x".repeat(16));
    const handle = await fsp.open(source, "r+");
    try {
      const statBefore = handle.stat.bind(handle);
      // The size is read first; the file then grows before the copy reads it.
      (handle as unknown as { stat: () => Promise<fs.Stats> }).stat = async () => {
        const stat = await statBefore();
        await handle.write("y".repeat(64), 16);
        return stat;
      };
      expect(await snapshotForSend({ source: handle, sendTag: "0123456789abcdef", root, maxBytes: 32 })).toEqual({
        ok: false,
        reason: "too_large",
      });
    } finally {
      await handle.close();
    }
    expect(fs.readdirSync(path.join(root, ".staging"))).toEqual([]);
  });
});
