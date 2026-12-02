import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTranscriptTailBranch } from "./transcript-tail-branch.js";

/**
 * The bounded leaf walk, against the one thing that would make it dangerous:
 * answering from a chain it could not see the whole of.
 *
 * `scanTurnTail` reads `getEntry(parentId) === undefined` as "the chain ends
 * here", which is indistinguishable from "that ancestor is outside the window".
 * A short answer under-reports the turn floor and, worse, misses an idempotency
 * key that really is in range, which turns a retried send into a second turn.
 * So most of what is asserted here is the REFUSAL: the cases where this reader
 * must hand the caller back to `SessionManager` rather than answer.
 */

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tail-branch-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function header(): string {
  return `${JSON.stringify({
    type: "session",
    id: randomUUID(),
    version: CURRENT_SESSION_VERSION,
    cwd: dir,
    timestamp: new Date().toISOString(),
  })}\n`;
}

function messageEntry(params: { id: string; parentId: string | null; text: string; extra?: object }): string {
  return `${JSON.stringify({
    type: "message",
    id: params.id,
    parentId: params.parentId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: params.text, ...params.extra },
  })}\n`;
}

/** A chained transcript of `count` entries, each padded to `padBytes`. */
function writeChain(params: { count: number; padBytes?: number; name?: string }): {
  file: string;
  ids: string[];
} {
  const file = path.join(dir, `${params.name ?? "session"}.jsonl`);
  const ids: string[] = [];
  let out = header();
  let parentId: string | null = null;
  for (let index = 0; index < params.count; index += 1) {
    const id = `e${index}`;
    ids.push(id);
    out += messageEntry({
      id,
      parentId,
      text: `m${index}`.padEnd(params.padBytes ?? 8, "x"),
    });
    parentId = id;
  }
  fs.writeFileSync(file, out);
  return { file, ids };
}

/** Follow the reader's chain from the leaf, as `scanTurnTail` does. */
function walk(reader: { getLeafEntry: () => unknown; getEntry: (id: string) => unknown }, limit: number): string[] {
  const seen: string[] = [];
  let entry = reader.getLeafEntry() as { id?: string; parentId?: unknown } | undefined;
  for (let hops = 0; entry && hops < limit; hops += 1) {
    seen.push(String(entry.id));
    entry = typeof entry.parentId === "string" ? (reader.getEntry(entry.parentId) as typeof entry) : undefined;
  }
  return seen;
}

describe("readTranscriptTailBranch", () => {
  it("reads the leaf and the whole chain of a short transcript", () => {
    const { file, ids } = writeChain({ count: 10 });
    const result = readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
    expect("reader" in result).toBe(true);
    if (!("reader" in result)) {
      return;
    }
    expect((result.reader.getLeafEntry() as { id: string }).id).toBe(ids[ids.length - 1]);
    expect(walk(result.reader, 256)).toEqual(ids.toReversed());
  });

  it("covers the caller's full walk on a transcript far longer than one window", () => {
    // 4000 entries of 3 KB is about 12 MB, so 256 hops is roughly 800 KB: past
    // the first window and past the second, which is the growth this exists for.
    const { file, ids } = writeChain({ count: 4000, padBytes: 3000 });
    expect(fs.statSync(file).size).toBeGreaterThan(10 * 1024 * 1024);

    const result = readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
    expect("reader" in result).toBe(true);
    if (!("reader" in result)) {
      return;
    }
    // Exactly the 256 most recent, newest first -- the same entries a whole-file
    // SessionManager would have handed the same walk.
    expect(walk(result.reader, 256)).toEqual(ids.slice(-256).toReversed());
  });

  it("follows the live branch across a fork, where file order and branch order differ", () => {
    // A rewrite forks the chain and re-appends the suffix, so the abandoned
    // entries sit in the file between the live ones. File order is not branch
    // order, and a reader that assumed it was would return the wrong ancestors.
    const file = path.join(dir, "forked.jsonl");
    let out = header();
    out += messageEntry({ id: "root", parentId: null, text: "root" });
    for (let index = 0; index < 50; index += 1) {
      out += messageEntry({ id: `dead${index}`, parentId: index === 0 ? "root" : `dead${index - 1}`, text: "dead" });
    }
    for (let index = 0; index < 50; index += 1) {
      out += messageEntry({ id: `live${index}`, parentId: index === 0 ? "root" : `live${index - 1}`, text: "live" });
    }
    fs.writeFileSync(file, out);

    const result = readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
    expect("reader" in result).toBe(true);
    if (!("reader" in result)) {
      return;
    }
    const chain = walk(result.reader, 256);
    expect(chain[0]).toBe("live49");
    expect(chain[chain.length - 1]).toBe("root");
    expect(chain).not.toContain("dead49");
  });

  it("refuses rather than answering from a chain it could not see the whole of", () => {
    // One entry of 5 MB puts the 2-hop ancestor past the 4 MB ceiling. The
    // honest answer is a refusal; a short chain would silently lose a turn
    // stamp and an idempotency key.
    const file = path.join(dir, "huge-entries.jsonl");
    let out = header();
    out += messageEntry({ id: "a", parentId: null, text: "a".repeat(5 * 1024 * 1024) });
    out += messageEntry({ id: "b", parentId: "a", text: "b" });
    fs.writeFileSync(file, out);

    const result = readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
    expect(result).toEqual({ refused: "tail_scan_window_exhausted" });
  });

  it("answers a short chain when the whole file is in the window", () => {
    // The mirror of the case above: the walk also ends early here, but the
    // window covered byte 0, so "no more ancestors" is a fact and not a gap.
    const { file } = writeChain({ count: 3 });
    const result = readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
    expect("reader" in result).toBe(true);
  });

  it("refuses a header-only transcript's siblings, and serves the header-only case itself", () => {
    const file = path.join(dir, "empty.jsonl");
    fs.writeFileSync(file, header());
    const result = readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
    expect("reader" in result).toBe(true);
    if (!("reader" in result)) {
      return;
    }
    expect(result.reader.getLeafEntry()).toBeUndefined();
  });

  it("refuses an empty file, a missing file, and a file mid-write", () => {
    const empty = path.join(dir, "zero.jsonl");
    fs.writeFileSync(empty, "");
    expect(readTranscriptTailBranch({ transcriptPath: empty, maxEntries: 256 })).toEqual({
      refused: "empty_transcript_file",
    });

    expect(readTranscriptTailBranch({ transcriptPath: path.join(dir, "nope.jsonl"), maxEntries: 256 })).toEqual({
      refused: "transcript_unreadable",
    });

    const partial = path.join(dir, "partial.jsonl");
    fs.writeFileSync(partial, `${header()}{"type":"message","id":"a","parentId":null`);
    expect(readTranscriptTailBranch({ transcriptPath: partial, maxEntries: 256 })).toEqual({
      refused: "partial_last_line",
    });
  });

  it("refuses a session version pi would migrate and rewrite", () => {
    const file = path.join(dir, "old.jsonl");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "session", id: randomUUID(), version: 1, cwd: dir })}\n` +
        messageEntry({ id: "a", parentId: null, text: "a" }),
    );
    expect(readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 })).toEqual({
      refused: "header_not_current",
    });
  });

  it("reads only the end of the file, and reads no more of a bigger one", () => {
    // The property the whole change is for: bounded by a constant, not by the
    // chat. Measured from the kernel's own counter so it sees every read this
    // makes, wrapper or not.
    const rchar = (): number | undefined => {
      try {
        const match = /^rchar:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
        return match ? Number(match[1]) : undefined;
      } catch {
        return undefined;
      }
    };
    if (rchar() === undefined) {
      return; // Linux only, as system-entry-append-block.test.ts also skips.
    }

    const small = writeChain({ count: 600, padBytes: 2000, name: "small" }); // ~1.2 MB
    const large = writeChain({ count: 6000, padBytes: 2000, name: "large" }); // ~12 MB
    expect(fs.statSync(large.file).size).toBeGreaterThan(8 * fs.statSync(small.file).size);

    const measure = (file: string): number => {
      readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 }); // warm the page cache
      const before = rchar() ?? 0;
      readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 });
      return (rchar() ?? 0) - before;
    };

    const smallBytes = measure(small.file);
    const largeBytes = measure(large.file);
    // Ten times the file, and the same read: the cost is the 256-hop window,
    // which is what the caller asked for, and nothing else.
    expect(largeBytes).toBeLessThan(smallBytes * 1.5);
    expect(largeBytes).toBeLessThan(2 * 1024 * 1024);
  });

  it("stops early when stopWhen matches the leaf on a 7.3 MB tail instead of exhausting the 4 MiB window", () => {
    const file = path.join(dir, "huge-tail-stop-early.jsonl");
    let out = header();
    let parentId: string | null = null;
    for (let index = 0; index < 260; index += 1) {
      const id = `big${index}`;
      out += messageEntry({ id, parentId, text: "x".repeat(30 * 1024) });
      parentId = id;
    }
    out += messageEntry({ id: "leaf-reply", parentId, text: "short leaf reply" });
    fs.writeFileSync(file, out);
    expect(fs.statSync(file).size).toBeGreaterThan(7.3 * 1024 * 1024);

    // Without stopWhen, a 256-hop walk refuses at the 4 MiB ceiling.
    expect(readTranscriptTailBranch({ transcriptPath: file, maxEntries: 256 })).toEqual({
      refused: "tail_scan_window_exhausted",
    });

    // With stopWhen matching the leaf, the very first 64 KiB window answers immediately.
    const result = readTranscriptTailBranch({
      transcriptPath: file,
      maxEntries: Number.POSITIVE_INFINITY,
      stopWhen: (entry) => entry.id === "leaf-reply",
    });
    expect("reader" in result).toBe(true);
    if (!("reader" in result)) {
      return;
    }
    expect((result.reader.getLeafEntry() as { id: string }).id).toBe("leaf-reply");
  });
});
