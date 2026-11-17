import { describe, expect, it } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { JOURNAL_LIMITS, parseJournalWrite } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { queryJournal } from "./service.js";

/**
 * A note past its limit is written cut to fit, ending with "…", and its writer
 * is warned, never refused (protocol test 5, 2026-11-16: a manager's
 * 300-plus-character event was the only record of a split, was refused, and
 * so nothing recorded it).
 */

const TOKEN = ["sk", "journal", "PLANTED0for0the0trim0test"].join("-");
const parse = (kind: string, note: string) =>
  parseJournalWrite({ kind, scale: "task", urgency: "notable", status: "active", note });

describe("a journal note past its limit", () => {
  it("is written cut to the limit, ending with an ellipsis, and the tool answers with a warning", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    const tool = createJournalTool({ sessionKey: ARC.manager.sessionKey }, () => deps);
    const long = `Change 01: part 2 and the parking piece moved to division getting-there. ${"x".repeat(400)}`;
    const result = await tool.execute("call-1", {
      action: "write",
      kind: "event",
      scale: "milestone",
      urgency: "notable",
      status: "active",
      note: long,
    });
    const answer = JSON.parse((result.content[0] as { text: string }).text) as { written: boolean; warning?: string };
    expect(answer.written).toBe(true);
    expect(answer.warning).toMatch(/cut to fit/);
    const read = queryJournal({ readerSessionKey: null, raw: {}, maxBytes: 100_000 }, deps);
    const [entry] = read.ok ? read.page.entries : [];
    expect(entry?.note).toHaveLength(JOURNAL_LIMITS.eventNoteChars);
    expect(entry?.note.startsWith("Change 01: part 2 and the parking piece moved")).toBe(true);
    expect(entry?.note.endsWith("…")).toBe(true);
  });

  it("is cut at a status's own limit, and a note that fits is written as it is, with no warning", () => {
    const status = parse("status", "y".repeat(JOURNAL_LIMITS.noteChars + 50));
    expect(status).toMatchObject({ ok: true, value: { warning: expect.stringContaining("1000 characters") } });
    expect(status.ok && status.value.note).toHaveLength(JOURNAL_LIMITS.noteChars);
    expect(parse("event", "z".repeat(JOURNAL_LIMITS.eventNoteChars))).toMatchObject({
      ok: true,
      value: { note: "z".repeat(JOURNAL_LIMITS.eventNoteChars), warning: null },
    });
  });

  it("never splits a character in two at the cut", () => {
    const note = `${"a".repeat(JOURNAL_LIMITS.eventNoteChars - 2)}😀😀😀`;
    const parsed = parse("event", note);
    const kept = parsed.ok ? parsed.value.note : "";
    expect(kept.endsWith("…")).toBe(true);
    // No lone half of a surrogate pair.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(kept)).toBe(false);
  });

  it("is masked before it is cut, so no part of a secret at the cut is kept", () => {
    const note = `${"a".repeat(JOURNAL_LIMITS.eventNoteChars - 20)} ${TOKEN} more`;
    const parsed = parse("event", note);
    const kept = parsed.ok ? parsed.value.note : "";
    expect(kept).not.toContain(TOKEN.slice(0, 14));
  });

  it("is still refused past the most a write may send, without repeating it", () => {
    const parsed = parse("status", `${TOKEN}${"q".repeat(JOURNAL_LIMITS.noteInputChars)}`);
    expect(parsed).toMatchObject({ ok: false, field: "note" });
    expect(JSON.stringify(parsed)).not.toContain(TOKEN);
  });
});
