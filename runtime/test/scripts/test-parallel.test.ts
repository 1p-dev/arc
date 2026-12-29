import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  parseCompletedTestFileLines,
  parseMemoryTraceSummaryLines,
  parseMemoryValueKb,
} from "../../scripts/test-parallel-memory.mjs";
import {
  appendCapturedOutput,
  applyTestSelection,
  entrySelectionKey,
  formatSubLanePlanLine,
  hasFatalTestRunOutput,
  planEntryShards,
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

// How a sub-lane runs on one shard. run() and the JSON listing the battery's
// changed-files selection reads both take it from planEntryShards, so the two
// cannot disagree about which files a slice holds.
describe("scripts/test-parallel shard plan per sub-lane", () => {
  it("shards a globbing sub-lane the battery's way, and runs all of it unsharded", () => {
    expect(
      planEntryShards({ explicitFilterCount: null, assignedShard: undefined, shardCount: 4, shardIndex: 2 }),
    ).toEqual({ skip: false, runs: [["--shard", "2/4"]] });
    expect(
      planEntryShards({ explicitFilterCount: null, assignedShard: undefined, shardCount: 1, shardIndex: null }),
    ).toEqual({ skip: false, runs: [[]] });
  });

  it("never shards k explicit files more than k-1 ways, and leaves the higher slices nothing", () => {
    expect(planEntryShards({ explicitFilterCount: 3, assignedShard: undefined, shardCount: 4, shardIndex: 2 })).toEqual(
      {
        skip: false,
        runs: [["--shard", "2/2"]],
      },
    );
    // The case select mode exists for: two files on slice 3 of 4 run NOTHING
    // when the shard environment is honoured.
    expect(planEntryShards({ explicitFilterCount: 3, assignedShard: undefined, shardCount: 4, shardIndex: 3 })).toEqual(
      {
        skip: true,
        runs: [],
      },
    );
  });

  it("runs a single-file sub-lane whole on its one assigned shard and nowhere else", () => {
    expect(planEntryShards({ explicitFilterCount: 1, assignedShard: 2, shardCount: 4, shardIndex: 2 })).toEqual({
      skip: false,
      runs: [[]],
    });
    expect(planEntryShards({ explicitFilterCount: 1, assignedShard: 2, shardCount: 4, shardIndex: 1 }).skip).toBe(true);
  });

  it("runs every shard in turn when given a count and no index", () => {
    expect(
      planEntryShards({ explicitFilterCount: null, assignedShard: undefined, shardCount: 2, shardIndex: null }).runs,
    ).toEqual([
      ["--shard", "1/2"],
      ["--shard", "2/2"],
    ]);
  });
});

describe("scripts/test-parallel select mode", () => {
  const entries = [{ name: "unit-fast" }, { name: "unit-x-isolated" }, { name: "unit-x-isolated" }];

  it("keys a sub-lane by its place in the plan as well as its name, which two can share", () => {
    expect(entries.map((entry, index) => entrySelectionKey(entry, index))).toEqual([
      "0:unit-fast",
      "1:unit-x-isolated",
      "2:unit-x-isolated",
    ]);
  });

  it("runs each sub-lane's selected files and skips a sub-lane with none", () => {
    const { run, skipped, unknownKeys } = applyTestSelection(entries, {
      entries: { "0:unit-fast": ["src/a.test.ts", "src/a.test.ts", "src/b.test.ts"], "2:unit-x-isolated": [] },
    });
    expect(run.map((e) => [e.name, e.selectedFiles])).toEqual([["unit-fast", ["src/a.test.ts", "src/b.test.ts"]]]);
    expect(skipped).toHaveLength(2);
    expect(unknownKeys).toEqual([]);
  });

  it("names a selection key no sub-lane has, so a selection for another plan is refused", () => {
    expect(applyTestSelection(entries, { entries: { "7:unit-gone": ["src/a.test.ts"] } }).unknownKeys).toEqual([
      "7:unit-gone",
    ]);
  });
});

// The script itself, run for its plan only (nothing is tested): the listing
// modes exit before any vitest starts.
describe("scripts/test-parallel plan listing", () => {
  const runtimeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const temps: string[] = [];
  afterAll(() => {
    for (const dir of temps) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const list = (env: Record<string, string>) => {
    const clean = { ...process.env };
    for (const key of [
      "PLAYER_ONE_TEST_LIST_LANES",
      "PLAYER_ONE_TEST_SELECT_FILE",
      "PLAYER_ONE_TEST_SHARDS",
      "PLAYER_ONE_TEST_SHARD_INDEX",
      "PLAYER_ONE_TEST_SKIP_DEFAULT",
      "PLAYER_ONE_TEST_INCLUDE_CHANNELS",
      "PLAYER_ONE_TEST_INCLUDE_EXTENSIONS",
      "PLAYER_ONE_TEST_INCLUDE_GATEWAY",
    ]) {
      delete clean[key];
    }
    return execFileSync(process.execPath, ["scripts/test-parallel.mjs"], {
      cwd: runtimeDir,
      env: { ...clean, CI: "true", ...env },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
  type Planned = {
    id: string;
    name: string;
    configArgs: string[];
    env: Record<string, string>;
    includeFiles: string[] | null;
    filters: string[];
    shardArgs: string[][];
    skip: boolean;
  };
  const json = (env: Record<string, string>) =>
    JSON.parse(list({ ...env, PLAYER_ONE_TEST_LIST_LANES: "json" })) as Planned[];

  it("never shards an include-file sub-lane more ways than its list allows, and runs each file on one slice", () => {
    const slices = [1, 2, 3, 4].map((index) =>
      json({ PLAYER_ONE_TEST_SHARDS: "4", PLAYER_ONE_TEST_SHARD_INDEX: String(index) }),
    );
    // Match planEntryShards: k explicit files shard Math.min(4, Math.max(1, k - 1)) ways
    // (1..2 files unsharded on slice 1; 3 files across 2 slices; 4 files across 3; 5+ across 4).
    for (const entry of slices[0].filter((e) => e.includeFiles !== null)) {
      const fileCount = entry.includeFiles!.length;
      expect(fileCount, entry.id).toBeGreaterThan(0);
      const expectedWays = Math.min(4, Math.max(1, fileCount - 1));
      const perSlice = slices.map((plan) => plan.find((e) => e.id === entry.id)!);
      for (const sliceEntry of perSlice) {
        if (sliceEntry.skip) {
          expect(sliceEntry.shardArgs, entry.id).toEqual([]);
        }
      }
      const activeRuns = perSlice.filter((e) => !e.skip).map((e) => e.shardArgs);
      if (expectedWays === 1) {
        expect(activeRuns, entry.id).toEqual([[[]]]);
      } else {
        expect(expectedWays, entry.id).toBeLessThan(fileCount);
        expect(activeRuns, entry.id).toEqual(
          Array.from({ length: expectedWays }, (_, i) => [["--shard", `${String(i + 1)}/${String(expectedWays)}`]]),
        );
      }
    }
  });

  it("prints the plan as data, with each include file's list inlined", () => {
    const plan = json({ PLAYER_ONE_TEST_SHARDS: "4", PLAYER_ONE_TEST_SHARD_INDEX: "2" });
    expect(plan.length).toBeGreaterThan(1);
    const fast = plan.find((e) => e.name.startsWith("unit-fast"))!;
    expect(fast.id).toMatch(/^\d+:unit-fast/);
    expect(fast.configArgs.slice(0, 4)).toEqual(["vitest", "run", "--config", "vitest.unit.config.ts"]);
    // Inlined: the temporary include file is gone once the script exits.
    expect(Array.isArray(fast.includeFiles)).toBe(true);
    expect(fast.includeFiles!.length).toBeGreaterThan(0);
    expect(fast.includeFiles!.every((f) => f.endsWith(".test.ts"))).toBe(true);
    expect(fast.env).not.toHaveProperty("PLAYER_ONE_VITEST_INCLUDE_FILE");
    expect(fast.shardArgs).toEqual([["--shard", "2/4"]]);
    // A one-file sub-lane is on exactly one shard: run there, skipped elsewhere.
    const single = plan.filter((e) => e.filters.length === 1);
    expect(single.length).toBeGreaterThan(0);
    for (const entry of single) {
      expect(entry.shardArgs).toEqual(entry.skip ? [] : [[]]);
    }
  });

  it("keeps the `1` listing exactly as it was", () => {
    const lines = list({ PLAYER_ONE_TEST_LIST_LANES: "1" }).trim().split("\n");
    expect(lines.length).toBe(json({}).length);
    for (const line of lines) {
      expect(line).toMatch(/^\S+ filters=\S+ maxWorkers=\S+$/);
    }
  });

  it("in select mode runs exactly the selected files and ignores the shard environment", () => {
    const plan = json({});
    const fast = plan.find((e) => e.name.startsWith("unit-fast") && (e.includeFiles?.length ?? 0) >= 2)!;
    const picked = fast.includeFiles!.slice(0, 2);
    const dir = mkdtempSync(path.join(tmpdir(), "tp-select-"));
    temps.push(dir);
    const selection = path.join(dir, "selection.json");
    writeFileSync(selection, JSON.stringify({ entries: { [fast.id]: picked } }));
    // Slice 3 of 4: honouring the shard environment would cut two files to
    // nothing on this slice. Select mode must run both.
    const selected = json({
      PLAYER_ONE_TEST_SELECT_FILE: selection,
      PLAYER_ONE_TEST_SHARDS: "4",
      PLAYER_ONE_TEST_SHARD_INDEX: "3",
    });
    expect(selected.map((e) => [e.id, e.includeFiles, e.shardArgs, e.skip])).toEqual([[fast.id, picked, [[]], false]]);
  });

  it("refuses a selection that names a sub-lane this plan does not have", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tp-select-"));
    temps.push(dir);
    const selection = path.join(dir, "selection.json");
    writeFileSync(selection, JSON.stringify({ entries: { "999:nothing-here": ["src/a.test.ts"] } }));
    expect(() => list({ PLAYER_ONE_TEST_SELECT_FILE: selection, PLAYER_ONE_TEST_LIST_LANES: "json" })).toThrow(
      /did not plan: 999:nothing-here/,
    );
  });

  it("is untouched by either variable when neither is set", () => {
    const sharded = json({ PLAYER_ONE_TEST_SHARDS: "4", PLAYER_ONE_TEST_SHARD_INDEX: "2" });
    expect(sharded.some((e) => e.skip)).toBe(true);
    const whole = json({});
    expect(whole.every((e) => !e.skip && JSON.stringify(e.shardArgs) === "[[]]")).toBe(true);
    expect(whole.map((e) => e.id)).toEqual(sharded.map((e) => e.id));
  });
});
