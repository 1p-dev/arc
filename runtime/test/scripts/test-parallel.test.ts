import { describe, expect, it } from "vitest";
import {
  parseCompletedTestFileLines,
  parseMemoryTraceSummaryLines,
  parseMemoryValueKb,
} from "../../scripts/test-parallel-memory.mjs";
import {
  appendCapturedOutput,
  formatSubLanePlanLine,
  hasFatalTestRunOutput,
  resolveDefaultWorkerBudget,
  resolveMaxWorkersForRun,
  resolveTestRunExitCode,
} from "../../scripts/test-parallel-utils.mjs";

describe("scripts/test-parallel fatal output guard", () => {
  it("fails a zero exit when V8 reports an out-of-memory fatal", () => {
    const output = [
      "FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory",
      "node::OOMErrorHandler(char const*, v8::OOMDetails const&)",
      "[test-parallel] done unit-fast code=0 elapsed=210.9s",
    ].join("\n");

    expect(hasFatalTestRunOutput(output)).toBe(true);
    expect(resolveTestRunExitCode({ code: 0, signal: null, output })).toBe(1);
  });

  it("keeps a clean zero exit green", () => {
    expect(
      resolveTestRunExitCode({
        code: 0,
        signal: null,
        output: "Test Files  3 passed (3)",
      }),
    ).toBe(0);
  });

  it("preserves explicit non-zero exits", () => {
    expect(resolveTestRunExitCode({ code: 2, signal: null, output: "" })).toBe(2);
  });

  it("fails even when the fatal line scrolls out of the retained tail", () => {
    const fatalLine = "FATAL ERROR: Ineffective mark-compacts near heap limit";
    const output = appendCapturedOutput(fatalLine, "x".repeat(250_000), 200_000);

    expect(hasFatalTestRunOutput(output)).toBe(false);
    expect(resolveTestRunExitCode({ code: 0, signal: null, output, fatalSeen: true })).toBe(1);
  });

  it("keeps only the tail of captured output", () => {
    const output = appendCapturedOutput("", "abc", 5);
    expect(appendCapturedOutput(output, "defg", 5)).toBe("cdefg");
  });
});

describe("scripts/test-parallel memory trace parsing", () => {
  it("extracts completed test file lines from colored Vitest output", () => {
    const output = [
      "\u001B[32m✓\u001B[39m src/config/doc-baseline.test.ts \u001B[2m(\u001B[22m\u001B[2m8 tests\u001B[22m\u001B[2m)\u001B[22m\u001B[33m 46424\u001B[2mms\u001B[22m\u001B[39m",
      " \u001B[32m✓\u001B[39m src/infra/restart.test.ts (5 tests) 4.2s",
    ].join("\n");

    expect(parseCompletedTestFileLines(output)).toEqual([
      {
        file: "src/config/doc-baseline.test.ts",
        durationMs: 46_424,
      },
      {
        file: "src/infra/restart.test.ts",
        durationMs: 4_200,
      },
    ]);
  });

  it("ignores non-file summary lines", () => {
    expect(
      parseCompletedTestFileLines(
        [
          " Test Files  2 passed (2)",
          "      Tests  30 passed (30)",
          "[test-parallel] done unit code=0 elapsed=68.8s",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("parses memory trace summary lines and hotspot deltas", () => {
    const summaries = parseMemoryTraceSummaryLines(
      [
        "2026-03-20T04:32:18.7721466Z [test-parallel][mem] summary unit-fast files=360 peak=13.22GiB totalDelta=6.69GiB peakAt=poll top=src/config/schema.help.quality.test.ts:1.06GiB, src/infra/update-runner.test.ts:+463.6MiB",
      ].join("\n"),
    );

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toEqual({
      lane: "unit-fast",
      files: 360,
      peakRssKb: parseMemoryValueKb("13.22GiB"),
      totalDeltaKb: parseMemoryValueKb("6.69GiB"),
      peakAt: "poll",
      top: [
        {
          file: "src/config/schema.help.quality.test.ts",
          deltaKb: parseMemoryValueKb("1.06GiB"),
        },
        {
          file: "src/infra/update-runner.test.ts",
          deltaKb: parseMemoryValueKb("+463.6MiB"),
        },
      ],
    });
  });
});

describe("scripts/test-parallel sub-lane plan announcement", () => {
  it("names every planned sub-lane so a missing done line is decidable", () => {
    const line = formatSubLanePlanLine([{ name: "unit-fast" }, { name: "gateway" }]);

    expect(line).toBe("[test-parallel] plan 2 sub-lane(s): unit-fast, gateway");
  });

  it("still states the count when an entry carries no name", () => {
    expect(formatSubLanePlanLine([{}])).toBe("[test-parallel] plan 1 sub-lane(s)");
  });

  // Control: the plan line must not be mistaken for a completion line by the
  // reader that counts `[test-parallel] done ` occurrences.
  it("does not look like a done line", () => {
    expect(formatSubLanePlanLine([{ name: "unit-fast" }])).not.toContain("[test-parallel] done ");
  });
});

describe("scripts/test-parallel worker budget", () => {
  it("keeps every named profile on its own fixed split", () => {
    expect(resolveDefaultWorkerBudget({ testProfile: "low", localWorkers: 6 })).toEqual({
      unit: 2,
      unitIsolated: 1,
      extensions: 4,
      gateway: 1,
    });
    expect(resolveDefaultWorkerBudget({ testProfile: "serial", localWorkers: 6 })).toEqual({
      unit: 1,
      unitIsolated: 1,
      extensions: 1,
      gateway: 1,
    });
    expect(resolveDefaultWorkerBudget({ testProfile: "normal", isMacMiniProfile: true, localWorkers: 6 })).toEqual({
      unit: 3,
      unitIsolated: 1,
      extensions: 1,
      gateway: 1,
    });
  });

  it("scales the max and high-memory profiles off the local worker count", () => {
    expect(resolveDefaultWorkerBudget({ testProfile: "max", localWorkers: 16 })).toEqual({
      unit: 16,
      unitIsolated: 4,
      extensions: 6,
      gateway: 2,
    });
    expect(resolveDefaultWorkerBudget({ testProfile: "normal", highMemLocalHost: true, localWorkers: 16 })).toEqual({
      unit: 10,
      unitIsolated: 2,
      extensions: 4,
      gateway: 6,
    });
    expect(resolveDefaultWorkerBudget({ testProfile: "normal", localWorkers: 12 })).toEqual({
      unit: 6,
      unitIsolated: 1,
      extensions: 3,
      gateway: 1,
    });
  });

  // Measured 2026-09-03 on the 6-core / 21 GiB Linux dev box against a fixed
  // 219-file subset of the unit lane: 2 workers 242/199/203s, 4 workers
  // 132/126/145s (-37%), 6 workers 214s and 18.8 GiB of 21 used. The budget was
  // 2 for every sub-64 GiB host on a rationale written for the vmForks pool,
  // which the unit lane no longer uses.
  it("gives a low-memory local host four unit workers on six cores, and never more than four", () => {
    expect(resolveDefaultWorkerBudget({ testProfile: "normal", lowMemLocalHost: true, localWorkers: 6 }).unit).toBe(4);
    expect(resolveDefaultWorkerBudget({ testProfile: "normal", lowMemLocalHost: true, localWorkers: 16 }).unit).toBe(4);
    // localWorkers has a floor of 4, so a two- or four-core host still lands on 2.
    expect(resolveDefaultWorkerBudget({ testProfile: "normal", lowMemLocalHost: true, localWorkers: 4 }).unit).toBe(2);
  });

  it("leaves the channels sub-lane on the old shared value where the unit budget was raised", () => {
    const lowMem = resolveDefaultWorkerBudget({ testProfile: "normal", lowMemLocalHost: true, localWorkers: 6 });
    expect(resolveMaxWorkersForRun("channels", { budget: lowMem })).toBe(2);
    expect(resolveMaxWorkersForRun("unit-fast", { budget: lowMem })).toBe(4);
    // Every other profile leaves `channels` unset, so it still follows `unit`.
    const highMem = resolveDefaultWorkerBudget({ testProfile: "normal", highMemLocalHost: true, localWorkers: 16 });
    expect(highMem.channels).toBeUndefined();
    expect(resolveMaxWorkersForRun("channels", { budget: highMem })).toBe(highMem.unit);
  });

  it("routes each sub-lane name to its own budget, and CI and the override win first", () => {
    const budget = { unit: 4, unitIsolated: 1, extensions: 4, gateway: 1, channels: 2 };
    expect(resolveMaxWorkersForRun("unit-threads", { budget })).toBe(1);
    expect(resolveMaxWorkersForRun("unit-git-commit-isolated", { budget })).toBe(1);
    expect(resolveMaxWorkersForRun("unit-store-memory-isolated", { budget })).toBe(1);
    expect(resolveMaxWorkersForRun("unit-heavy-1", { budget })).toBe(1);
    expect(resolveMaxWorkersForRun("extensions", { budget })).toBe(4);
    expect(resolveMaxWorkersForRun("gateway", { budget })).toBe(1);
    expect(resolveMaxWorkersForRun("unit", { budget })).toBe(4);
    // CI on linux/windows hands the choice back to vitest; macOS CI pins to one.
    expect(resolveMaxWorkersForRun("unit-fast", { budget, isCI: true })).toBeNull();
    expect(resolveMaxWorkersForRun("unit-fast", { budget, isCI: true, isMacOS: true })).toBe(1);
    // PLAYER_ONE_TEST_WORKERS beats every rule, CI included.
    expect(resolveMaxWorkersForRun("gateway", { budget, resolvedOverride: 7, isCI: true })).toBe(7);
  });
});
