import { describe, expect, it } from "vitest";
import type { SessionPin } from "../../sessions/session-pins.js";
import {
  formatPostCompactionDuePinsReminder,
  selectDuePreCompactionPinsForCompletedNotice,
} from "./pre-compaction-pins-format.js";

const filePin = (id: string, value: string): SessionPin => ({
  id,
  kind: "file",
  value,
  by: { operator: true },
  at: 1_000,
  triggers: ["pre-compaction"],
});

const textPin = (id: string, value: string): SessionPin => ({
  id,
  kind: "text",
  value,
  by: { operator: true },
  at: 2_000,
  triggers: ["pre-compaction"],
});

const assistantEntry = (id: string) => ({
  type: "message",
  id,
  message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
});

const contextNoticeEntry = (mark: number, triggeredPins?: string[]) => ({
  type: "message",
  id: `notice-${mark}`,
  message: {
    role: "user",
    content: "[system] [Context notice]",
    playerOneSystem: {
      type: "context-notice",
      severity: "info",
      forwardToModel: true,
      data: { mark, ...(triggeredPins ? { triggeredPins } : {}) },
    },
  },
});

const compactionWarningEntry = (triggeredPins?: string[]) => ({
  type: "message",
  id: "warning-1",
  message: {
    role: "user",
    content: "[system] [Pre-compaction notice]",
    playerOneSystem: {
      type: "compaction-warning",
      severity: "warn",
      forwardToModel: true,
      data: triggeredPins ? { triggeredPins } : {},
    },
  },
});

const completedCompactionEntry = (operationId: string) => ({
  type: "message",
  id: `completed-${operationId}`,
  message: {
    role: "user",
    content: "[system] The conversation was compacted once, here.",
    playerOneSystem: {
      type: "compaction",
      severity: "info",
      forwardToModel: true,
      data: { source: "compaction", event: "status", state: "completed", operationId },
    },
  },
});

describe("selectDuePreCompactionPinsForCompletedNotice", () => {
  const pinA = filePin("file:aaaa1111", "arc/WORKING.md");
  const pinB = textPin("text:bbbb2222", "Save learnings and update journal before compacting.");

  it("returns empty when there are no active pre-compaction pins", () => {
    expect(
      selectDuePreCompactionPinsForCompletedNotice({
        pins: [],
        requestSource: "user",
        branchEntries: [],
      }),
    ).toEqual([]);
  });

  it("names every active pre-compaction pin on a user-requested compaction", () => {
    const due = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA, pinB],
      requestSource: "user",
      // Even if an earlier 80% notice fired, an operator-asked compaction still names its due pins.
      branchEntries: [contextNoticeEntry(80, [pinA.id, pinB.id]), assistantEntry("a1")],
    });
    expect(due).toEqual([pinA, pinB]);
  });

  it("excludes confirmed pre-compaction pins on a user-requested compaction and keeps unconfirmed ones", () => {
    expect(
      selectDuePreCompactionPinsForCompletedNotice({
        pins: [pinA, pinB],
        requestSource: "user",
        confirmedPins: [pinA.id, pinB.id],
      }),
    ).toEqual([]);

    expect(
      selectDuePreCompactionPinsForCompletedNotice({
        pins: [pinA, pinB],
        requestSource: "user",
        confirmedPins: [pinA.id],
      }),
    ).toEqual([pinB]);
  });

  it("excludes pins already confirmed at the oc_subagents compact gate on an agent-requested compaction", () => {
    // All confirmed -> no reminder.
    expect(
      selectDuePreCompactionPinsForCompletedNotice({
        pins: [pinA, pinB],
        requestSource: "agent",
        confirmedPins: [pinA.id, pinB.id],
      }),
    ).toEqual([]);

    // Partially confirmed (e.g. another pin added afterwards) -> only the unconfirmed pin remains.
    expect(
      selectDuePreCompactionPinsForCompletedNotice({
        pins: [pinA, pinB],
        requestSource: "agent",
        confirmedPins: [pinA.id],
      }),
    ).toEqual([pinB]);

    // No confirmedPins passed -> every active pre-compaction pin is named.
    expect(
      selectDuePreCompactionPinsForCompletedNotice({
        pins: [pinA, pinB],
        requestSource: "agent",
      }),
    ).toEqual([pinA, pinB]);
  });

  it("names all due pins on an automatic compaction with no reminder (lowered ceiling or idle)", () => {
    const due = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA, pinB],
      requestSource: "auto",
      branchEntries: [assistantEntry("a1"), assistantEntry("a2")],
    });
    expect(due).toEqual([pinA, pinB]);
  });

  it("returns empty on an automatic compaction whose pins were already reminded before a reply", () => {
    const byContextNotice = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA, pinB],
      requestSource: "auto",
      branchEntries: [contextNoticeEntry(80, [pinA.id, pinB.id]), assistantEntry("a1")],
    });
    expect(byContextNotice).toEqual([]);

    const byWarning = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA, pinB],
      requestSource: "auto",
      branchEntries: [compactionWarningEntry([pinA.id, pinB.id]), assistantEntry("a1")],
    });
    expect(byWarning).toEqual([]);
  });

  it("names pins added after the last reminder notice on an automatic compaction", () => {
    const due = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA, pinB],
      requestSource: "auto",
      branchEntries: [contextNoticeEntry(80, [pinA.id]), assistantEntry("a1")],
    });
    expect(due).toEqual([pinB]);
  });

  it("ignores a passive reminder written after the final reply with no model turn in between", () => {
    const due = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA, pinB],
      requestSource: "auto",
      branchEntries: [assistantEntry("a1"), contextNoticeEntry(80, [pinA.id, pinB.id])],
    });
    expect(due).toEqual([pinA, pinB]);
  });

  it("ignores 60% context notices (which do not remind about compaction)", () => {
    const due = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA],
      requestSource: "auto",
      branchEntries: [contextNoticeEntry(60, [pinA.id]), assistantEntry("a1")],
    });
    expect(due).toEqual([pinA]);
  });

  it("stops scanning at the previous compaction boundary so earlier generations never suppress due pins", () => {
    const afterStatusBoundary = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA],
      requestSource: "auto",
      branchEntries: [
        contextNoticeEntry(90, [pinA.id]),
        assistantEntry("old-reply"),
        completedCompactionEntry("cmp-prev"),
        assistantEntry("new-reply"),
      ],
    });
    expect(afterStatusBoundary).toEqual([pinA]);

    const afterCompactionEntry = selectDuePreCompactionPinsForCompletedNotice({
      pins: [pinA],
      requestSource: "auto",
      branchEntries: [
        compactionWarningEntry([pinA.id]),
        assistantEntry("old-reply"),
        { type: "compaction", id: "cmp-entry" },
        assistantEntry("new-reply"),
      ],
    });
    expect(afterCompactionEntry).toEqual([pinA]);
  });
});

describe("formatPostCompactionDuePinsReminder", () => {
  it("returns undefined for empty input and lists each pin id and preview otherwise", () => {
    expect(formatPostCompactionDuePinsReminder(undefined)).toBeUndefined();
    expect(formatPostCompactionDuePinsReminder([])).toBeUndefined();
    const text = formatPostCompactionDuePinsReminder([
      filePin("file:aaaa1111", "arc/WORKING.md"),
      textPin("text:bbbb2222", "Update working note."),
    ]);
    expect(text).toBe(
      "This compaction came without the usual reminder beforehand. These pinned directives were due to be confirmed before it; read them in your pins and run now any check you missed:\n" +
        "- file:arc/WORKING.md (id file:aaaa1111)\n" +
        '- text:bbbb2222: "Update working note."',
    );
  });
});
