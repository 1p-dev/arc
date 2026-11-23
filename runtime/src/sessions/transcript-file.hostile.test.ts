import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
import { openSessionManagerOffLoop } from "./session-manager-open.js";
import { appendTranscriptMessage } from "./transcript-append.js";
import {
  appendTranscriptSync,
  createTranscriptReadStream,
  openTranscript,
  openTranscriptSync,
  readTranscriptFile,
  readTranscriptFileSync,
  refuseTranscriptLink,
  writeTranscriptHeader,
  writeTranscriptHeaderSync,
} from "./transcript-file.js";
import { appendTranscriptEntryByTail } from "./transcript-tail-append.js";

// #169 (review of lane T's #167 work, 23 Nov 2026): each open of a transcript refuses a link in its place; the folders
// above are still followed, as linked state and sessions folders are a deliberate layout.

let root = "";
let sessions = "";
let config = "";
const CONFIG_TEXT = '{"gateway":{"port":18789}}\n';

const transcriptAt = (sessionId: string) => path.join(sessions, `${sessionId}.jsonl`);
const header = (sessionId: string) =>
  `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-11-23T00:00:00.000Z", cwd: "/" })}\n`;
const message = (text: string) => ({
  role: "user" as const,
  content: [{ type: "text" as const, text }],
  timestamp: 1_795_400_000_000,
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "transcript-file-hostile-")));
  sessions = path.join(root, "state", "agents", "ada", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  config = path.join(root, "state", "1p.json");
  fs.writeFileSync(config, CONFIG_TEXT);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const isLoop = (error: unknown) => (error as NodeJS.ErrnoException).code === "ELOOP";

describe.skipIf(process.platform === "win32")("a link in a transcript's place", () => {
  it("pointing at 1p.json: no append, header or read goes through it, and the config is untouched", async () => {
    const transcript = transcriptAt("s-config");
    fs.symlinkSync(config, transcript);

    expect(() => appendTranscriptSync(transcript, '{"type":"message"}\n')).toThrow(/ELOOP/u);
    expect(() => readTranscriptFileSync(transcript)).toThrow(/ELOOP/u);
    expect(() => openTranscriptSync(transcript)).toThrow(/ELOOP/u);
    expect(() => refuseTranscriptLink(transcript)).toThrow(/ELOOP/u);
    await expect(readTranscriptFile(transcript)).rejects.toSatisfy(isLoop);
    await expect(openTranscript(transcript)).rejects.toSatisfy(isLoop);
    await expect(writeTranscriptHeader(transcript, header("s-config"), { intoEmpty: true })).rejects.toBeTruthy();
    expect(() => writeTranscriptHeaderSync(transcript, header("s-config"))).toThrow(/ELOOP/u);
    expect(() => createTranscriptReadStream(transcript, { encoding: "utf-8" })).toThrow(/ELOOP/u);

    expect(fs.readFileSync(config, "utf-8")).toBe(CONFIG_TEXT);
    expect(fs.lstatSync(transcript).isSymbolicLink()).toBe(true);
  });

  it("pointing at another session's transcript: it is neither read as this chat nor written to", () => {
    const other = transcriptAt("s-other");
    fs.writeFileSync(other, `${header("s-other")}{"type":"message","id":"secret"}\n`);
    const before = fs.readFileSync(other, "utf-8");
    const transcript = transcriptAt("s-mine");
    fs.symlinkSync(other, transcript);

    expect(() => readTranscriptFileSync(transcript)).toThrow(/ELOOP/u);
    expect(() => readSessionMessages("s-mine", path.join(sessions, "sessions.json"))).toThrow(/ELOOP/u);
    expect(() => appendTranscriptSync(transcript, '{"type":"message"}\n')).toThrow(/ELOOP/u);
    expect(fs.readFileSync(other, "utf-8")).toBe(before);
  });

  it("dangling: nothing is made where it points", async () => {
    const transcript = transcriptAt("s-dangling");
    const nowhere = path.join(root, "state", "made-through-a-link.json");
    fs.symlinkSync(nowhere, transcript);

    expect(() => appendTranscriptSync(transcript, '{"type":"message"}\n')).toThrow(/ELOOP/u);
    expect(() => writeTranscriptHeaderSync(transcript, header("s-dangling"))).toThrow(/ELOOP/u);
    await expect(writeTranscriptHeader(transcript, header("s-dangling"), { intoEmpty: true })).rejects.toBeTruthy();
    expect(fs.existsSync(nowhere)).toBe(false);
  });

  it("refuses the tail append, which then hands the turn to pi's SessionManager, which refuses it too", async () => {
    const transcript = transcriptAt("s-turn");
    fs.symlinkSync(config, transcript);
    const reasons: string[] = [];

    expect(
      appendTranscriptEntryByTail({
        transcriptPath: transcript,
        message: message("hello"),
        onFallback: (reason) => reasons.push(reason),
      }),
    ).toBeNull();
    expect(reasons).toHaveLength(1);
    // Pi's SessionManager opens the path itself and would follow it: the guard in front of every open refuses.
    await expect(openSessionManagerOffLoop(transcript, "test")).rejects.toSatisfy(isLoop);
    expect(() => appendTranscriptMessage(transcript, message("hello"))).toThrow(/ELOOP/u);
    expect(fs.readFileSync(config, "utf-8")).toBe(CONFIG_TEXT);
  });
});

describe("a real transcript, and a linked folder above it", () => {
  it("is appended to, read and given its header as before", async () => {
    const transcript = transcriptAt("s-plain");
    writeTranscriptHeaderSync(transcript, header("s-plain"));
    appendTranscriptSync(transcript, '{"type":"message","id":"a"}\n');
    expect(readTranscriptFileSync(transcript)).toBe(`${header("s-plain")}{"type":"message","id":"a"}\n`);
    expect(await readTranscriptFile(transcript)).toContain('"id":"a"');
    expect(() => refuseTranscriptLink(transcript)).not.toThrow();
    expect(() => refuseTranscriptLink(transcriptAt("s-missing"))).not.toThrow();
    expect(() => openTranscriptSync(transcriptAt("s-missing"))).toThrow(/ENOENT/u);

    // An empty file takes the header; one with anything in it is left alone.
    const empty = transcriptAt("s-empty");
    fs.writeFileSync(empty, "");
    await writeTranscriptHeader(empty, header("s-empty"), { intoEmpty: true });
    expect(fs.readFileSync(empty, "utf-8")).toBe(header("s-empty"));
    await writeTranscriptHeader(empty, header("other"), { intoEmpty: true });
    expect(fs.readFileSync(empty, "utf-8")).toBe(header("s-empty"));
  });

  it.skipIf(process.platform === "win32")("works through a sessions folder that is itself a link", () => {
    const real = path.join(root, "elsewhere", "sessions");
    fs.mkdirSync(real, { recursive: true });
    const linkedFolder = path.join(root, "state", "agents", "bob", "sessions");
    fs.mkdirSync(path.dirname(linkedFolder), { recursive: true });
    fs.symlinkSync(real, linkedFolder);
    const transcript = path.join(linkedFolder, "s-linked-folder.jsonl");

    writeTranscriptHeaderSync(transcript, header("s-linked-folder"));
    appendTranscriptSync(transcript, '{"type":"message","id":"b"}\n');

    expect(readTranscriptFileSync(transcript)).toContain('"id":"b"');
    expect(fs.readFileSync(path.join(real, "s-linked-folder.jsonl"), "utf-8")).toContain('"id":"b"');
    expect(readSessionMessages("s-linked-folder", path.join(linkedFolder, "sessions.json"))).toBeInstanceOf(Array);
  });
});
