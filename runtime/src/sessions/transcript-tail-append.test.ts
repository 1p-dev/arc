import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getSessionTranscriptSeqForEntry,
  installSessionTranscriptSeqTracker,
  resetSessionTranscriptSeqSeedCacheForTest,
  seedSessionTranscriptSeqAsync,
} from "./transcript-seq.js";
import { appendTranscriptEntryByTail } from "./transcript-tail-append.js";

/**
 * The bounded writer that replaced a whole-file parse per system entry.
 *
 * Everything here is about the two things a wrong answer costs: a severed parent
 * chain (pi's walk has no cycle guard and no orphan repair), and a transcript
 * rewritten when it should have been appended to. So the refusals are pinned as
 * hard as the successes, each with the control that the same fixture IS
 * writable once the refusing condition is removed.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function headerLine(cwd: string, version = 3): string {
  return `${JSON.stringify({
    type: "session",
    version,
    id: "00000000-0000-4000-8000-000000000000",
    timestamp: new Date(0).toISOString(),
    cwd,
  })}\n`;
}

function messageLine(id: string, parentId: string | null, text = "hello"): string {
  return `${JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: new Date(1000).toISOString(),
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;
}

function systemMessage(text: string) {
  return {
    role: "user" as const,
    content: text,
    timestamp: 1_700_000_000_000,
    provenance: { kind: "internal_system" },
    openclawSystem: { type: "resource-pressure", severity: "warn", forwardToModel: true },
  };
}

describe("appendTranscriptEntryByTail", () => {
  let root: string;
  let caseIndex = 0;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tail-append-"));
    resetSessionTranscriptSeqSeedCacheForTest();
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** A path no other case in this process has used: the seed cache, the mutation
   *  state and the certificate chain are all keyed by path. */
  function transcript(content: string): string {
    caseIndex += 1;
    const file = path.join(root, `session-${caseIndex}.jsonl`);
    fs.writeFileSync(file, content);
    return file;
  }

  function ordinaryTranscript(entries = 3): { file: string; lastId: string } {
    let content = headerLine(root);
    let parentId: string | null = null;
    let lastId = "";
    for (let index = 1; index <= entries; index++) {
      const id = index.toString(16).padStart(8, "0");
      content += messageLine(id, parentId);
      parentId = id;
      lastId = id;
    }
    return { file: transcript(content), lastId };
  }

  it("refuses until the sequence seed is warm, then appends onto the leaf", async () => {
    const { file, lastId } = ordinaryTranscript();
    const before = fs.readFileSync(file);

    // Cold: no seed, no append, and the file is untouched.
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("cold") })).toBeNull();
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    expect(await seedSessionTranscriptSeqAsync(file)).toBe(true);
    const appended = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("warm") });
    expect(appended).not.toBeNull();
    expect(appended?.entryId).toMatch(UUID);
    expect(appended?.messageSeq).toBe(4);

    const raw = fs.readFileSync(file);
    expect(raw.subarray(0, before.length).equals(before)).toBe(true);
    const written = JSON.parse(raw.toString("utf8").trimEnd().split("\n").at(-1) ?? "") as {
      type: string;
      id: string;
      parentId: string;
      timestamp: string;
      message: { content: string };
    };
    expect(written.type).toBe("message");
    expect(written.id).toBe(appended?.entryId);
    expect(written.parentId).toBe(lastId);
    expect(written.message.content).toBe("warm");
    expect(Number.isNaN(Date.parse(written.timestamp))).toBe(false);
  });

  it("chains successive appends and leaves pi reading one unbroken branch", async () => {
    const { file } = ordinaryTranscript(5);
    await seedSessionTranscriptSeqAsync(file);

    const first = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("one") });
    const second = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("two") });
    expect(first?.messageSeq).toBe(6);
    expect(second?.messageSeq).toBe(7);

    const manager = SessionManager.open(file);
    expect(manager.getLeafId()).toBe(second?.entryId);
    // getBranch walks parentId to the root. A duplicate or dangling id would
    // shorten it or, with a repeated id, never terminate at all.
    expect(manager.getBranch().map((entry) => entry.id)).toEqual([
      "00000001",
      "00000002",
      "00000003",
      "00000004",
      "00000005",
      first?.entryId,
      second?.entryId,
    ]);
  });

  it("hands over to SessionManager and back with the sequence unbroken", async () => {
    const { file } = ordinaryTranscript(2);
    await seedSessionTranscriptSeqAsync(file);
    const tailed = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("tail") });
    expect(tailed?.messageSeq).toBe(3);

    // A live run opens the same transcript afterwards: its tracker must see the
    // tail entry as history and carry on from it, not re-count from zero.
    const manager = SessionManager.open(file);
    installSessionTranscriptSeqTracker(manager);
    const viaManager = manager.appendMessage(systemMessage("via manager"));
    expect(getSessionTranscriptSeqForEntry(manager, viaManager)).toBe(4);
    expect(manager.getEntry(viaManager)?.parentId).toBe(tailed?.entryId);

    // ...and the tail writer picks up again from what the manager wrote.
    const after = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("tail again") });
    expect(after?.messageSeq).toBe(5);
    expect(SessionManager.open(file).getEntry(after?.entryId ?? "")?.parentId).toBe(viaManager);
  });

  it("appends to a header-only transcript as the root entry", async () => {
    const file = transcript(headerLine(root));
    await seedSessionTranscriptSeqAsync(file);
    const appended = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("first ever") });
    expect(appended?.messageSeq).toBe(1);

    const manager = SessionManager.open(file);
    expect(manager.getEntries().length).toBe(1);
    expect(manager.getEntries()[0]?.parentId).toBeNull();
    expect(manager.getLeafId()).toBe(appended?.entryId);
  });

  it("finds the leaf when the last entry is larger than the first tail window", async () => {
    const big = "y".repeat(300 * 1024);
    const file = transcript(
      `${headerLine(root)}${messageLine("aaaaaaaa", null)}${messageLine("bbbbbbbb", "aaaaaaaa", big)}`,
    );
    await seedSessionTranscriptSeqAsync(file);
    const appended = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("after the big one") });
    expect(appended).not.toBeNull();
    expect(SessionManager.open(file).getEntry(appended?.entryId ?? "")?.parentId).toBe("bbbbbbbb");
  });

  it("refuses a transcript whose last entry exceeds the scan ceiling", async () => {
    const huge = "z".repeat(5 * 1024 * 1024);
    const file = transcript(
      `${headerLine(root)}${messageLine("aaaaaaaa", null)}${messageLine("bbbbbbbb", "aaaaaaaa", huge)}`,
    );
    await seedSessionTranscriptSeqAsync(file);
    const before = fs.readFileSync(file).length;
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("nope") })).toBeNull();
    expect(fs.readFileSync(file).length).toBe(before);

    // Control: the same fixture with an ordinary final entry IS written.
    fs.appendFileSync(file, messageLine("cccccccc", "bbbbbbbb"));
    resetSessionTranscriptSeqSeedCacheForTest();
    await seedSessionTranscriptSeqAsync(file);
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("yes") })).not.toBeNull();
  });

  it("refuses a session version pi would migrate", async () => {
    const legacy = `${headerLine(root, 1)}${messageLine("aaaaaaaa", null)}`;
    const file = transcript(legacy);
    await seedSessionTranscriptSeqAsync(file);
    const before = fs.readFileSync(file);
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("nope") })).toBeNull();
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    // Control: the identical transcript at the current version is appended to.
    const current = transcript(`${headerLine(root, 3)}${messageLine("aaaaaaaa", null)}`);
    await seedSessionTranscriptSeqAsync(current);
    expect(appendTranscriptEntryByTail({ transcriptPath: current, message: systemMessage("yes") })).not.toBeNull();
  });

  it("refuses a transcript that does not end on a line boundary", async () => {
    const partial = `${headerLine(root)}${messageLine("aaaaaaaa", null)}{"type":"message","id":"bbbb`;
    const file = transcript(partial);
    await seedSessionTranscriptSeqAsync(file);
    const before = fs.readFileSync(file);
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("nope") })).toBeNull();
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    // Control: complete the line and the same call writes.
    fs.appendFileSync(
      file,
      `bbbb","parentId":"aaaaaaaa","timestamp":"${new Date(2000).toISOString()}","message":{"role":"user","content":"x"}}\n`,
    );
    resetSessionTranscriptSeqSeedCacheForTest();
    await seedSessionTranscriptSeqAsync(file);
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("yes") })).not.toBeNull();
  });

  it("refuses when the transcript moved under the seed", async () => {
    const { file } = ordinaryTranscript();
    await seedSessionTranscriptSeqAsync(file);
    // Another writer got there first: the leaf this process would compute is
    // right, but the sequence it holds is not, so it must not certify anything.
    fs.appendFileSync(file, messageLine("dddddddd", "00000003"));
    const before = fs.readFileSync(file);
    expect(appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("nope") })).toBeNull();
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    // Control: reseed against the file as it now is and the append lands.
    await seedSessionTranscriptSeqAsync(file);
    const appended = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("yes") });
    expect(appended?.messageSeq).toBe(5);
    expect(SessionManager.open(file).getEntry(appended?.entryId ?? "")?.parentId).toBe("dddddddd");
  });

  it("refuses an empty file and a missing one", async () => {
    const empty = transcript("");
    expect(await seedSessionTranscriptSeqAsync(empty)).toBe(true);
    expect(appendTranscriptEntryByTail({ transcriptPath: empty, message: systemMessage("nope") })).toBeNull();
    expect(fs.readFileSync(empty).length).toBe(0);

    const missing = path.join(root, "not-here.jsonl");
    expect(await seedSessionTranscriptSeqAsync(missing)).toBe(false);
    expect(appendTranscriptEntryByTail({ transcriptPath: missing, message: systemMessage("nope") })).toBeNull();
    expect(fs.existsSync(missing)).toBe(false);
  });

  /**
   * Abnormality N6 of the 0.3.195 shakedown: the fallback was silent, so the
   * reading that was asked to count it could only answer "0 by structure, not
   * by measurement" -- a dead search that reads exactly like a clean result.
   * Every refusal now names itself, once, and the eligible path names nothing.
   */
  describe("names why it fell back", () => {
    function reasonFor(file: string): string[] {
      const reasons: string[] = [];
      appendTranscriptEntryByTail({
        transcriptPath: file,
        message: systemMessage("nope"),
        onFallback: (reason) => reasons.push(reason),
      });
      return reasons;
    }

    it("reports the seed, the header, the partial line and the moved file", async () => {
      const cold = ordinaryTranscript();
      expect(reasonFor(cold.file)).toEqual(["sequence_seed_unavailable"]);

      const legacy = transcript(`${headerLine(root, 1)}${messageLine("aaaaaaaa", null)}`);
      await seedSessionTranscriptSeqAsync(legacy);
      expect(reasonFor(legacy)).toEqual(["header_not_current"]);

      const partial = transcript(`${headerLine(root)}${messageLine("aaaaaaaa", null)}{"type":"message","id":"bbbb`);
      await seedSessionTranscriptSeqAsync(partial);
      expect(reasonFor(partial)).toEqual(["partial_last_line"]);

      // A file that moved after the seed is caught by the seed's own currency
      // check, so it names the seed rather than the read. `file_changed_under_read`
      // is the narrower race -- a write between the plan and the `fstat` -- and
      // stays a distinct reason because a reading that sees it is looking at a
      // different problem.
      const moved = ordinaryTranscript();
      await seedSessionTranscriptSeqAsync(moved.file);
      fs.appendFileSync(moved.file, messageLine("dddddddd", "00000003"));
      expect(reasonFor(moved.file)).toEqual(["sequence_seed_unavailable"]);

      const empty = transcript("");
      expect(await seedSessionTranscriptSeqAsync(empty)).toBe(true);
      expect(reasonFor(empty)).toEqual(["empty_transcript_file"]);
    });

    it("reports the scan ceiling and a scalar tail line", async () => {
      const huge = "z".repeat(5 * 1024 * 1024);
      const ceiling = transcript(
        `${headerLine(root)}${messageLine("aaaaaaaa", null)}${messageLine("bbbbbbbb", "aaaaaaaa", huge)}`,
      );
      await seedSessionTranscriptSeqAsync(ceiling);
      expect(reasonFor(ceiling)).toEqual(["tail_scan_window_exhausted"]);

      const scalar = transcript(`${headerLine(root)}${messageLine("aaaaaaaa", null)}42\n`);
      await seedSessionTranscriptSeqAsync(scalar);
      expect(reasonFor(scalar)).toEqual(["unparseable_tail_entry"]);
    });

    it("says nothing when the tail path is taken", async () => {
      const { file } = ordinaryTranscript();
      await seedSessionTranscriptSeqAsync(file);
      const reasons: string[] = [];
      const appended = appendTranscriptEntryByTail({
        transcriptPath: file,
        message: systemMessage("yes"),
        onFallback: (reason) => reasons.push(reason),
      });
      expect(appended).not.toBeNull();
      expect(reasons).toEqual([]);
    });

    it("a throwing reporter does not turn a fallback into a failure", async () => {
      const legacy = transcript(`${headerLine(root, 1)}${messageLine("aaaaaaaa", null)}`);
      await seedSessionTranscriptSeqAsync(legacy);
      const before = fs.readFileSync(legacy);
      expect(
        appendTranscriptEntryByTail({
          transcriptPath: legacy,
          message: systemMessage("nope"),
          onFallback: () => {
            throw new Error("the logger is broken");
          },
        }),
      ).toBeNull();
      expect(fs.readFileSync(legacy).equals(before)).toBe(true);
    });
  });
});
