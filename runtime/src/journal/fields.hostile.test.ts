import { describe, expect, it } from "vitest";
import { decodeJournalCursor, encodeJournalCursor } from "./cursor.js";
import { JOURNAL_LIMITS, parseJournalWrite } from "./fields.js";
import { parseJournalRead } from "./read-filters.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * The journal takes free text and paths from agents. These pin what the one
 * validator refuses, that each refusal names its field, and that no refusal
 * repeats the value it refused (refusals reach the log; values never do).
 */

const NOW = Date.parse("2026-11-10T12:00:00Z");
const MARKER = "value-a-refusal-must-not-echo";

const write = (overrides: Record<string, unknown>) =>
  parseJournalWrite({
    kind: "status",
    scale: "task",
    urgency: "routine",
    taskId: fixtureTask(),
    status: "active",
    note: "ok",
    ...overrides,
  });
const read = (raw: Record<string, unknown>) => parseJournalRead(raw, { nowMs: NOW, defaultScope: "branch" });

describe("a journal write", () => {
  it.each([
    ["status", { status: undefined }],
    ["note", { note: undefined }],
    ["note", { note: "   " }],
  ])("one that leaves out %s is refused by name", (field, overrides) => {
    const parsed = write(overrides);
    expect(parsed).toMatchObject({ ok: false, field });
    expect(parsed.ok ? "" : parsed.message).toMatch(new RegExp(`^${field} is required`));
  });

  it.each<[string, Record<string, unknown>]>([
    ["status", { status: "done" }],
    ["status", { status: "ACTIVE" }],
    ["status", { status: ["active"] }],
    ["note", { note: `${MARKER}${"x".repeat(JOURNAL_LIMITS.noteInputChars)}` }],
    ["note", { note: `ok\u0000${MARKER}` }],
    ["note", { note: `ok\u001b[31m${MARKER}` }],
    ["note", { note: `ok\u009b${MARKER}` }],
    ["note", { note: 42 }],
    ["taskId", { taskId: `t\n${MARKER}` }],
    ["taskId", { taskId: "t".repeat(JOURNAL_LIMITS.taskIdChars + 1) }],
    ["files", { files: Array.from({ length: JOURNAL_LIMITS.files + 1 }, (_, i) => `f${i}.ts`) }],
    ["files", { files: "a.ts" }],
    ["files[0]", { files: [`a${"/x".repeat(JOURNAL_LIMITS.pathChars)}`] }],
    ["files[1]", { files: ["a.ts", `b\u0000${MARKER}.ts`] }],
    ["files[0]", { files: [`../../etc/passwd\r\n${MARKER}`] }],
    ["files[0]", { files: [{ path: "a.ts" }] }],
    ["files[0]", { files: ["  "] }],
  ])("a hostile %s is refused by name without repeating the value", (field, overrides) => {
    const parsed = write(overrides);
    expect(parsed).toMatchObject({ ok: false, field });
    expect(JSON.stringify(parsed)).not.toContain(MARKER);
  });

  it("a path with traversal, an absolute path or a Windows path is stored as written: data, never opened", () => {
    const parsed = write({
      files: ["../../../etc/passwd", "/etc/shadow", "C:\\Users\\x\\.env", "%2e%2e%2fsecret", "../../../etc/passwd"],
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        kind: "status",
        scale: "task",
        urgency: "routine",
        status: "active",
        note: "ok",
        taskId: expect.stringMatching(/^t-fixture-\d+$/),
        files: ["../../../etc/passwd", "/etc/shadow", "C:\\Users\\x\\.env", "%2e%2e%2fsecret"],
        warning: null,
        wholeNote: "ok",
      },
    });
  });

  it("a note may keep tabs and line breaks, trimmed at the ends", () => {
    expect(write({ note: "  line one\n\tline two  " })).toMatchObject({
      ok: true,
      value: { note: "line one\n\tline two" },
    });
  });

  it("a note of exactly the limit is accepted", () => {
    expect(write({ note: "x".repeat(JOURNAL_LIMITS.noteChars) }).ok).toBe(true);
  });
});

describe("a journal read", () => {
  it("defaults to the caller's branch, twenty entries, no window", () => {
    expect(read({})).toEqual({
      ok: true,
      value: {
        scope: "branch",
        sinceMs: null,
        untilMs: null,
        status: null,
        kind: null,
        minScale: null,
        minUrgency: null,
        arc: null,
        project: null,
        file: null,
        taskId: null,
        who: null,
        team: null,
        role: null,
        text: null,
        runtime: false,
        history: false,
        limit: JOURNAL_LIMITS.defaultLimit,
        cursor: null,
      },
    });
  });

  it("withinMinutes counts back from now", () => {
    expect(read({ withinMinutes: 15 })).toMatchObject({ ok: true, value: { sinceMs: NOW - 15 * 60_000 } });
  });

  it("an ISO time and milliseconds both read as instants", () => {
    expect(read({ since: "2026-11-10T11:00:00Z", until: NOW })).toMatchObject({
      ok: true,
      value: { sinceMs: NOW - 3_600_000, untilMs: NOW },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["scope", { scope: "everything" }],
    ["status", { status: "done" }],
    ["limit", { limit: 0 }],
    ["limit", { limit: JOURNAL_LIMITS.maxLimit + 1 }],
    ["limit", { limit: 2.5 }],
    ["since", { since: `not a time ${MARKER}` }],
    ["since", { since: -5 }],
    ["until", { since: "2026-11-10T11:00:00Z", until: "2026-11-10T10:00:00Z" }],
    ["withinMinutes", { since: "2026-11-10T11:00:00Z", withinMinutes: 5 }],
    ["withinMinutes", { withinMinutes: JOURNAL_LIMITS.withinMinutesMax + 1 }],
    ["text", { text: "x".repeat(JOURNAL_LIMITS.textChars + 1) }],
    ["file", { file: `a\u0000${MARKER}` }],
    ["who", { who: `w\n${MARKER}` }],
    ["cursor", { cursor: MARKER }],
    ["cursor", { cursor: "zzzzzzzzzzzz.1" }],
    ["cursor", { cursor: "1.2.3" }],
    ["runtime", { runtime: `yes ${MARKER}` }],
    ["history", { history: 1 }],
  ])("a hostile %s is refused by name without repeating the value", (field, raw) => {
    const parsed = read(raw);
    expect(parsed).toMatchObject({ ok: false, field });
    expect(JSON.stringify(parsed)).not.toContain(MARKER);
  });

  it("a cursor round-trips", () => {
    const cursor = { at: NOW, id: 123_456 };
    expect(decodeJournalCursor(encodeJournalCursor(cursor))).toEqual(cursor);
    expect(read({ cursor: encodeJournalCursor(cursor) })).toMatchObject({ ok: true, value: { cursor } });
  });
});
