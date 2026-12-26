import { describe, expect, it } from "vitest";
import type { TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { runEndedSilentlyOnBranch } from "./subagent-silent-turn.js";

const STARTED_AT = 1_000;

type Row = { role?: string; text?: string; at?: number; stopReason?: string; tool?: boolean };

/** A branch read from the leaf back, the newest row last in `rows`. */
function branchOf(rows: Row[]): TranscriptBranchReader {
  const entries = rows.map((row, index) => ({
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
    },
  }));
  return {
    getLeafEntry: () => entries.at(-1),
    getEntry: (id: string) => entries.find((entry) => entry.id === id),
  };
}

const silent = (rows: Row[]) => runEndedSilentlyOnBranch(branchOf(rows), STARTED_AT);
const earlier: Row = { text: "the earlier report", at: 500 };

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
        { text: "NO_REPLY", at: 500 },
        { role: "user", text: "next" },
      ]),
    ).toBe(false);
  });
});
