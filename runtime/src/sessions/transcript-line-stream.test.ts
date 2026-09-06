import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTranscriptLinesOffLoop } from "./transcript-line-stream.js";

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
    // The chunk is 1 MB, so a multi-byte character has to be placed astride the
    // boundary deliberately. Decoding each chunk on its own splits the character
    // into two replacement characters and the line stops being the line -- the
    // one thing a fixture of pure ASCII can never catch.
    const chunk = 1024 * 1024;
    const emoji = Buffer.from("😀", "utf8"); // four bytes
    const head = Buffer.alloc(chunk - 2, 0x61); // 'a'
    const body = Buffer.concat([head, emoji, Buffer.from("\n", "utf8")]);
    const file = write("boundary.jsonl", body);

    const lines = await linesOf(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith("😀")).toBe(true);
    expect(lines[0]).toBe(body.subarray(0, body.length - 1).toString("utf8"));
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
