import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as transcriptFile from "../sessions/transcript-file.js";
import * as lineStream from "../sessions/transcript-line-stream.js";
import { invalidateSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import {
  readCurrentTranscriptEntries,
  readTranscriptEntries,
  readTranscriptEntriesSync,
} from "./transcript-entries.js";

const line = (id: string) => `${JSON.stringify({ type: "message", id, parentId: null })}\n`;

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-transcript-entries-"));
  file = path.join(dir, "chat.jsonl");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("readTranscriptEntries", () => {
  it("gives the entries the one-go read gives, without reading the file in one go", async () => {
    fs.writeFileSync(file, `${line("a")}\r\n\n{"no":"id"}\n${line("b")}{"type":"message","id":"half`);
    const whole = readTranscriptEntriesSync(file);
    expect(whole?.map((entry) => entry.id)).toEqual(["a", "b"]);

    const oneGo = vi.spyOn(transcriptFile, "readTranscriptFileSync");
    expect(await readTranscriptEntries(file)).toEqual(whole);
    expect(oneGo).not.toHaveBeenCalled();
  });

  it("lets other work run while it reads a long transcript", async () => {
    fs.writeFileSync(file, Array.from({ length: 60_000 }, (_, index) => line(`entry-${index}`)).join(""));
    let turns = 0;
    let reading = true;
    const tick = () => {
      turns += 1;
      if (reading) {
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    const entries = await readTranscriptEntries(file);
    reading = false;
    expect(entries).toHaveLength(60_000);
    expect(turns).toBeGreaterThan(1);
  });

  it("includes an entry written while it was reading", async () => {
    fs.writeFileSync(file, line("a"));
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce(async (...args) => {
      const scan = await read(...args);
      fs.appendFileSync(file, line("b"));
      return scan;
    });
    expect((await readTranscriptEntries(file))?.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("reads only the new lines of a chat that is written during every read, and never the file in one go", async () => {
    fs.writeFileSync(file, line("a"));
    const oneGo = vi.spyOn(transcriptFile, "readTranscriptFileSync");
    const read = lineStream.readTranscriptLinesOffLoop;
    const offsets: Array<number | undefined> = [];
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementation(async (...args) => {
      offsets.push(args[2]?.startOffset);
      const scan = await read(...args);
      if (offsets.length <= 5) {
        fs.appendFileSync(file, line(`w${offsets.length}`));
        invalidateSessionTranscriptMutation({ path: file, reason: "unseeded_append" });
      }
      return scan;
    });

    const entries = await readTranscriptEntries(file);

    expect(entries?.map((entry) => entry.id)).toEqual(["a", "w1", "w2", "w3", "w4", "w5"]);
    expect(offsets).toHaveLength(6);
    expect(offsets.filter((offset) => offset === 0)).toHaveLength(1);
    expect(oneGo).not.toHaveBeenCalled();
  });

  it("starts again when the transcript is rewritten in place during the read, though it ends longer", async () => {
    fs.writeFileSync(file, line("old"));
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce(async (...args) => {
      const scan = await read(...args);
      fs.writeFileSync(file, `${line("new")}${line("next")}`);
      invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
      return scan;
    });
    expect((await readTranscriptEntries(file))?.map((entry) => entry.id)).toEqual(["new", "next"]);
  });

  it("answers null for a transcript that is not there", async () => {
    expect(await readTranscriptEntries(path.join(dir, "gone.jsonl"))).toBeNull();
    expect(readTranscriptEntriesSync(path.join(dir, "gone.jsonl"))).toBeNull();
  });
});

describe("readCurrentTranscriptEntries", () => {
  it("reads the new transcript when the chat moves to one during the read", async () => {
    const next = path.join(dir, "next.jsonl");
    fs.writeFileSync(file, line("old"));
    fs.writeFileSync(next, line("new"));
    const locate = vi.fn<() => string | null>().mockReturnValue(next).mockReturnValueOnce(file);
    expect((await readCurrentTranscriptEntries(locate))?.map((entry) => entry.id)).toEqual(["new"]);
  });

  it("answers null when the chat has no transcript, or loses it during the read", async () => {
    fs.writeFileSync(file, line("old"));
    expect(await readCurrentTranscriptEntries(() => null)).toBeNull();
    const locate = vi.fn<() => string | null>().mockReturnValue(null).mockReturnValueOnce(file);
    expect(await readCurrentTranscriptEntries(locate)).toBeNull();
  });
});
