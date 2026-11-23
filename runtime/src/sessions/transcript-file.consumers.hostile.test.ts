import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSessionHeader } from "../agents/pi-embedded-helpers/bootstrap.js";
import { __testing as indexRepair } from "../agents/tools/sessions/session-index-repair.js";
import { captureChatTrashProof } from "../gateway/chat-trash-proof.js";
import { ensureSessionTranscriptIdentityFile } from "../gateway/session-generation-identity.js";
import { readJsonlRecords } from "../infra/session-cost-usage.js";
import { copyTranscriptWithHeader } from "./session-restore.js";
import { cutTranscriptBackTo, writeTranscriptHeader, writeTranscriptHeaderSync } from "./transcript-file.js";
import { readSystemPrompt, readTranscript } from "./transcript-read.js";
import { planTailTranscriptAppend, seedSessionTranscriptSeqAsync } from "./transcript-seq.js";
import { writeRangesFromSource } from "./transcript-tree.js";

// #169, the review of its first pass (23 Nov 2026). Two parts:
// - the regression: with the header made by O_CREAT|O_EXCL, a second writer racing to make the same new transcript
//   got EEXIST and failed, where before it wrote over the first. It now carries on, and the file has one header.
// - the paths the first pass missed: the sentry run's truncate, the identity header, the debug and cost readers, the
//   Trash proof's header read, and the new files a restore and a fork write. A link in a transcript's place is
//   refused at each; nothing is read, cut or written through it.

let root = "";
let sessions = "";
let config = "";
const CONFIG_TEXT = '{"gateway":{"port":18789}}\n';

const transcriptAt = (sessionId: string) => path.join(sessions, `${sessionId}.jsonl`);
const headerOf = (sessionId: string, cwd = "/") =>
  `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-11-23T00:00:00.000Z", cwd })}\n`;
const lines = (file: string) => fs.readFileSync(file, "utf-8").split("\n").filter(Boolean);

/** The identity `ensureSessionTranscriptIdentityFile` takes for a chat of agent ada. */
const identity = (sessionId: string) => ({
  sessionKey: `agent:ada:dashboard:${sessionId}`,
  sessionId,
  agentId: "ada",
  storePath: path.join(sessions, "sessions.json"),
  transcriptPath: transcriptAt(sessionId),
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "transcript-consumers-hostile-")));
  sessions = path.join(root, "state", "agents", "ada", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  config = path.join(root, "state", "1p.json");
  fs.writeFileSync(config, CONFIG_TEXT);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("two writers making the same new transcript", () => {
  it("both succeed and the file has one header, whichever was first", async () => {
    const file = transcriptAt("s-race");
    const made = await Promise.all([
      writeTranscriptHeader(file, headerOf("s-race", "/first")),
      writeTranscriptHeader(file, headerOf("s-race", "/second")),
    ]);
    // One made it; the other found it made and carried on.
    expect(made.filter(Boolean)).toHaveLength(1);
    expect(lines(file)).toHaveLength(1);

    const syncFile = transcriptAt("s-race-sync");
    expect(writeTranscriptHeaderSync(syncFile, headerOf("s-race-sync", "/first"))).toBe(true);
    expect(writeTranscriptHeaderSync(syncFile, headerOf("s-race-sync", "/second"))).toBe(false);
    expect(lines(syncFile)).toEqual([headerOf("s-race-sync", "/first").trim()]);
  });

  it("through the runner's ensureSessionHeader, both resolve with one header", async () => {
    const file = transcriptAt("s-bootstrap");
    await Promise.all([
      ensureSessionHeader({ sessionFile: file, sessionId: "s-bootstrap", cwd: "/a" }),
      ensureSessionHeader({ sessionFile: file, sessionId: "s-bootstrap", cwd: "/b" }),
    ]);
    expect(lines(file)).toHaveLength(1);
  });

  // Re-review: the create had no O_APPEND, so a creator writing at offset 0 laid its header over one an intoEmpty writer
  // appended between the creator's open and its write, and left a fragment as line 2. Through the two call sites that
  // race in the gateway: the runner's ensureSessionHeader creates; the identity check fills an empty file.
  it("a creator and an empty-file writer interleaved between the creator's open and its write: two whole headers", async () => {
    const file = transcriptAt("s-interleaved");
    const realOpen = fs.promises.open.bind(fs.promises);
    let interleaved = false;
    const open = vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (!interleaved && args[0] === file) {
        interleaved = true;
        // The creator holds the new, empty file and has not written yet.
        expect(ensureSessionTranscriptIdentityFile(identity("s-interleaved"))).toMatchObject({ ok: true });
      }
      return handle;
    });
    try {
      await ensureSessionHeader({ sessionFile: file, sessionId: "s-interleaved", cwd: "/" });
    } finally {
      open.mockRestore();
    }
    expect(interleaved).toBe(true);
    const written = lines(file);
    expect(written).toHaveLength(2);
    for (const line of written) {
      expect(JSON.parse(line)).toMatchObject({ type: "session", id: "s-interleaved" });
    }
  });

  it("into an existing empty file, by append only: never one header laid over another", async () => {
    const file = transcriptAt("s-empty");
    fs.writeFileSync(file, "");
    await Promise.all([
      writeTranscriptHeader(file, headerOf("s-empty", "/a-much-longer-working-directory"), { intoEmpty: true }),
      writeTranscriptHeader(file, headerOf("s-empty", "/b"), { intoEmpty: true }),
    ]);
    const written = lines(file);
    expect(written.length).toBeGreaterThanOrEqual(1);
    for (const line of written) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    // Once anything is in it, it is left alone.
    expect(await writeTranscriptHeader(file, headerOf("s-empty", "/c"), { intoEmpty: true })).toBe(false);
    expect(lines(file)).toEqual(written);
  });
});

describe.skipIf(process.platform === "win32")(
  "a link in a transcript's place, at the paths the first pass missed",
  () => {
    it("the sentry run's cut: refused, and 1p.json keeps every byte; a real transcript is cut only when it grew", async () => {
      const linked = transcriptAt("s-sentry-link");
      fs.symlinkSync(config, linked);
      await expect(cutTranscriptBackTo(linked, 3)).rejects.toThrow(/ELOOP/u);
      expect(fs.readFileSync(config, "utf-8")).toBe(CONFIG_TEXT);

      const real = transcriptAt("s-sentry");
      fs.writeFileSync(real, "0123456789");
      expect(await cutTranscriptBackTo(real, 20)).toBe(false);
      expect(await cutTranscriptBackTo(real, 4)).toBe(true);
      expect(fs.readFileSync(real, "utf-8")).toBe("0123");
    });

    it("the identity header: refused through a link, written into a new or empty file once", () => {
      fs.symlinkSync(config, transcriptAt("s-id-link"));
      expect(ensureSessionTranscriptIdentityFile(identity("s-id-link"))).toMatchObject({ ok: false });
      expect(fs.readFileSync(config, "utf-8")).toBe(CONFIG_TEXT);

      // The old bug's own two shapes: a link to an empty file was written through (its size read as 0), and a dangling
      // link made the file it named (it read as missing).
      const emptyTarget = path.join(root, "state", "empty-elsewhere.json");
      fs.writeFileSync(emptyTarget, "");
      fs.symlinkSync(emptyTarget, transcriptAt("s-id-empty-link"));
      expect(ensureSessionTranscriptIdentityFile(identity("s-id-empty-link"))).toMatchObject({ ok: false });
      expect(fs.readFileSync(emptyTarget, "utf-8")).toBe("");
      const nowhere = path.join(root, "state", "made-through-the-identity-link.json");
      fs.symlinkSync(nowhere, transcriptAt("s-id-dangling"));
      expect(ensureSessionTranscriptIdentityFile(identity("s-id-dangling"))).toMatchObject({ ok: false });
      expect(fs.existsSync(nowhere)).toBe(false);

      expect(ensureSessionTranscriptIdentityFile(identity("s-id-new"))).toEqual({ ok: true, created: true });
      expect(ensureSessionTranscriptIdentityFile(identity("s-id-new"))).toEqual({ ok: true, created: false });
      expect(lines(transcriptAt("s-id-new"))).toHaveLength(1);
    });

    it("the debug read, its system prompt and the cost reader: nothing of the target comes back", async () => {
      const other = transcriptAt("s-other");
      fs.writeFileSync(
        other,
        `${headerOf("s-other")}${JSON.stringify({ type: "message", message: { role: "system", content: "SECRET PROMPT" } })}\n`,
      );
      const linked = transcriptAt("s-reader-link");
      fs.symlinkSync(other, linked);

      expect(await readTranscript(linked)).toEqual({ entries: [], total: 0, fileBytes: 0 });
      expect(await readSystemPrompt(linked)).toBeNull();
      await expect(
        (async () => {
          for await (const record of readJsonlRecords(linked)) {
            void record;
          }
        })(),
      ).rejects.toThrow(/ELOOP/u);
    });

    it("the sequence seed and the index repair probe: nothing is seeded or proven from the file it points to", async () => {
      const other = transcriptAt("s-seq-other");
      fs.writeFileSync(other, `${headerOf("s-seq")}{"type":"message","id":"a","parentId":null}\n`);
      const linked = transcriptAt("s-seq");
      fs.symlinkSync(other, linked);

      expect(await seedSessionTranscriptSeqAsync(linked)).toBe(false);
      expect(planTailTranscriptAppend(linked)).toBeUndefined();
      // The repair probe read the other file's header, which names this generation, as this chat's transcript.
      expect(indexRepair.probeTranscript(linked, "s-seq")).toMatchObject({ state: "error", code: "ELOOP" });
    });

    it("the Trash proof: a link in the transcript's place is a probe error, never a proven generation", () => {
      const other = transcriptAt("s-proof-other");
      fs.writeFileSync(other, headerOf("s-proof"));
      fs.symlinkSync(other, transcriptAt("s-proof"));

      const snapshot = captureChatTrashProof({
        sessionKey: "agent:ada:dashboard:s-proof",
        agentId: "ada",
        currentSessionId: "s-proof",
        storePath: path.join(sessions, "sessions.json"),
      });

      expect(snapshot.lineageStatus).not.toBe("complete");
    });

    it("a restore's and a fork's new transcript: never written through, or over, what is at the path", async () => {
      const source = transcriptAt("s-source");
      fs.writeFileSync(source, `${headerOf("s-source")}{"type":"message","id":"a"}\n`);

      const linkedTarget = transcriptAt("s-restore-link");
      fs.symlinkSync(config, linkedTarget);
      await expect(
        copyTranscriptWithHeader({ sourcePath: source, targetPath: linkedTarget, sessionId: "s-restore-link" }),
      ).rejects.toThrow(/EEXIST/u);
      expect(fs.readFileSync(config, "utf-8")).toBe(CONFIG_TEXT);

      const takenTarget = transcriptAt("s-restore-taken");
      fs.writeFileSync(takenTarget, `${headerOf("s-restore-taken")}{"type":"message","id":"keep"}\n`);
      await expect(
        copyTranscriptWithHeader({ sourcePath: source, targetPath: takenTarget, sessionId: "s-restore-taken" }),
      ).rejects.toThrow(/EEXIST/u);
      expect(fs.readFileSync(takenTarget, "utf-8")).toContain('"id":"keep"');

      const copied = await copyTranscriptWithHeader({
        sourcePath: source,
        targetPath: transcriptAt("s-restored"),
        sessionId: "s-restored",
      });
      expect(copied).toBe(1);

      const forkTarget = transcriptAt("s-fork-link");
      fs.symlinkSync(config, forkTarget);
      await expect(
        writeRangesFromSource({
          sourceFile: source,
          destination: forkTarget,
          headerLine: headerOf("s-fork-link").trim(),
          ranges: [],
          inPlace: false,
        }),
      ).rejects.toThrow(/EEXIST/u);
      expect(fs.readFileSync(config, "utf-8")).toBe(CONFIG_TEXT);
    });
  },
);
