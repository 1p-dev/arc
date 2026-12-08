import * as fs from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTranscriptHeadLinesOffLoop, readTranscriptLinesOffLoop } from "./transcript-line-stream.js";

/**
 * The shared primitive under `sessions/session-manager-open.ts` and
 * `agents/session-file-repair.ts`. Both used to read a whole transcript in one
 * synchronous act; both now take it a chunk at a time from here, so the
 * properties that make the two readings identical to the ones they replaced are
 * pinned once, in the place they are implemented.
 */
describe("readTranscriptLinesOffLoop", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "line-stream-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(name: string, body: string | Buffer): string {
    const file = path.join(root, name);
    fs.writeFileSync(file, body);
    return file;
  }

  async function linesOf(file: string): Promise<string[]> {
    const lines: string[] = [];
    await readTranscriptLinesOffLoop(file, (line) => lines.push(line));
    return lines;
  }

  it("yields the lines a split on the newline would, without the empty tail", async () => {
    const file = write("plain.jsonl", 'a\n\nb\n"c"\n');
    expect(await linesOf(file)).toEqual(["a", "", "b", '"c"']);
  });

  it("yields a last line that has no newline after it", async () => {
    // A transcript being written when the reader arrives ends mid-line, and pi's
    // own loader parses that tail rather than dropping it.
    const file = write("partial.jsonl", "a\nb");
    expect(await linesOf(file)).toEqual(["a", "b"]);
  });

  it("carries the decoder across a chunk boundary", async () => {
    // The chunk is 64 KB, so a multi-byte character has to be placed astride the
    // boundary deliberately. Decoding each chunk on its own splits the character
    // into two replacement characters and the line stops being the line -- the
    // one thing a fixture of pure ASCII can never catch.
    const chunk = 64 * 1024;
    const emoji = Buffer.from("😀", "utf8"); // four bytes
    const head = Buffer.alloc(chunk - 2, 0x61); // 'a'
    const body = Buffer.concat([head, emoji, Buffer.from("\n", "utf8")]);
    const file = write("boundary.jsonl", body);

    const lines = await linesOf(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith("😀")).toBe(true);
    expect(lines[0]).toBe(body.subarray(0, body.length - 1).toString("utf8"));
  });

  it("reads in <= 64 KB chunks so decoded strings stay out of V8 Large Object Space", async () => {
    const file = write("chunks.jsonl", `${"a".repeat(200 * 1024)}\n`);
    const readLengths: number[] = [];
    const realOpen = fsPromises.open.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(file)) {
        return handle;
      }
      const realRead = handle.read.bind(handle) as (
        buf: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => Promise<{ bytesRead: number }>;
      handle.read = (async (buf: Buffer, offset: number, length: number, position: number | null) => {
        readLengths.push(length);
        return await realRead(buf, offset, length, position);
      }) as typeof handle.read;
      return handle;
    }) as typeof fsPromises.open);
    try {
      const lines = await linesOf(file);
      expect(lines).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    expect(readLengths.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...readLengths)).toBeLessThanOrEqual(64 * 1024);
  });

  it("reports a file that changed under the read", async () => {
    const file = write("moving.jsonl", `${"x".repeat(4 * 1024 * 1024)}\n`);
    let appended = false;
    const scan = await readTranscriptLinesOffLoop(file, () => {
      if (!appended) {
        appended = true;
        fs.appendFileSync(file, "later\n");
      }
    });
    expect(scan.changedUnderRead).toBe(true);
  });

  it("reports a file that did not change under the read", async () => {
    const file = write("still.jsonl", "a\nb\n");
    const scan = await readTranscriptLinesOffLoop(file, () => {});
    expect(scan.changedUnderRead).toBe(false);
    expect(scan.sizeBytes).toBe(4);
  });

  it("propagates the fs error for a file that is not there", async () => {
    await expect(readTranscriptLinesOffLoop(path.join(root, "absent.jsonl"), () => {})).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

/**
 * The bounded half, added for the server-side auto-titler. Its whole reason to
 * exist is that its cost does not grow with the transcript, so the properties
 * pinned here are the limits and the promise that a caller parsing JSONL never
 * receives half a record.
 */
describe("readTranscriptHeadLinesOffLoop", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "head-stream-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(name: string, body: string | Buffer): string {
    const file = path.join(root, name);
    fs.writeFileSync(file, body);
    return file;
  }

  it("reads a short file whole and says so", async () => {
    const file = write("short.jsonl", "a\nb\nc\n");
    const lines: string[] = [];
    const scan = await readTranscriptHeadLinesOffLoop(file, { maxLines: 100, maxBytes: 1024 }, (l) => lines.push(l));
    expect(lines).toEqual(["a", "b", "c"]);
    expect(scan.truncated).toBe(false);
    expect(scan.lines).toBe(3);
  });

  it("keeps a final line that has no newline after it", async () => {
    const file = write("tail.jsonl", "a\nb");
    const lines: string[] = [];
    const scan = await readTranscriptHeadLinesOffLoop(file, { maxLines: 100, maxBytes: 1024 }, (l) => lines.push(l));
    expect(lines).toEqual(["a", "b"]);
    expect(scan.truncated).toBe(false);
  });

  it("stops at the line limit and reports the read as truncated", async () => {
    const file = write("many.jsonl", Array.from({ length: 500 }, (_, i) => `line${i}`).join("\n") + "\n");
    const lines: string[] = [];
    const scan = await readTranscriptHeadLinesOffLoop(file, { maxLines: 5, maxBytes: 1 << 20 }, (l) => lines.push(l));
    expect(lines).toEqual(["line0", "line1", "line2", "line3", "line4"]);
    expect(scan.truncated).toBe(true);
  });

  /**
   * The point of the whole function: a ninety-megabyte transcript must cost the
   * same as a small one. Bytes read, not lines delivered, is the measure.
   */
  it("stops at the byte limit without reading the rest of the file", async () => {
    const big = Buffer.from(`${"x".repeat(200_000)}\n${"y".repeat(200_000)}\n`);
    const file = write("big.jsonl", big);
    const lines: string[] = [];
    const scan = await readTranscriptHeadLinesOffLoop(file, { maxLines: 100, maxBytes: 4096 }, (l) => lines.push(l));
    expect(scan.bytesRead).toBeLessThanOrEqual(4096);
    expect(scan.truncated).toBe(true);
    // The budget fell inside the first line, so no whole line came out of it.
    expect(lines).toEqual([]);
  });

  it("never hands out a record cut in half by a limit", async () => {
    const file = write("cut.jsonl", '{"a":1}\n{"b":2}\n{"c":3}\n');
    const lines: string[] = [];
    await readTranscriptHeadLinesOffLoop(file, { maxLines: 100, maxBytes: 12 }, (l) => lines.push(l));
    expect(lines).toEqual(['{"a":1}']);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  /**
   * A read boundary landing INSIDE a two-byte character must not produce two
   * replacement characters, which is what a naive `toString()` per chunk gives
   * and what a fixture of pure ASCII never catches. The boundary is the 64 KB
   * chunk, so the fixture has to be that big to reach it.
   */
  it("carries the decoder across a chunk boundary inside a character", async () => {
    const chunkBytes = 64 * 1024;
    const head = "a".repeat(chunkBytes - 1);
    const file = write("utf8.jsonl", `${head}\u00e9\nsecond\n`);
    const lines: string[] = [];
    await readTranscriptHeadLinesOffLoop(file, { maxLines: 10, maxBytes: 4 * chunkBytes }, (l) => lines.push(l));
    expect(lines).toEqual([`${head}\u00e9`, "second"]);
    expect(lines[0]).not.toContain("\ufffd");
  });

  it("refuses to read anything for a zero limit", async () => {
    const file = write("zero.jsonl", "a\nb\n");
    const lines: string[] = [];
    const scan = await readTranscriptHeadLinesOffLoop(file, { maxLines: 0, maxBytes: 1024 }, (l) => lines.push(l));
    expect(lines).toEqual([]);
    expect(scan.truncated).toBe(true);
  });

  it("propagates the fs error for a file that is not there", async () => {
    await expect(
      readTranscriptHeadLinesOffLoop(path.join(root, "absent.jsonl"), { maxLines: 10, maxBytes: 10 }, () => {}),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
