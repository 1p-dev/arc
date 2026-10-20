/**
 * The git index sits in an agent-writable work tree and is parsed on the
 * gateway's event loop, so its read is bounded (security review,
 * 2026-10-20): a size cap on the file, a cap on each name, a check of the
 * facts' deadline as it goes, and a refusal of an index that claims more than
 * it holds. Each bound answers "unknown" instead of reading on.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_GIT_INDEX_BYTES, parseGitIndex, readGitWorkTree } from "./git-index.js";

const HASH_BYTES = 20;

function header(version: number, count: number): Buffer {
  const buffer = Buffer.alloc(12);
  buffer.write("DIRC", 0, "latin1");
  buffer.writeUInt32BE(version, 4);
  buffer.writeUInt32BE(count, 8);
  return buffer;
}

/** One version 4 entry: stat fields and hash zeroed, a size, then the name's strip count and suffix. */
function entryV4(suffix: string, strip = 0, size = 1): Buffer {
  const fixed = Buffer.alloc(40 + HASH_BYTES + 2);
  fixed.writeUInt32BE(0o100644, 24);
  fixed.writeUInt32BE(size, 36);
  fixed.writeUInt16BE(Math.min(suffix.length, 0xfff), 40 + HASH_BYTES);
  return Buffer.concat([fixed, Buffer.from([strip]), Buffer.from(suffix, "utf8"), Buffer.from([0])]);
}

function indexV4(entries: Buffer[]): Buffer {
  return Buffer.concat([header(4, entries.length), ...entries, Buffer.alloc(HASH_BYTES)]);
}

describe("reading a git index without letting it hold the gateway", () => {
  it("reads a well-formed version 4 index", async () => {
    const parsed = await parseGitIndex(indexV4([entryV4("a/one.txt"), entryV4("two.txt", 9)]), "a", HASH_BYTES);

    expect(parsed).toEqual({ ok: true, entries: new Map([["a/one.txt", { size: 1, mtimeSeconds: 0 }]]) });
  });

  it("stops at once when names keep growing past the name cap", async () => {
    // Each entry keeps the whole previous name and adds 64 bytes: unbounded,
    // twenty thousand of them would copy gigabytes of text.
    const entries = Array.from({ length: 20_000 }, () => entryV4("x".repeat(64)));
    const started = Date.now();

    const parsed = await parseGitIndex(indexV4(entries), "", HASH_BYTES);

    expect(parsed).toEqual({ ok: false, reason: "a name in the index is too long" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("refuses an index that claims more entries than it can hold", async () => {
    expect(await parseGitIndex(Buffer.concat([header(2, 0xffffffff), Buffer.alloc(64)]), "", HASH_BYTES)).toEqual({
      ok: false,
      reason: "the index file is shorter than the entries it claims",
    });
  });

  it("refuses a name that strips more than the previous name had", async () => {
    expect(await parseGitIndex(indexV4([entryV4("a"), entryV4("b", 9)]), "", HASH_BYTES)).toEqual({
      ok: false,
      reason: "the index file is damaged",
    });
  });

  it("stops, unknown, once the facts' deadline has passed", async () => {
    const deadline = new AbortController();
    deadline.abort();

    const parsed = await parseGitIndex(indexV4([entryV4("one.txt")]), "", HASH_BYTES, deadline.signal);

    expect(parsed).toEqual({ ok: false, reason: "the index took too long to read" });
  });

  describe.skipIf(process.platform === "win32")("on disk", () => {
    let root: string;

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-git-index-"));
      await fs.mkdir(path.join(root, ".git"));
      await fs.mkdir(path.join(root, "build"));
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it("does not read an index file larger than the cap", async () => {
      // Sparse: the size is there, the disk is not used.
      const handle = await fs.open(path.join(root, ".git", "index"), "w");
      await handle.truncate(MAX_GIT_INDEX_BYTES + 1);
      await handle.close();

      expect(await readGitWorkTree(path.join(root, "build"))).toEqual({
        ok: false,
        root,
        reason: "the index is too large to read here",
      });
    });

    it("reads no index that is not a regular file", async () => {
      await fs.mkdir(path.join(root, ".git", "index"));

      expect(await readGitWorkTree(path.join(root, "build"))).toMatchObject({ ok: false });
    });
  });
});
