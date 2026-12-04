import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_DEPTH, type CpuProfile } from "./boot-cpu-profiler.js";
import {
  resetCpuProfileCaptureForTests,
  runningCpuProfileCapture,
  setCpuProfilesDirForTests,
  startCpuProfileCapture,
  stopCpuProfileCapture,
  writePrivateDiagnosticFile,
} from "./cpu-profile-capture.js";
import { __resetPeriodicTasksForTest, runPeriodicTask } from "./periodic-tasks.js";
import {
  STEADY_AIM_LEAD_MS,
  STEADY_AIM_MIN_GAP_MS,
  STEADY_BLOCK_TRIGGER_MS,
  STEADY_CONTEXT_FILE,
  STEADY_STOP_AFTER_BLOCK_MS,
  STEADY_PROFILE_MIN_INTERVAL_MS,
  STEADY_TOP_CHAINS,
  formatSteadyReport,
  observeSteadyLoopLag,
  registerSteadyReportListener,
  resetSteadyBlockProfilerForTests,
  type SteadyReportNotice,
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
  vi.useRealTimers();
  __resetPeriodicTasksForTest();
  resetSteadyBlockProfilerForTests();
  resetCpuProfileCaptureForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

const LONG = STEADY_BLOCK_TRIGGER_MS;

describe("the steady-state block profiler", () => {
  it("starts nothing on the first long block, and arms on the next; the report is private, the log a pointer", () => {
    const t0 = 1_000_000;
    expect(observeSteadyLoopLag(LONG - 1, true, log, t0)).toBe("");
    // The first long block since boot: no cadence yet, no capture, and the hour is not spent (review of #710).
    expect(observeSteadyLoopLag(LONG, true, log, t0)).toBe("");
    expect(runningCpuProfileCapture()).toBeNull();
    const clause = observeSteadyLoopLag(LONG, true, log, t0 + 30_000);
    expect(clause).toMatch(/steady cpu capture started/);
    const running = runningCpuProfileCapture();
    expect(running?.owner).toBe("steady-block");
    // A block inside the capture is recorded; the line carries no frame.
    expect(observeSteadyLoopLag(1500, true, log, t0 + 31_000)).toMatch(/capture running/);
    expect(stopCpuProfileCapture(running?.id ?? "").ok).toBe(true);

    const reports = fs.readdirSync(dir).filter((name) => name.startsWith("steady-blocks-"));
    expect(reports).toHaveLength(1);
    const report = path.join(dir, reports[0] ?? "");
    expect(fs.statSync(report).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(report, "utf8")).toMatch(/^steady cpu report: capture/);
    // The shared log: exactly one pointer line, with no frame, chunk or stack in it.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[event-loop\] steady cpu report written privately: steady-blocks-[\w-]+\.txt, \d+ bytes, \d+ block\(s\), in the private diagnostics directory$/,
    );
    expect(lines[0]).not.toMatch(/ <- |dist\/|src\/|node:|\(native\)/);
  });

  it("profiles at most once per interval", () => {
    const t0 = 2_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    observeSteadyLoopLag(LONG, true, log, t0 + 30_000);
    stopCpuProfileCapture(runningCpuProfileCapture()?.id ?? "");
    expect(observeSteadyLoopLag(LONG * 2, true, log, t0 + 60_000)).not.toMatch(/started/);
    expect(runningCpuProfileCapture()).toBeNull();
    // An hour after the start, past the cadence's reach (more than 10 min since the last long block): at once.
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 30_000 + STEADY_PROFILE_MIN_INTERVAL_MS)).toMatch(/started/);
  });

  it("never stacks with a capture already running, and gives the hour back when refused", () => {
    const t0 = 3_000_000;
    const operator = startCpuProfileCapture({ owner: "operator", onEnd: () => {} });
    expect(operator.ok).toBe(true);
    observeSteadyLoopLag(LONG, true, log, t0);
    expect(observeSteadyLoopLag(LONG * 2, true, log, t0 + 30_000)).toBe("");
    expect(runningCpuProfileCapture()?.owner).toBe("operator");
    if (operator.ok) {
      stopCpuProfileCapture(operator.id);
    }
    // The refused start did not spend the hour: the next long block starts one.
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 60_000)).toMatch(/started/);
    expect(runningCpuProfileCapture()?.owner).toBe("steady-block");
  });
});

// On mai the first capture ran a fixed 30 s after a block and caught none: the blocks came about every 2 minutes.
describe("aiming a capture at a block", () => {
  it("holds the capture open until a long block ends inside it, then stops shortly after", async () => {
    const t0 = 5_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 30_000)).toMatch(/started/);
    const id = runningCpuProfileCapture()?.id;
    // A short block does not end it.
    observeSteadyLoopLag(1500, true, log, t0 + 40_000);
    expect(runningCpuProfileCapture()?.id).toBe(id);
    // A long one does, STEADY_STOP_AFTER_BLOCK_MS later.
    observeSteadyLoopLag(4200, true, log, t0 + 70_000);
    expect(runningCpuProfileCapture()?.id).toBe(id);
    await new Promise((resolve) => setTimeout(resolve, STEADY_STOP_AFTER_BLOCK_MS + 300));
    expect(runningCpuProfileCapture()).toBeNull();
    const report = fs.readdirSync(dir).find((name) => name.startsWith("steady-blocks-"));
    const text = fs.readFileSync(path.join(dir, report ?? ""), "utf8");
    expect(text).toMatch(/2 block\(s\)/);
    expect(text).toContain("blocked 4200ms");
  });

  it("starts the capture where the last two blocks' cadence predicts the next, not straight away", () => {
    vi.useFakeTimers();
    const t0 = 6_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    // Two minutes later: the next is due in about two minutes, so the capture starts STEADY_AIM_LEAD_MS before it.
    const gap = 120_000;
    expect(observeSteadyLoopLag(LONG, true, log, t0 + gap)).toMatch(
      new RegExp(`scheduled in ${(gap - STEADY_AIM_LEAD_MS) / 1000}s`),
    );
    expect(runningCpuProfileCapture()).toBeNull();
    vi.advanceTimersByTime(gap - STEADY_AIM_LEAD_MS);
    expect(runningCpuProfileCapture()?.owner).toBe("steady-block");
  });

  it("gives the hour back when the scheduled start finds another capture running", () => {
    vi.useFakeTimers();
    const t0 = 10_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 120_000)).toMatch(/scheduled in 60s/);
    // The operator starts a capture (longer than the wait) before the scheduled start comes due: it is refused.
    const operator = startCpuProfileCapture({ owner: "operator", maxDurationMs: 120_000, onEnd: () => {} });
    vi.advanceTimersByTime(60_000);
    expect(runningCpuProfileCapture()?.owner).toBe("operator");
    if (operator.ok) {
      stopCpuProfileCapture(operator.id);
    }
    // The hour was given back: the next long block (40 s on, below the aiming gap) starts at once.
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 160_000)).toMatch(/started/);
  });

  it("aims at a gap of exactly STEADY_AIM_MIN_GAP_MS, and starts at once just below it", () => {
    vi.useFakeTimers();
    observeSteadyLoopLag(LONG, true, log, 8_000_000);
    expect(observeSteadyLoopLag(LONG, true, log, 8_000_000 + STEADY_AIM_MIN_GAP_MS)).toMatch(/scheduled/);
    resetSteadyBlockProfilerForTests();
    observeSteadyLoopLag(LONG, true, log, 9_000_000);
    expect(observeSteadyLoopLag(LONG, true, log, 9_000_000 + STEADY_AIM_MIN_GAP_MS - 1)).toMatch(/started/);
  });

  it("starts at once when a long block comes before the predicted one, and the cancelled start never runs", () => {
    vi.useFakeTimers();
    const t0 = 7_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    // A 150 s gap: the start is scheduled 90 s out.
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 150_000)).toMatch(/scheduled in 90s/);
    // A long block 30 s later starts the capture at once.
    expect(observeSteadyLoopLag(LONG, true, log, t0 + 180_000)).toMatch(/started/);
    const started = runningCpuProfileCapture();
    expect(started?.owner).toBe("steady-block");
    // Past the time the cancelled start was due (60 s from now), the same single capture is the one running.
    vi.advanceTimersByTime(70_000);
    expect(runningCpuProfileCapture()?.id).toBe(started?.id);
    expect(stopCpuProfileCapture(started?.id ?? "").ok).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(runningCpuProfileCapture()).toBeNull();
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("steady-blocks-"))).toHaveLength(1);
  });
});

describe("the private block context", () => {
  it("adds a line per long block, with the window's tasks and holder and when each periodic task last ticked", () => {
    runPeriodicTask("engram-memory-scan", () => undefined);
    observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS - 1, true, log, Date.now());
    expect(fs.existsSync(path.join(dir, STEADY_CONTEXT_FILE))).toBe(false);
    observeSteadyLoopLag(3600, true, log, Date.now(), {
      periodic: ["session-locator-catchup"],
      holder: "ws-fanout",
    });
    const file = path.join(dir, STEADY_CONTEXT_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toMatch(/blocked 3600ms; periodic in window: session-locator-catchup; busiest holder: ws-fanout/);
    expect(text).toMatch(/periodic last ticked: engram-memory-scan \d+s ago/);
    // Nothing of it reaches the shared log.
    expect(lines.join("\n")).not.toContain("engram-memory-scan");
  });

  it("is never pruned by the reports' retention", () => {
    observeSteadyLoopLag(3600, true, log, 1_000);
    const file = path.join(dir, STEADY_CONTEXT_FILE);
    expect(fs.existsSync(file)).toBe(true);
    for (let i = 0; i < 9; i += 1) {
      writePrivateDiagnosticFile(`steady-blocks-fixture-${i}.txt`, "x");
    }
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("steady-blocks-"))).toHaveLength(6);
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

  // mai runs an npm-installed gateway, so every frame of ours sits under node_modules/player-one/dist. Until this,
  // those frames never counted as ours and every report on mai named the self frame alone (T-1480b818ebe6).
  it("names callers in an npm-installed gateway, and never counts another package's frames as ours", () => {
    const installed = "file:///home/op/.npm-global/lib/node_modules/player-one/dist";
    const maiShaped: CpuProfile = {
      nodes: [
        frame(1, "(root)", "", [2]),
        frame(2, "Kn", `${installed}/gateway-cli-7bSnmm-4.js`, [3]),
        frame(
          3,
          "emit",
          "file:///home/op/.npm-global/lib/node_modules/player-one/node_modules/ws/lib/websocket.js",
          [4],
        ),
        frame(4, "Ot", `${installed}/pi-embedded-C1ddbpF1.js`, [5]),
        frame(5, "Tn", `${installed}/store-BVsQ3faE.js`, [6]),
        frame(6, "Ut", `${installed}/store-BVsQ3faE.js`, [7]),
        frame(7, "z", `${installed}/store-BVsQ3faE.js`, [8]),
        frame(8, "structuredClone", "node:internal/worker/js_transferable"),
      ],
      startTime: 0,
      endTime: 2_000_000,
      samples: Array.from({ length: 200 }, () => 8),
      timeDeltas: Array.from({ length: 200 }, () => 10_000),
    };
    const report = formatSteadyReport(
      {
        id: "abcdef12-0001",
        owner: "steady-block",
        reason: "stopped",
        elapsedMs: 2000,
        profile: maiShaped,
        stoppedAtMs: 10_000,
      },
      [{ index: 1, endedAtMs: 10_000, endedAtUptimeS: 1, lagMs: 1500, openSteps: [] }],
    );
    // The store's layers collapse, the dependency frame (ws) is skipped, and the chain reaches our loop and its caller.
    expect(report).toContain("z dist/store.js:1 <- Ot dist/pi-embedded.js:1 <- Kn dist/gateway-cli.js:1");
    expect(report).not.toContain("websocket.js:1 <-");
    expect(report).not.toContain("<- emit");
  });

  it("notifies a registered report listener with basename, byte size and block count only -- never a path or frame", async () => {
    const received: SteadyReportNotice[] = [];
    registerSteadyReportListener((notice) => {
      received.push(notice);
    });
    const t0 = 7_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    observeSteadyLoopLag(LONG, true, log, t0 + 30_000);
    const running = runningCpuProfileCapture();
    expect(running?.owner).toBe("steady-block");
    observeSteadyLoopLag(1500, true, log, t0 + 31_000);
    expect(stopCpuProfileCapture(running?.id ?? "").ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(received).toHaveLength(1);
    const notice = received[0];
    const reports = fs.readdirSync(dir).filter((name) => name.startsWith("steady-blocks-"));
    expect(reports).toHaveLength(1);
    const written = path.join(dir, reports[0]);
    expect(notice.fileName).toBe(reports[0]);
    expect(notice.fileName).not.toMatch(/[/\\]/);
    expect(notice.fileName).not.toMatch(/ <- |dist\/|src\/|node:|\(native\)/);
    expect(notice.bytes).toBe(fs.statSync(written).size);
    expect(notice.blocks).toBe(1);
    expect(Number.isFinite(notice.atMs)).toBe(true);
  });

  it("isolates a throwing report listener so writeReport still logs and completes cleanly", async () => {
    registerSteadyReportListener(() => {
      throw new Error("listener boom");
    });
    const t0 = 8_000_000;
    observeSteadyLoopLag(LONG, true, log, t0);
    observeSteadyLoopLag(LONG, true, log, t0 + 30_000);
    const running = runningCpuProfileCapture();
    expect(stopCpuProfileCapture(running?.id ?? "").ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(lines.some((line) => line.includes("steady cpu report written privately:"))).toBe(true);
    expect(lines.some((line) => line.includes("steady cpu report notify failed: Error: listener boom"))).toBe(true);
  });
});
