import { describe, expect, it } from "vitest";
import { parseRecord, RECORD_SUMMARY_CHARS, recordIdOfFile } from "./parse.js";

const DIVISION = "arc-runtime-000000000000";

// Shaped as the arc-arc record repo's files are (23 Nov 2026).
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

function task(text: string, name = "T-fdded4e5b3bb-response-interrupted.md") {
  return parseRecord({ kind: "task", division: DIVISION, file: `${DIVISION}/tasks/${name}`, name, text });
}

function decision(text: string, name = "D-004d51d6b7c2-phase-2.md") {
  return parseRecord({ kind: "decision", division: DIVISION, file: `${DIVISION}/decisions/${name}`, name, text });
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
    );
    expect(item).toEqual({
      id: "T-1201-confirm-places-test-mock-missing-store-export",
      kind: "task",
      title: "Fix confirm-places mock",
      status: "open",
      owner: null,
      division: DIVISION,
      date: null,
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
