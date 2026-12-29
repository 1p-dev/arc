import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { runEndedSilently, runEndedSilentlyOnBranch } from "./subagent-silent-turn.js";

const STARTED_AT = 1_000;

/** `turn` is the turn id on the row: this run's unless a row says otherwise, none for null. */
type Row = { role?: string; text?: string; at?: number; stopReason?: string; tool?: boolean; turn?: string | null };

function entriesOf(rows: Row[]) {
  return rows.map((row, index) => ({
    type: "message",
    id: `e${index}`,
    parentId: index > 0 ? `e${index - 1}` : null,
    message: {
      role: row.role ?? "assistant",
      content: [
        ...(row.text ? [{ type: "text", text: row.text }] : []),
        ...(row.tool ? [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: {} }] : []),
      ],
      stopReason: row.stopReason ?? (row.tool ? "toolUse" : "stop"),
      timestamp: row.at ?? STARTED_AT + index,
      ...(row.turn === null ? {} : { playerOneTurnStart: row.turn ?? "this-turn" }),
    },
  }));
}

/** A branch read from the leaf back, the newest row last in `rows`. */
function branchOf(rows: Row[]): TranscriptBranchReader {
  const entries = entriesOf(rows);
  return {
    getLeafEntry: () => entries.at(-1),
    getEntry: (id: string) => entries.find((entry) => entry.id === id),
  };
}

const silent = (rows: Row[]) => runEndedSilentlyOnBranch(branchOf(rows), STARTED_AT);
const earlier: Row = { text: "the earlier report", at: 500, turn: "earlier-turn" };

describe("a run that ended silently", () => {
  it("is one whose only words are NO_REPLY, whatever an earlier run said", () => {
    expect(silent([earlier, { text: "NO_REPLY" }])).toBe(true);
    expect(silent([{ role: "user", text: "hello" }, { text: "NO_REPLY" }])).toBe(true);
  });

  it("may have worked and written progress first", () => {
    expect(silent([earlier, { text: "Reading the files.", tool: true }, { text: "NO_REPLY" }])).toBe(true);
  });

  it("is not one that finished a reply, before or after it", () => {
    expect(silent([earlier, { text: "the report" }, { text: "NO_REPLY" }])).toBe(false);
    expect(silent([earlier, { text: "NO_REPLY" }, { text: "the report" }])).toBe(false);
  });

  it("is not one that failed, was cut, or wrote nothing", () => {
    expect(silent([earlier, { text: "NO_REPLY" }, { stopReason: "error" }])).toBe(false);
    expect(silent([earlier, { text: "NO_REPLY", stopReason: "aborted" }])).toBe(false);
    expect(silent([earlier])).toBe(false);
    expect(silent([])).toBe(false);
  });

  it("does not take an earlier run's NO_REPLY for its own", () => {
    expect(
      silent([
        { text: "NO_REPLY", at: 500, turn: "earlier-turn" },
        { role: "user", text: "next" },
      ]),
    ).toBe(false);
  });

  it("still delivers a report finished before a retry, which moves the run's start", () => {
    const beforeRetry: Row[] = [
      earlier,
      { text: "the report", at: 600 },
      { role: "user", text: "a late message", at: 700 },
      { stopReason: "error", at: 800 },
    ];
    expect(silent([...beforeRetry, { text: "NO_REPLY" }])).toBe(false);
    expect(silent([...beforeRetry, { stopReason: "error", at: 900 }, { text: "NO_REPLY" }])).toBe(false);
  });

  it("is still one after a retry when the turn finished nothing", () => {
    expect(silent([earlier, { stopReason: "error", at: 800 }, { text: "NO_REPLY" }])).toBe(true);
    expect(silent([earlier, { text: "half a sen", stopReason: "error", at: 800 }, { text: "NO_REPLY" }])).toBe(true);
  });

  it("still delivers a report cut at the output limit", () => {
    const late: Row = { role: "user", text: "a late message" };
    expect(silent([earlier, { text: "the report", stopReason: "length" }, late, { text: "NO_REPLY" }])).toBe(false);
    expect(silent([earlier, { text: "Reading.", stopReason: "length", tool: true }, { text: "NO_REPLY" }])).toBe(true);
  });

  it("goes by the run's start when its newest reply names no turn, as one from a program does", () => {
    const unnamedEarlier: Row = { ...earlier, turn: null };
    expect(silent([earlier, { text: "NO_REPLY", turn: null }])).toBe(true);
    expect(silent([unnamedEarlier, { text: "NO_REPLY", turn: null }])).toBe(true);
    expect(silent([earlier, { text: "NO_REPLY", turn: null, at: 600 }])).toBe(false);
    expect(silent([earlier, { text: "the report", turn: null }, { text: "NO_REPLY", turn: null }])).toBe(false);
    // A fallback from a model that named its turn to a program, inside one run.
    expect(silent([earlier, { text: "the report" }, { text: "NO_REPLY", turn: null }])).toBe(false);
  });

  it("does not take an earlier run's unnamed reply for this turn's", () => {
    expect(silent([{ ...earlier, turn: null }, { text: "NO_REPLY" }])).toBe(true);
    expect(silent([earlier, { text: "the report", turn: null }, { text: "NO_REPLY" }])).toBe(false);
  });

  it("still delivers a report finished before a retry when unnamed tool calls lie between or after", () => {
    const report: Row = { text: "the report", at: 600 };
    const failed: Row = { stopReason: "error", at: 800 };
    const check: Row = { tool: true, turn: null };
    expect(silent([earlier, report, { ...check, at: 700 }, failed, { text: "NO_REPLY" }])).toBe(false);
    expect(silent([earlier, report, failed, { text: "NO_REPLY" }, check])).toBe(false);
  });
});

describe("a run in a chat whose last 256 entries are more than the reader may read", () => {
  const SESSION_ID = "5d0c3a52-6a1e-4c0e-9a5d-3f3d5a3f0c11";
  /** 260 entries of 30 KB: 7.6 MB, past the reader's 4 MB. */
  const large = (row: Row): Row[] =>
    Array.from({ length: 260 }, () => ({ text: "x".repeat(30 * 1024), tool: true, ...row }));
  const longChat: Row[] = [...large({ at: 400, turn: "earlier-turn" }), earlier];
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-turn-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function silentOnDisk(rows: Row[]): boolean {
    const sessionFile = path.join(dir, `${SESSION_ID}.jsonl`);
    const header = { type: "session", id: SESSION_ID, version: CURRENT_SESSION_VERSION, cwd: dir };
    fs.writeFileSync(sessionFile, [header, ...entriesOf(rows)].map((row) => `${JSON.stringify(row)}\n`).join(""));
    return runEndedSilently({
      entry: { sessionId: SESSION_ID, sessionFile },
      storePath: path.join(dir, "sessions.json"),
      startedAt: STARTED_AT,
    });
  }

  it("is still seen to end silently", () => {
    expect(silentOnDisk([...longChat, { role: "user", text: "next" }, { text: "NO_REPLY" }])).toBe(true);
    expect(silentOnDisk([...longChat, { text: "Reading the files.", tool: true }, { text: "NO_REPLY" }])).toBe(true);
    expect(silentOnDisk([...longChat, { text: "NO_REPLY", turn: null }])).toBe(true);
  });

  it("still delivers a run that ended in words", () => {
    expect(silentOnDisk([...longChat, { text: "the report" }])).toBe(false);
    expect(silentOnDisk([...longChat, { text: "NO_REPLY" }, { text: "the report" }])).toBe(false);
    expect(silentOnDisk([...longChat, { text: "the report\n\nNO_REPLY" }])).toBe(false);
  });

  it("still delivers a report finished before a NO_REPLY to a late message", () => {
    expect(
      silentOnDisk([
        ...longChat,
        { text: "Reading the files.", tool: true },
        { text: "the report" },
        { role: "user", text: "a late message" },
        { text: "NO_REPLY" },
      ]),
    ).toBe(false);
  });

  it("delivers when the run itself is too long to read", () => {
    expect(
      silentOnDisk([earlier, { text: "the report" }, ...large({ at: STARTED_AT + 1 }), { text: "NO_REPLY" }]),
    ).toBe(false);
  });
});
