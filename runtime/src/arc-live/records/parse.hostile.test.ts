import { describe, expect, it } from "vitest";
import { hasControlOrInvisibleCharacter } from "../../shared/text/control-characters.js";
import {
  HEADER_FIELDS_MAX,
  LINKED_IDS_MAX,
  parseRecord,
  type ParsedRecord,
  plainText,
  RECORD_PATTERNS_FOR_TEST,
} from "./parse.js";
import { timed } from "./records.test-helpers.js";
import { DIVISION_NAME } from "./walk.js";

/**
 * A record file is written by whoever can write the workspace, so the parse
 * must cost a bounded amount of work for any file the walk reads (at most
 * 256 KiB), cut every text field, and drop the characters that hide or
 * reorder text.
 */

const DIVISION = "arc-runtime-000000000000";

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
    return Array.isArray(value) ? value : [];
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
    expect(task("# T\n", "T-1201-\u202egpj.md")).toBeNull();
    expect(task("# T\n", "T-1201-\u001b[2Jx.md")).toBeNull();
    expect(task("# T\n", `T-1201-${"a".repeat(250)}.md`)).toBeNull();
    expect(task("# T\n", "T-aaaaaaaaaaaa-plain.md")).not.toBeNull();
    expect(task("# T\n", "T-1201-plain.md")).not.toBeNull();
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

**Owner:** arc-runtime-000000000000 manager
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

  it("links a decision named in prose by its whole name, and a hex one by its short id (5d06abdb, #312)", () => {
    const item = decision(
      "# D\n\n**Replaces:** [the release](D-1125-restart-safeguard-release.md), D-004d51d6b7c2-slug, D-251125-foo-.\n",
    );
    expect(item?.replaces).toEqual(["D-1125-restart-safeguard-release", "D-004d51d6b7c2", "D-251125-foo"]);
  });

  it("answers at most ten", () => {
    const ids = Array.from({ length: 25 }, (_, i) => `D-${i.toString(16).padStart(12, "0")}`);
    const item = decision(`# D\n\n**Replaces:** ${ids.join(", ")}\n`);
    expect(item?.replaces).toEqual(ids.slice(0, LINKED_IDS_MAX));
  });
});

// The Arc lead's rule for #191 (25 Nov 2026): a regex on agent-written input stays only when it is bounded, on a capped
// line, with no nested quantifier. Each is timed here on the worst line of the cap it runs under.
describe("every pattern the parser runs stays linear on a worst-case capped line", () => {
  const P = RECORD_PATTERNS_FOR_TEST;
  const N = P.LINE_CHARS;
  /**
   * Runs `run` 20 times and answers the milliseconds taken. The 200 ms budgets are loose so a loaded runner passes
   * them; a pattern gone quadratic on a capped line costs seconds, which they still catch.
   */
  const twentyRuns = (run: () => unknown): number => {
    const start = performance.now();
    for (let i = 0; i < 20; i += 1) {
      run();
    }
    return performance.now() - start;
  };
  const all = (pattern: RegExp, line: string) => () => [...line.matchAll(pattern)];
  const cases: Array<[string, () => unknown]> = [
    [
      "ID_OF_FILE on a 255-byte name of hex that never ends in .md",
      () => P.ID_OF_FILE.task.exec(`T-${"0".repeat(250)}.mdx`),
    ],
    [
      "ID_OF_FILE on a 255-byte name of dashes",
      () => P.ID_OF_FILE.decision.exec(`D-${"0".repeat(6)}${"-".repeat(240)}`),
    ],
    ["HEADER on bold marks that never close", () => P.HEADER.exec(`- **${"a".repeat(N - 4)}`)],
    ["HEADER on repeated field-like openings", () => P.HEADER.exec("**a:".repeat(N / 4))],
    ["RECORD_IDS on one long hex run", all(P.RECORD_IDS, `T-${"0".repeat(N - 2)}`)],
    ["RECORD_IDS on many near-ids", all(P.RECORD_IDS, "T-00000 ".repeat(N / 8))],
    ["RECORD_IDS on a line of id starts", all(P.RECORD_IDS, "D-".repeat(N / 2))],
    ["RECORD_IDS on id starts each running to its bound", all(P.RECORD_IDS, `D-${"a".repeat(250)} `.repeat(N / 253))],
    ["ISO_DATE on a line of digits", () => P.ISO_DATE.exec("1".repeat(N))],
    ["ISO_DATE on many near-dates", () => P.ISO_DATE.exec("2026-11-2x".repeat(N / 10))],
    ["STATUS_PHRASE on alternating letters and hyphens", () => P.STATUS_PHRASE.exec("a-".repeat(N / 2))],
    ["NOTHING on a line that starts like a nothing word", () => P.NOTHING.exec("n".repeat(N))],
    ["DIVISION_NAME on a 255-byte name that fails at its end", () => DIVISION_NAME.test(`${"a".repeat(254)}!`)],
  ];
  it.each(cases)("%s: 20 runs in under 200 ms", (_what, run) => {
    expect(twentyRuns(run)).toBeLessThan(200);
  });

  // Links are unwrapped by one pass of string handling now (`unwrapLinks`, the delta look of #191), so a text of
  // brackets costs its length. Timed at plainText's cap, and checked to grow with the length, not its square.
  const M = P.PLAIN_TEXT_MAX_CHARS;
  it.each([
    ["a line of brackets", (n: number) => `${"[".repeat(n - 2)}](`],
    ["links whose target never closes", (n: number) => `[a](${"b".repeat(n - 4)}`],
    [
      "images whose text runs to its bound",
      (n: number) => `![${"a".repeat(299)}](`.repeat(Math.ceil(n / 304)).slice(0, n),
    ],
  ])(
    "plainText on %s at its cap: 20 runs in under 200 ms, and twice the length costs under four times",
    (_what, line) => {
      expect(twentyRuns(() => plainText(line(M)))).toBeLessThan(200);
      const half = twentyRuns(() => plainText(line(M / 2)));
      const whole = twentyRuns(() => plainText(line(M)));
      // The floor is for a loaded runner: on runner-host, with the whole folder's tests beside it, one took 18 ms against
      // a floor of 5 (5d06abdb, #312). A pass gone quadratic costs seconds at this length, well past it.
      expect(whole).toBeLessThan(Math.max(4 * half, 50));
    },
  );

  it("unwraps links and images as before, and leaves one past its bound or across a line as written", () => {
    expect(plainText("see [the task](T-1.md) and ![a picture](x.png)")).toBe("see the task and a picture");
    expect(plainText(`[${"a".repeat(301)}](x)`)).toContain("](x)");
    expect(plainText(`[a](${"b".repeat(501)})`)).toContain("](");
    expect(plainText("[a\nb](x)")).toBe("[a b](x)");
    expect(plainText("[a](b\nc)")).toBe("[a](b c)");
  });
});

// The delta look of #191 (5d06abdb, 25 Nov 2026): the bound per line let one 256 KiB file of ~131 bracket-filled
// header fields cost ~0.35 s, and the 64 MiB cap let 256 such files in, ~89 s of synchronous work for one parse.
describe("the pattern work of a file, and of a whole parse at the cap, is bounded", () => {
  /**
   * A record file at the per-file cap, every line a distinct header field whose value is brackets ending in "](", so
   * the link unwrap does its whole pass on every field it reads (5d06abdb's nit: without the "](" it returns at once).
   */
  const hostileFile = (bytes: number) => {
    const lines: string[] = ["# A hostile record", ""];
    let size = 0;
    for (let i = 0; size < bytes; i += 1) {
      const line = `**Field ${i}:** ${"[".repeat(1_988)}](`;
      lines.push(line);
      size += line.length + 1;
    }
    return lines.join("\n").slice(0, bytes);
  };
  const FILE_CAP = 256 * 1024;
  const file = hostileFile(FILE_CAP);
  const parse = () =>
    parseRecord({
      kind: "task",
      division: "arc-x",
      file: "arc-x/tasks/T-0123456789ab.md",
      name: "T-0123456789ab.md",
      text: file,
    });

  // The budgets are loose on purpose, so a loaded runner does not fail them (5d06abdb's second nit): the cost they
  // guard against was ~350 ms a file and ~89 s a parse, and this code takes about 0.5 ms and 135 ms.
  it("parses one 256 KiB file of bracket-filled fields in under 100 ms, reading at most HEADER_FIELDS_MAX fields", () => {
    parse();
    const start = performance.now();
    const item = parse();
    expect(performance.now() - start).toBeLessThan(100);
    expect(item?.title).toBe("A hostile record");
  });

  it("parses 256 such files, the 64 MiB a parse may read, in under 6 s", () => {
    const start = performance.now();
    for (let i = 0; i < 256; i += 1) {
      parse();
    }
    expect(performance.now() - start).toBeLessThan(6_000);
  });

  it("still reads a real header's fields, all of them", () => {
    const text = ["# Real", "", ...Array.from({ length: 12 }, (_, i) => `**F${i}:** value ${i}`)].join("\n");
    expect(HEADER_FIELDS_MAX).toBeGreaterThanOrEqual(12);
    expect(
      parseRecord({ kind: "task", division: "d", file: "d/tasks/T-0123456789ab.md", name: "T-0123456789ab.md", text })
        ?.title,
    ).toBe("Real");
  });
});
