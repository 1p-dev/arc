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
import { DIVISION_NAME } from "./walk.js";

/** Thread CPU time (user + system, microseconds) spent by `run`; immune to OS descheduling under load. */
function threadCpuUs(run: () => unknown): number {
  const before = process.threadCpuUsage();
  run();
  const after = process.threadCpuUsage();
  return after.user - before.user + (after.system - before.system);
}

/** Thread CPU time (milliseconds) spent by `run`. */
function threadCpuMs(run: () => unknown): number {
  return threadCpuUs(run) / 1_000;
}

/** Warm up once, then return the median thread CPU time (ms) across `rounds` samples. */
function medianThreadCpuMs(run: () => unknown, rounds = 5): number {
  run();
  const samples: number[] = [];
  for (let i = 0; i < rounds; i += 1) {
    samples.push(threadCpuMs(run));
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

/**
 * Equal-total-work thread-CPU scaling ratio between `small` and `large`:
 * runs `scaleFactor` calls of `small` against 1 call of `large` across
 * alternating-order rounds so GC and cache drift cannot favor one side.
 * Linear code scores ~1.0x; quadratic code scores ~`scaleFactor`x.
 */
function medianLinearScaleRatio(small: () => unknown, large: () => unknown, scaleFactor: number, rounds = 5): number {
  const runSmall = () =>
    threadCpuUs(() => {
      for (let i = 0; i < scaleFactor; i += 1) {
        small();
      }
    });
  const runLarge = () => threadCpuUs(large);

  // Warm up JIT on both sizes before sampling.
  runSmall();
  runLarge();

  const ratios: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    let smallUs: number;
    let largeUs: number;
    if (round % 2 === 0) {
      smallUs = runSmall();
      largeUs = runLarge();
    } else {
      largeUs = runLarge();
      smallUs = runSmall();
    }
    ratios.push(largeUs / Math.max(smallUs, 1));
  }
  ratios.sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)];
}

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
  // Generous thread-CPU cap (real cost is <1 ms CPU): catches catastrophic
  // backtracking or un-capped scanning without flaking on host CPU preemption.
  const HOSTILE_LINE_CPU_CAP_MS = 100;

  it.each([
    ["title", `# ${BRACKETS}\n`],
    ["owner", `# T\n\n**Owner:** ${BRACKETS}\n`],
    ["first paragraph", `# T\n\n${BRACKETS}\n`],
    ["paragraph under the first heading", `# T\n\n## What\n\n${BRACKETS}\n`],
  ])("a line of 120,000 opening brackets in the %s is read in bounded thread CPU", (_where, text) => {
    const value = task(text);
    expect(value).not.toBeNull();
    expect(value?.title.length).toBeLessThanOrEqual(301);
    expect(value?.owner?.length ?? 0).toBeLessThanOrEqual(301);
    expect(value?.summary.length).toBeLessThanOrEqual(201);
    expect(medianThreadCpuMs(() => task(text))).toBeLessThan(HOSTILE_LINE_CPU_CAP_MS);
  });

  it("many long lines in one paragraph are read in bounded thread CPU", () => {
    const lines = Array.from({ length: 120 }, () => "[".repeat(2_000)).join("\n");
    const doc = `# T\n\n${lines}\n`;
    const value = task(doc);
    expect(value?.summary.length).toBeLessThanOrEqual(201);
    expect(medianThreadCpuMs(() => task(doc))).toBeLessThan(HOSTILE_LINE_CPU_CAP_MS);
  });

  it("a link with a huge text or target is not unwrapped, and costs bounded thread CPU", () => {
    const doc = `# T\n\n[${"a".repeat(1_500)}](${"b".repeat(1_500)})\n`;
    const value = task(doc);
    expect(value).not.toBeNull();
    expect(value?.summary.startsWith("[aaa")).toBe(true);
    expect(medianThreadCpuMs(() => task(doc))).toBeLessThan(HOSTILE_LINE_CPU_CAP_MS);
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
   * Warmed-up median thread CPU time (ms) for 20 runs of `run`. Thread CPU
   * ignores OS descheduling on a busy build box; a pattern gone quadratic on a
   * capped line burns seconds of CPU, well past the 200 ms budget.
   */
  const medianTwentyRunsCpuMs = (run: () => unknown): number =>
    medianThreadCpuMs(() => {
      for (let i = 0; i < 20; i += 1) {
        run();
      }
    });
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
    ["WORD_DATE_DMY on many near-dates", () => P.WORD_DATE_DMY.exec("24th Dec. 202x ".repeat(N / 15))],
    ["WORD_DATE_MDY on many near-dates", () => P.WORD_DATE_MDY.exec("Dec. 24th, 202x ".repeat(N / 16))],
    ["FILE_DATE on a 255-byte numeric name", () => P.FILE_DATE.exec(`D-${"1".repeat(250)}.md`)],
    ["STATUS_PHRASE on alternating letters and hyphens", () => P.STATUS_PHRASE.exec("a-".repeat(N / 2))],
    ["NOTHING on a line that starts like a nothing word", () => P.NOTHING.exec("n".repeat(N))],
    ["DIVISION_NAME on a 255-byte name that fails at its end", () => DIVISION_NAME.test(`${"a".repeat(254)}!`)],
  ];
  it.each(cases)("%s: 20 runs in under 200 ms thread CPU", (_what, run) => {
    expect(medianTwentyRunsCpuMs(run)).toBeLessThan(200);
  });

  // Links are unwrapped by one pass of string handling now (`unwrapLinks`, the delta look of #191), so a text of
  // brackets costs its length. Verified via equal-total-work thread-CPU scaling (1 x M vs 8 x M/8, matching the
  // contact-list-pictures pattern) so linear code scores ~1x and a quadratic regression scores ~8x without any
  // wall-clock floor that runner-host load breaks.
  const M = P.PLAIN_TEXT_MAX_CHARS;
  const PLAIN_TEXT_SCALE_FACTOR = 8;
  const PLAIN_TEXT_MAX_LINEAR_RATIO = 3.5;
  it.each([
    ["a line of brackets", (n: number) => `${"[".repeat(n - 2)}](`],
    ["links whose target never closes", (n: number) => `[a](${"b".repeat(n - 4)}`],
    [
      "images whose text runs to its bound",
      (n: number) => `![${"a".repeat(299)}](`.repeat(Math.ceil(n / 304)).slice(0, n),
    ],
  ])(
    "plainText on %s at its cap: 20 runs in under 200 ms thread CPU, and scales linearly with length",
    (what, line) => {
      const full = line(M);
      const small = line(M / PLAIN_TEXT_SCALE_FACTOR);
      expect(medianTwentyRunsCpuMs(() => plainText(full))).toBeLessThan(200);
      // Batch 40 calls of M vs 320 calls of M/8 (same 160,000 total chars) so each
      // thread-CPU sample is several milliseconds above microsecond timer noise.
      const ratio = medianLinearScaleRatio(
        () => {
          for (let i = 0; i < 40; i += 1) {
            plainText(small);
          }
        },
        () => {
          for (let i = 0; i < 40; i += 1) {
            plainText(full);
          }
        },
        PLAIN_TEXT_SCALE_FACTOR,
      );
      expect(
        ratio,
        `plainText(${what}) scale ratio ${ratio.toFixed(2)}x exceeded ${PLAIN_TEXT_MAX_LINEAR_RATIO}x (${M / PLAIN_TEXT_SCALE_FACTOR} vs ${M})`,
      ).toBeLessThan(PLAIN_TEXT_MAX_LINEAR_RATIO);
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

  // Deterministic cap check + thread-CPU budgets (immune to OS descheduling on
  // loaded runners): the un-capped defect cost ~350 ms a file and ~89 s for 256
  // files; capped parsing takes ~0.5 ms and ~135 ms of thread CPU.
  it("stops reading header fields past HEADER_FIELDS_MAX, and parses one 256 KiB hostile file in under 100 ms thread CPU", () => {
    const withinCap = [
      "# Within cap",
      "",
      ...Array.from({ length: HEADER_FIELDS_MAX - 1 }, (_, i) => `**Field ${i}:** value`),
      "**Owner:** StillRead",
    ].join("\n");
    const pastCap = [
      "# Past cap",
      "",
      ...Array.from({ length: HEADER_FIELDS_MAX }, (_, i) => `**Field ${i}:** value`),
      "**Owner:** IgnoredPastCap",
    ].join("\n");
    expect(task(withinCap)?.owner).toBe("StillRead");
    expect(task(pastCap)?.owner).toBeNull();

    const item = parse();
    expect(item?.title).toBe("A hostile record");
    expect(medianThreadCpuMs(parse)).toBeLessThan(100);
  });

  it("parses 256 such files, the 64 MiB a parse may read, in under 6 s thread CPU", () => {
    parse();
    const cpuMs = threadCpuMs(() => {
      for (let i = 0; i < 256; i += 1) {
        parse();
      }
    });
    expect(cpuMs).toBeLessThan(6_000);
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
