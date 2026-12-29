import { afterEach, describe, expect, it, vi } from "vitest";
import { byDateThenId } from "./order.js";
import { parseRecord, RECORD_SUMMARY_CHARS, recordIdOfFile } from "./parse.js";

const DIVISION = "arc-runtime-000000000000";

// Shaped as the plan repo's files are (23 Nov 2026).
const TASK = `# Give the "Response interrupted" notice its time

**Owner:** arc-runtime-000000000000 manager
**Status:** active (queued behind T-4e8a2c6d9b15)
**Imported from:** private-repo 1p/tasks/response-interrupted-entry-time.md @ 0025ef99

**Raised:** 2026-11-11, by Arc's smoke check on the dev host; widened by Frank the same day.

**Part of:** [T-6a4f7e1c4a04](T-6a4f7e1c4a04-organization-view.md)
**Waits on:** [the signing keys](T-229a59f1e3e7-rename-player-one-sidekick-signing.md), and the first signed release.
**Replaced by:** [the newer task](T-ee68f7dd8e27-newer.md)

Arc's smoke check found that the **notice** carries no [time](../plans/x.md), so a reader cannot tell when a reply was cut off.
A second line of the same paragraph.

The second paragraph is not the summary.

## Done when
- **Owner:** somebody else, under a heading, never read
`;

const DECISION = `# Phase 2 makes the minimal base-prompt mode real

**Date:** not recorded
**Decided by:** Player One's session, while building
**Imported from:** private-repo 1p/plans/progressive-context/decisions/general.md @ 0025ef99

- **Date:** 2026-04-02
- **Decided by:** someone else
- **Replaces:** [the old one](D-80922d5ce447-custom-mode.md) (April 2026)

The prompt hook was to build a compact base whenever the mode is \`minimal\`.
`;

const QUESTION = `# Does the list show compactions that failed?

**Date:** 2026-11-12, by Player One's session, while planning
**Decided by:** answered under Responses below; Frank
**Answered, not yet resolved:** the question was answered but the plan was not yet brought in line.

- **Decides:** Frank

The list of past compactions reads the session's report list.
`;

const REF_DEC_28 = Date.UTC(2026, 11, 28, 12, 0, 0);

function task(text: string, name = "T-fdded4e5b3bb-response-interrupted.md", now?: number) {
  return parseRecord({ kind: "task", division: DIVISION, file: `${DIVISION}/tasks/${name}`, name, text, now });
}

function decision(text: string, name = "D-004d51d6b7c2-phase-2.md", now?: number) {
  return parseRecord({ kind: "decision", division: DIVISION, file: `${DIVISION}/decisions/${name}`, name, text, now });
}

describe("parseRecord: a task's header lines", () => {
  it("reads the id, title, status, owner, date, links and the first body paragraph", () => {
    expect(task(TASK)).toEqual({
      id: "T-fdded4e5b3bb",
      kind: "task",
      title: 'Give the "Response interrupted" notice its time',
      status: "active",
      owner: "arc-runtime-000000000000 manager",
      division: DIVISION,
      date: "2026-11-11",
      summary:
        "Arc's smoke check found that the notice carries no time, so a reader cannot tell when a reply was cut off. A second line of the same paragraph.",
      file: `${DIVISION}/tasks/T-fdded4e5b3bb-response-interrupted.md`,
      partOf: "T-6a4f7e1c4a04",
      waitsOn: "the signing keys, and the first signed release.",
      replacedBy: ["T-ee68f7dd8e27"],
    });
  });

  it("leaves a missing header a missing field, never a failure", () => {
    expect(task("Just some text, no title.\n")).toEqual({
      id: "T-fdded4e5b3bb",
      kind: "task",
      title: "T-fdded4e5b3bb",
      status: null,
      owner: null,
      division: DIVISION,
      date: null,
      summary: "Just some text, no title.",
      file: `${DIVISION}/tasks/T-fdded4e5b3bb-response-interrupted.md`,
    });
    expect(task("")?.summary).toBe("");
  });

  it("leaves out a Waits on that says nothing", () => {
    expect(task("# T\n\n**Waits on:** nothing.\n**Blocked by:** none\n")).not.toHaveProperty("waitsOn");
    expect(task("# T\n\n**Blocked by:** none\n")).not.toHaveProperty("blockedBy");
  });

  it("cuts a long summary near the cap, at a word", () => {
    const summary = task(`# T\n\n${"word ".repeat(200)}\n`)?.summary ?? "";
    expect(summary.length).toBeLessThanOrEqual(RECORD_SUMMARY_CHARS + 1);
    expect(summary.endsWith("word…")).toBe(true);
  });

  it("reads a date-prefixed task file and links date-prefixed task ids in its header", () => {
    const item = task(
      "# Fix confirm-places mock\n\n**Status:** open\n**Part of:** [parent](T-1201-parent-task.md)\n**Replaced by:** T-261201-followup\n\nMock is missing an export.\n",
      "T-1201-confirm-places-test-mock-missing-store-export.md",
      REF_DEC_28,
    );
    expect(item).toEqual({
      id: "T-1201-confirm-places-test-mock-missing-store-export",
      kind: "task",
      title: "Fix confirm-places mock",
      status: "open",
      owner: null,
      division: DIVISION,
      date: "2026-12-01",
      summary: "Mock is missing an export.",
      file: `${DIVISION}/tasks/T-1201-confirm-places-test-mock-missing-store-export.md`,
      partOf: "T-1201-parent-task",
      replacedBy: ["T-261201-followup"],
    });
  });
});

describe("parseRecord: a decision's header lines", () => {
  it("reads the first Date and Decided by, and a Replaces link, as decided", () => {
    expect(decision(DECISION)).toEqual({
      id: "D-004d51d6b7c2",
      kind: "decision",
      title: "Phase 2 makes the minimal base-prompt mode real",
      status: "decided",
      owner: "Player One's session, while building",
      division: DIVISION,
      date: null,
      summary: "The prompt hook was to build a compact base whenever the mode is minimal.",
      file: `${DIVISION}/decisions/D-004d51d6b7c2-phase-2.md`,
      replaces: ["D-80922d5ce447"],
    });
  });

  it("reads a question still to be resolved as open, with its date", () => {
    const item = decision(QUESTION, "D-0a1b2c3d4e5f-question.md");
    expect(item?.status).toBe("open");
    expect(item?.date).toBe("2026-11-12");
    expect(item?.summary).toBe("The list of past compactions reads the session's report list.");
  });
});

describe("recordIdOfFile", () => {
  it.each([
    ["task", "T-38349ddb27c2-gateway-read.md", "T-38349ddb27c2"],
    ["task", "T-38349ddb27c2.md", "T-38349ddb27c2"],
    ["task", "T-123456789012-x.md", "T-123456789012"],
    ["task", "T-123456.md", "T-123456"],
    // Date-prefixed tasks take their whole name so tasks of one day keep apart (T-cb16c5204132).
    [
      "task",
      "T-1201-confirm-places-test-mock-missing-store-export.md",
      "T-1201-confirm-places-test-mock-missing-store-export",
    ],
    ["task", "T-261201-one.md", "T-261201-one"],
    ["task", "T-20261201-one.md", "T-20261201-one"],
    ["task", "T-2026-12-01-one.md", "T-2026-12-01-one"],
    ["task", "T-1201.md", null],
    ["task", "T-1201-.md", null],
    ["task", "T-123-short.md", null],
    ["task", "T-12345-odd.md", null],
    ["task", "T-not-an-id.md", null],
    ["task", "T-1201-a b.md", null],
    ["task", "T-1201-a/b.md", null],
    ["task", "T-1201-a\\b.md", null],
    ["task", "T-1201-x.md.bak", null],
    ["task", "D-38349ddb27c2-a-decision.md", null],
    ["task", "T-38349ddb27c2-x.md.bak", null],
    ["task", "TASKS.md", null],
    ["decision", "D-004d51d6b7c2-x.md", "D-004d51d6b7c2"],
    // Any D-*.md is a decision since 25 Nov 2026; one with no hex id is named by its whole name.
    ["decision", "D-XYZ-not-hex.md", "D-XYZ-not-hex"],
    ["decision", "D-004d51d6b7c2-x.md.bak", null],
    // A date where a hex id would be takes the whole name, so decisions of one day keep apart (5d06abdb, #312).
    ["decision", "D-251125-the-restart.md", "D-251125-the-restart"],
    ["decision", "D-20261125-x.md", "D-20261125-x"],
    // Twelve digits is the length of the ids Arc writes, and is one.
    ["decision", "D-123456789012-x.md", "D-123456789012"],
  ] as const)("%s %s is %s", (kind, name, id) => {
    expect(recordIdOfFile(kind, name)).toBe(id);
  });
});

describe("date parsing: word dates and file-name days", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["24 Dec 2026, 18:10 UTC", "2026-12-24"],
    ["7 December 2026, 18:12 UTC", "2026-12-07"],
    ["Sat 26 Dec 2026, 01:40 UTC", "2026-12-26"],
    ["Dec 24, 2026", "2026-12-24"],
    ["24th Sept. 2026", "2026-09-24"],
    ["30 Feb 2026", null],
  ])("reads word date %s as %s", (dateLine, expected) => {
    expect(decision(`# D\n\n**Date:** ${dateLine}\n`)?.date).toBe(expected);
    expect(task(`# T\n\n**Raised:** ${dateLine}\n`)?.date).toBe(expected);
  });

  it("keeps a readable date line winning over the file name", () => {
    expect(decision("# D\n\n**Date:** 2026-12-24\n", "D-1228-newer-name.md", REF_DEC_28)?.date).toBe("2026-12-24");
    expect(decision("# D\n\n**Date:** 24 Dec 2026, 18:10 UTC\n", "D-1228-newer-name.md", REF_DEC_28)?.date).toBe(
      "2026-12-24",
    );
  });

  it("reads MMDD, letter-suffixed, 6-digit and 8-digit file-name days, and handles the new-year boundary", () => {
    const jan2 = Date.UTC(2027, 0, 2, 12, 0, 0);
    const dec31LateUtc = Date.UTC(2026, 11, 31, 23, 30, 0); // already 1 January an hour east of UTC
    const dec29NextYear = Date.UTC(2027, 11, 29, 12, 0, 0);

    // Dec 2026 record stays 2026-12-28 in Dec 2026 and in Jan 2027 (never jumps to Dec 2027).
    expect(decision("# D\n", "D-1228-latest.md", REF_DEC_28)?.date).toBe("2026-12-28");
    expect(decision("# D\n", "D-1228-latest.md", jan2)?.date).toBe("2026-12-28");
    expect(decision("# D\n\n**Date:** not recorded\n", "D-1216c-letter.md", jan2)?.date).toBe("2026-12-16");
    expect(decision("# D\n", "D-1228-latest.md", dec29NextYear)?.date).toBe("2027-12-28");

    // January 2027 record stays 2027-01-01 (never lands in 2026), including in the last half hour of the year in UTC.
    expect(decision("# D\n", "D-0101-new-year.md", jan2)?.date).toBe("2027-01-01");
    expect(decision("# D\n", "D-0101-new-year.md", dec31LateUtc)?.date).toBe("2027-01-01");
    expect(decision("# D\n", "D-1231-eve.md", dec31LateUtc)?.date).toBe("2026-12-31");

    // 6-digit, 8-digit, ISO file names, MMDD followed by -MM-DD- slug, and leap days.
    expect(decision("# D\n", "D-251125-six.md", jan2)?.date).toBe("2025-11-25");
    expect(decision("# D\n", "D-20261228-eight.md", jan2)?.date).toBe("2026-12-28");
    expect(task("# T\n", "T-2026-12-01-iso.md", jan2)?.date).toBe("2026-12-01");
    expect(task("# T\n", "T-261228-six.md", jan2)?.date).toBe("2026-12-28");
    expect(decision("# D\n", "D-1215-01-02-rollout.md", REF_DEC_28)?.date).toBe("2026-12-15");
    expect(task("# T\n", "T-1201-02-03-steps.md", REF_DEC_28)?.date).toBe("2026-12-01");
    expect(decision("# D\n", "D-0229-leap.md", REF_DEC_28)?.date).toBeNull();
    expect(decision("# D\n", "D-0229-leap.md", Date.UTC(2028, 2, 1))?.date).toBe("2028-02-29");
  });

  it("anchors year-less file names to file mtime even when the clock is in a later year", () => {
    vi.useFakeTimers();
    const parseWithMtime = (name: string) =>
      parseRecord({
        kind: "decision",
        division: DIVISION,
        file: `${DIVISION}/decisions/${name}`,
        name,
        text: "# D\n",
        stats: { mtimeMs: REF_DEC_28 },
      })?.date;

    for (const clock of [
      Date.UTC(2027, 0, 15, 12, 0, 0),
      Date.UTC(2027, 10, 20, 12, 0, 0),
      Date.UTC(2027, 11, 29, 12, 0, 0),
    ]) {
      vi.setSystemTime(clock);
      expect(parseWithMtime("D-1228-latest.md"), String(clock)).toBe("2026-12-28");
      expect(parseWithMtime("D-0105-early.md"), String(clock)).toBe("2026-01-05");
      expect(parseWithMtime("D-1115-fall.md"), String(clock)).toBe("2026-11-15");
    }
  });

  it("rejects impossible, future, non-20xx and hex-id file names, and sorts newly dated records ahead of older ones with undated last", () => {
    for (const bad of [
      "D-9999-bad.md",
      "D-0230-bad.md",
      "D-1301-bad.md",
      "D-0010-bad.md",
      "D-99991231-far-future.md",
      "D-991231-far-future.md",
      "D-2099-12-31-far-future.md",
      "D-2027-01-02-too-far-ahead.md",
      "D-270102-six-future.md",
      "D-20270102-eight-future.md",
      "D-1999-12-31-old.md",
      "D-123456789012-twelve-digits.md",
      "D-20261228abcd-twelve-hex.md",
      "D-1228ab-six-hex.md",
    ]) {
      expect(decision("# D\n", bad, REF_DEC_28)?.date, bad).toBeNull();
    }
    expect(task("# T\n", "T-1a2b3c4d5e6f-hex.md", REF_DEC_28)?.date).toBeNull();
    expect(task("# T\n", "T-123456789012-digits.md", REF_DEC_28)?.date).toBeNull();

    const rows = [
      decision("# Future 8-digit\n", "D-99991231-far-future.md", REF_DEC_28)!,
      decision("# Future 6-digit\n", "D-991231-far-future.md", REF_DEC_28)!,
      decision("# Undated\n\n**Date:** not recorded\n", "D-0a1b2c3d4e5f-undated.md", REF_DEC_28)!,
      decision("# Older ISO\n\n**Date:** 2026-12-24\n", "D-111111111111-older.md", REF_DEC_28)!,
      decision("# Word date\n\n**Date:** 26 Dec 2026, 01:40 UTC\n", "D-222222222222-words.md", REF_DEC_28)!,
      decision("# Name date\n", "D-1228-newest.md", REF_DEC_28)!,
    ].toSorted(byDateThenId);
    expect(rows.map((r) => [r.title, r.date])).toEqual([
      ["Name date", "2026-12-28"],
      ["Word date", "2026-12-26"],
      ["Older ISO", "2026-12-24"],
      ["Undated", null],
      ["Future 6-digit", null],
      ["Future 8-digit", null],
    ]);
  });
});
