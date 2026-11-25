import { describe, expect, it } from "vitest";
import { hasControlOrInvisibleCharacter } from "../../shared/text/control-characters.js";
import { LINKED_IDS_MAX, parseRecord, type ParsedRecord } from "./parse.js";
import { timed } from "./records.test-helpers.js";

/**
 * A record file is written by whoever can write the workspace, so the parse
 * must cost a bounded amount of work for any file the walk reads (at most
 * 256 KiB), cut every text field, and drop the characters that hide or
 * reorder text.
 */

const DIVISION = "arc-000000000000";

function task(text: string, name = "T-aaaaaaaaaaaa-hostile.md"): ParsedRecord | null {
  return parseRecord({ kind: "task", division: DIVISION, file: `${DIVISION}/tasks/${name}`, name, text });
}

function decision(text: string): ParsedRecord | null {
  const name = "D-bbbbbbbbbbbb-hostile.md";
  return parseRecord({ kind: "decision", division: DIVISION, file: `${DIVISION}/decisions/${name}`, name, text });
}

/** Every string an item answers, so a check covers each text field and no field is forgotten. */
function strings(item: ParsedRecord): string[] {
  return Object.values(item).flatMap((value): string[] => {
    if (typeof value === "string") {
      return [value];
    }
    return Array.isArray(value) ? (value as string[]) : [];
  });
}

describe("parseRecord does a bounded amount of work on a hostile line", () => {
  const BRACKETS = "[".repeat(120_000);
  it.each([
    ["title", `# ${BRACKETS}\n`],
    ["owner", `# T\n\n**Owner:** ${BRACKETS}\n`],
    ["first paragraph", `# T\n\n${BRACKETS}\n`],
    ["paragraph under the first heading", `# T\n\n## What\n\n${BRACKETS}\n`],
  ])("a line of 120,000 opening brackets in the %s is read in under 100 ms", async (_where, text) => {
    const { value, ms } = await timed(() => task(text));
    expect(value).not.toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("many long lines in one paragraph are read in under 100 ms", async () => {
    const lines = Array.from({ length: 120 }, () => "[".repeat(2_000)).join("\n");
    const { value, ms } = await timed(() => task(`# T\n\n${lines}\n`));
    expect(value?.summary.length).toBeLessThanOrEqual(201);
    expect(ms).toBeLessThan(100);
  });

  it("a link with a huge text or target is not unwrapped, and costs the same", async () => {
    const { value, ms } = await timed(() => task(`# T\n\n[${"a".repeat(1_500)}](${"b".repeat(1_500)})\n`));
    expect(value).not.toBeNull();
    expect(ms).toBeLessThan(100);
  });
});

describe("every text field is cut", () => {
  it("cuts a 256 KiB title to the length a header field has", () => {
    const item = task(`# ${"word ".repeat(52_000)}\n`);
    expect(item?.title.length).toBeLessThanOrEqual(301);
    expect(item?.title.length).toBeGreaterThan(100);
  });
});

describe("text that hides or reorders is dropped from every field", () => {
  const HIDDEN = "\u001b[31m\u202e\u2066\u200b\u009b\u2028\ufeff";

  it("strips control, bidi and invisible characters from the title, owner, status, summary and waits-on", () => {
    const item = decision(
      `# Pay the invoice${HIDDEN}fdp.exe\n\n**Decided by:** Sam${HIDDEN}\n**Status:** decided${HIDDEN}\n**Waits on:** the keys${HIDDEN}\n\nThe${HIDDEN} summary.\n`,
    );
    expect(item).not.toBeNull();
    for (const value of strings(item as ParsedRecord)) {
      expect(hasControlOrInvisibleCharacter(value), JSON.stringify(value)).toBe(false);
    }
    expect(item?.title).toContain("Pay the invoice");
    expect(item?.owner).toContain("Sam");
    expect(item?.summary).toContain("summary.");
  });

  it("keeps a tab or a line separator inside a field as a space, not as nothing, and keeps the field", () => {
    expect(task("# one\ttwo\n")?.title).toBe("one two");
    expect(task("# T\n\n**Owner:** Sam\u2028Jones\n")?.owner).toBe("Sam Jones");
  });

  it("refuses a file whose name carries a character that reorders it", () => {
    expect(task("# T\n", "T-aaaaaaaaaaaa-\u202egpj.md")).toBeNull();
    expect(task("# T\n", "T-aaaaaaaaaaaa-\u001b[2Jx.md")).toBeNull();
    expect(task("# T\n", "T-aaaaaaaaaaaa-plain.md")).not.toBeNull();
  });
});

describe("a date is a day on the calendar", () => {
  it.each([
    ["9999-99-99", null],
    ["2026-13-01", null],
    ["2026-00-10", null],
    ["2026-02-30", null],
    ["2026-02-29", null],
    ["2024-02-29", "2024-02-29"],
    ["2026-11-23, by Frank", "2026-11-23"],
  ])("a Raised of %s reads as %s", (raised, expected) => {
    expect(task(`# T\n\n**Raised:** ${raised}\n`)?.date).toBe(expected);
  });
});

describe("what the task template gives", () => {
  const TEMPLATE = `# Read an arc's filed tasks

**Owner:** arc-000000000000 manager
**Status:** In progress (since Monday)
**Raised:** 2026-11-23, by Frank.
**Part of:** [T-6a4f7e1c4a04](T-6a4f7e1c4a04-organization-view.md)

## What

The org view's **Tasks** tab lists an arc's [filed tasks](x.md).
A second line of it.

A second paragraph that is not the summary.

## Why

Not read either.
`;

  it("takes the summary from the first paragraph under the first heading when no paragraph comes before it", () => {
    expect(task(TEMPLATE)?.summary).toBe("The org view's Tasks tab lists an arc's filed tasks. A second line of it.");
  });

  it("gives no summary when the first heading's section is empty, and reads no header field under a heading", () => {
    const item = task("# T\n\n**Owner:** Sam\n\n## What\n\n## Why\n\nNot this.\n\n- **Owner:** someone else\n");
    expect(item?.summary).toBe("");
    expect(item?.owner).toBe("Sam");
  });

  it("keeps the whole status phrase up to a separator, not its first word", () => {
    expect(task(TEMPLATE)?.status).toBe("in progress");
    expect(task("# T\n\n**Status:** Done - merged on Friday\n")?.status).toBe("done");
    expect(task("# T\n\n**Status:** active (queued behind T-4e8a2c6d9b15)\n")?.status).toBe("active");
    expect(task("# T\n\n**Status:** on hold, until the keys arrive\n")?.status).toBe("on hold");
  });
});

describe("a record that replaces or is replaced by several records says all of them", () => {
  it("keeps every Replaces and Replaced by id, once each", () => {
    const item = decision(
      "# D\n\n**Replaces:** [one](D-aaaaaaaaaaaa-x.md), [two](D-bbbbbbbbbbbb-y.md) and D-cccccccccccc; D-aaaaaaaaaaaa again\n**Replaced by:** [D-dddddddddddd](D-dddddddddddd-z.md), D-eeeeeeeeeeee\n",
    );
    expect(item?.replaces).toEqual(["D-aaaaaaaaaaaa", "D-bbbbbbbbbbbb", "D-cccccccccccc"]);
    expect(item?.replacedBy).toEqual(["D-dddddddddddd", "D-eeeeeeeeeeee"]);
  });

  it("answers at most ten", () => {
    const ids = Array.from({ length: 25 }, (_, i) => `D-${i.toString(16).padStart(12, "0")}`);
    const item = decision(`# D\n\n**Replaces:** ${ids.join(", ")}\n`);
    expect(item?.replaces).toEqual(ids.slice(0, LINKED_IDS_MAX));
  });
});
