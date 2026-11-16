import { describe, expect, it } from "vitest";
import type { TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { hasUnreadManagerStop } from "./manager-stop-notice.js";

type Row = { role: string; type?: string };

/** A branch read from the leaf back, the newest row last in `rows`. */
function branchOf(rows: Row[]): TranscriptBranchReader {
  const entries = rows.map((row, index) => ({
    type: "message",
    id: `e${index}`,
    parentId: index > 0 ? `e${index - 1}` : undefined,
    message: { role: row.role, ...(row.type ? { playerOneSystem: { type: row.type } } : {}) },
  }));
  return {
    getLeafEntry: () => entries.at(-1),
    getEntry: (id: string) => entries.find((entry) => entry.id === id),
  };
}

const notice: Row = { role: "user", type: "manager-stop" };

// Arc lane F review, finding 4: a kill then a kill-all wrote two notices to
// every session the two reached. A second stop while one is unread adds none.
describe("an unread manager-stop notice", () => {
  it("is one with no reply of the session's own after it", () => {
    expect(hasUnreadManagerStop(branchOf([{ role: "user" }, { role: "assistant" }, notice]))).toBe(true);
  });

  it("stays unread under entries that are not a reply: a message from above, another entry", () => {
    expect(
      hasUnreadManagerStop(branchOf([notice, { role: "user" }, { role: "user", type: "agent-turn-context" }])),
    ).toBe(true);
  });

  it("is read once the session has answered after it, so a later halt is told anew", () => {
    expect(hasUnreadManagerStop(branchOf([notice, { role: "user" }, { role: "assistant" }]))).toBe(false);
  });

  // A cancel, a job resume, then a second cancel before the worker has
  // answered: the resume ended the first stop, so the second halt's notice is
  // not held back as a repeat of it.
  it("is read once a job resume has told the session the stop is over", () => {
    const resumed: Row = { role: "user", type: "worker-resumed" };
    expect(hasUnreadManagerStop(branchOf([notice, { role: "user", type: "worker-cancelled" }, resumed]))).toBe(false);
    expect(hasUnreadManagerStop(branchOf([notice, resumed, notice]))).toBe(true);
  });

  it("is none in a transcript without one", () => {
    expect(hasUnreadManagerStop(branchOf([{ role: "user" }, { role: "user", type: "pinned-files" }]))).toBe(false);
    expect(hasUnreadManagerStop(branchOf([]))).toBe(false);
  });

  it("is looked for only in the newest entries", () => {
    const rows: Row[] = [notice, ...Array.from({ length: 10 }, () => ({ role: "user" }))];
    expect(hasUnreadManagerStop(branchOf(rows), 5)).toBe(false);
    expect(hasUnreadManagerStop(branchOf(rows), 20)).toBe(true);
  });
});
