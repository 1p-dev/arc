import { describe, expect, it } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { JOURNAL_LIMITS, parseJournalWrite } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { queryJournal } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * A note past its limit is written cut to fit, ending with "…", and its writer
 * is warned, never refused (protocol test 5, 2026-11-16: a manager's
 * 300-plus-character event was the only record of a split, was refused, and
 * so nothing recorded it).
 */

const TOKEN = ["sk", "journal", "PLANTED0for0the0trim0test"].join("-");
/** A token the mask knows only whole (20 or more characters after `ghp_`), so a piece cut first would be kept raw. */
const GITHUB_TOKEN = ["ghp", "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8"].join("_");
const parse = (kind: string, note: string) =>
  parseJournalWrite({ kind, scale: "task", urgency: "notable", status: "active", taskId: fixtureTask(), note });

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

  it("is masked whole before it is cut, so the cut keeps no raw piece of a secret that crosses it", () => {
    // The token starts 12 characters before the cut and runs past it.
    const note = `${"a".repeat(JOURNAL_LIMITS.eventNoteChars - 13)} ${GITHUB_TOKEN} and more after it`;
    const parsed = parse("event", note);
    expect(parsed).toMatchObject({ ok: true, value: { warning: expect.any(String) } });
    const kept = parsed.ok ? parsed.value.note : "";
    expect(kept).toHaveLength(JOURNAL_LIMITS.eventNoteChars);
    expect(kept).not.toContain(GITHUB_TOKEN.slice(0, 9));
  });

  it("is checked for control characters only in what is kept", () => {
    const note = `${"b".repeat(JOURNAL_LIMITS.noteChars + 10)}\u001b[2J`;
    expect(parse("status", note)).toMatchObject({ ok: true });
    expect(parse("status", `bad\u001b[2J${"b".repeat(JOURNAL_LIMITS.noteChars)}`)).toMatchObject({
      ok: false,
      field: "note",
    });
  });

  it("is still refused past the most a write may send, without repeating it", () => {
    const parsed = parse("status", `${TOKEN}${"q".repeat(JOURNAL_LIMITS.noteInputChars)}`);
    expect(parsed).toMatchObject({ ok: false, field: "note" });
    expect(JSON.stringify(parsed)).not.toContain(TOKEN);
  });
});
