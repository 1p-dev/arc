import { createHash } from "node:crypto";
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
let source: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "share-outbox-"));
  root = path.join(base, "outbox");
  source = path.join(base, "agreement.md");
  fs.writeFileSync(source, "clause one\n");
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const TAG_A = "0123456789abcdef";
const TAG_B = "fedcba9876543210";

async function snapshot(tag: string) {
  const handle = await fsp.open(source, "r");
  try {
    return await snapshotForSend({ source: handle, sendTag: tag, root });
  } finally {
    await handle.close();
  }
}

describe("outbox", () => {
  it("a snapshot is written by staging and rename, private, and hashed as it is copied", async () => {
    const made = await snapshot(TAG_A);
    expect(made).toEqual({
      ok: true,
      sha256: createHash("sha256").update("clause one\n").digest("hex"),
      size: 11,
    });
    expect(fs.readFileSync(path.join(root, TAG_A, "snapshot"), "utf8")).toBe("clause one\n");
    expect(fs.readdirSync(path.join(root, ".staging"))).toEqual([]);
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
  });

  it("a snapshot is never rewritten: a second snapshot of one send is refused", async () => {
    await snapshot(TAG_A);
    fs.writeFileSync(source, "edited later\n");
    expect(await snapshot(TAG_A)).toEqual({ ok: false, reason: "exists" });
    expect(fs.readFileSync(path.join(root, TAG_A, "snapshot"), "utf8")).toBe("clause one\n");
  });

  it("one snapshot serves every reader of its send, and a later edit of the copy does not reach it", async () => {
    await snapshot(TAG_A);
    fs.writeFileSync(source, "edited later\n");
    const first = await readOutboxSnapshot(TAG_A, 1024, { root });
    const second = await readOutboxSnapshot(TAG_A, 1024, { root });
    expect(first?.toString()).toBe("clause one\n");
    expect(second?.toString()).toBe("clause one\n");
  });

  it("it goes on release and not before", async () => {
    await snapshot(TAG_A);
    await snapshot(TAG_B);
    await releaseOutboxSnapshot(TAG_A, { root });
    expect(await openOutboxSnapshot(TAG_A, { root })).toBeNull();
    const kept = await openOutboxSnapshot(TAG_B, { root });
    expect(kept?.size).toBe(11);
    await kept?.handle.close();
  });

  it("a restart removes a snapshot no active set names", async () => {
    await snapshot(TAG_A);
    await snapshot(TAG_B);
    const swept = await sweepOutbox(new Set([TAG_B]), { root });
    expect(swept.removed).toBe(1);
    expect(fs.existsSync(path.join(root, TAG_A))).toBe(false);
    expect(fs.existsSync(path.join(root, TAG_B, "snapshot"))).toBe(true);
  });

  it("a staging file still being written survives a sweep and a stale one does not", async () => {
    await snapshot(TAG_A);
    const fresh = path.join(root, ".staging", "fresh");
    const stale = path.join(root, ".staging", "stale");
    fs.writeFileSync(fresh, "x");
    fs.writeFileSync(stale, "x");
    const hourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, hourAgo, hourAgo);
    await sweepOutbox(new Set([TAG_A]), { root });
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });
});
