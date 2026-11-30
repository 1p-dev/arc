import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CALLER_DEPTH, type CpuProfile } from "./boot-cpu-profiler.js";
import {
  resetCpuProfileCaptureForTests,
  runningCpuProfileCapture,
  setCpuProfilesDirForTests,
  startCpuProfileCapture,
  stopCpuProfileCapture,
} from "./cpu-profile-capture.js";
import {
  STEADY_BLOCK_TRIGGER_MS,
  STEADY_PROFILE_MIN_INTERVAL_MS,
  STEADY_TOP_CHAINS,
  formatSteadyReport,
  observeSteadyLoopLag,
  resetSteadyBlockProfilerForTests,
} from "./steady-block-profiler.js";

// T-1480b818ebe6: mai blocked for 4-9 s in steady state and no line could name the loop. After a long block this
// profiles the next 30 s once an hour, and its report goes only to the private 0600 directory: the shared log gets a
// pointer and nothing else.

let root = "";
let dir = "";
const lines: string[] = [];
const log = { warn: (m: string) => lines.push(m), info: (m: string) => lines.push(m) };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "steady-block-"));
  dir = path.join(root, "diagnostics", "cpu-profiles");
  setCpuProfilesDirForTests(dir);
  lines.length = 0;
});

afterEach(() => {
  resetSteadyBlockProfilerForTests();
  resetCpuProfileCaptureForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the steady-state block profiler", () => {
  it("arms on a long block, writes its report privately, and logs only a pointer", () => {
    const t0 = 1_000_000;
    expect(observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS - 1, true, log, t0)).toBe("");
    expect(runningCpuProfileCapture()).toBeNull();
    const clause = observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS, true, log, t0);
    expect(clause).toMatch(/steady cpu capture started/);
    const running = runningCpuProfileCapture();
    expect(running?.owner).toBe("steady-block");
    // A block inside the capture is recorded; the line carries no frame.
    expect(observeSteadyLoopLag(1500, true, log, t0 + 1000)).toMatch(/capture running/);
    expect(stopCpuProfileCapture(running?.id ?? "").ok).toBe(true);

    const reports = fs.readdirSync(dir).filter((name) => name.startsWith("steady-blocks-"));
    expect(reports).toHaveLength(1);
    const report = path.join(dir, reports[0] ?? "");
    expect(fs.statSync(report).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(report, "utf8")).toMatch(/^steady cpu report: capture/);
    // The shared log: exactly one pointer line, with no frame, chunk or stack in it.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[event-loop\] steady cpu report written privately: \S+ \(\d+ block\(s\)\)$/);
    expect(lines[0]).not.toMatch(/ <- |dist\/|src\/|node:|\(native\)/);
  });

  it("profiles at most once per interval", () => {
    const t0 = 2_000_000;
    observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS, true, log, t0);
    stopCpuProfileCapture(runningCpuProfileCapture()?.id ?? "");
    expect(observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS * 2, true, log, t0 + 60_000)).not.toMatch(/started/);
    expect(runningCpuProfileCapture()).toBeNull();
    expect(observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS, true, log, t0 + STEADY_PROFILE_MIN_INTERVAL_MS)).toMatch(
      /started/,
    );
  });

  it("never stacks with a capture already running", () => {
    const operator = startCpuProfileCapture({ owner: "operator", onEnd: () => {} });
    expect(operator.ok).toBe(true);
    expect(observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS * 2, true, log, 3_000_000)).toBe("");
    expect(runningCpuProfileCapture()?.owner).toBe("operator");
  });
});

describe("the report's caller chains", () => {
  // root -> outer (dist/server.js) -> loop (dist/usage.js) -> ensure -> resolve -> clone (all dist/store.js): the
  // accounts store's real stack on mai has three layers in one file (review of #699).
  const frame = (id: number, functionName: string, url: string, children: number[] = []) => ({
    id,
    callFrame: { functionName, url, lineNumber: 0, columnNumber: 0 },
    children,
  });
  const profile: CpuProfile = {
    nodes: [
      frame(1, "(root)", "", [2]),
      frame(2, "outer", "file:///app/dist/server.js", [3]),
      frame(3, "loopOverRows", "file:///app/dist/usage-Ab12Cd34.js", [4]),
      frame(4, "ensureStore", "file:///app/dist/store-Ab12Cd34.js", [6]),
      frame(6, "resolveRuntimeStore", "file:///app/dist/store-Ab12Cd34.js", [5]),
      frame(5, "cloneStore", "file:///app/dist/store-Ab12Cd34.js"),
    ],
    startTime: 0,
    endTime: 2_000_000,
    samples: Array.from({ length: 200 }, () => 5),
    timeDeltas: Array.from({ length: 200 }, () => 10_000),
  };

  it("names each self frame with at most CALLER_DEPTH callers, and at most STEADY_TOP_CHAINS chains", () => {
    const report = formatSteadyReport(
      {
        id: "abcdef12-0000",
        owner: "steady-block",
        reason: "time-limit",
        elapsedMs: 2000,
        profile,
        stoppedAtMs: 10_000,
      },
      [{ index: 1, endedAtMs: 10_000, endedAtUptimeS: 1, lagMs: 1500, openSteps: [] }],
    );
    const callers = report.split("\n").filter((line) => line.includes(" callers -- "));
    expect(callers.length).toBeGreaterThan(0);
    for (const line of callers) {
      const chains = line.slice(line.indexOf(" -- ") + 4).split("; ");
      expect(chains.length).toBeLessThanOrEqual(STEADY_TOP_CHAINS);
      for (const chain of chains) {
        expect(chain.split(" <- ").length).toBeLessThanOrEqual(CALLER_DEPTH + 1);
      }
    }
    // The store's own layers (one file) do not use up the depth: the chain reaches the loop and its caller.
    expect(report).toContain("cloneStore dist/store.js:1 <- loopOverRows dist/usage.js:1 <- outer dist/server.js:1");
  });
});
