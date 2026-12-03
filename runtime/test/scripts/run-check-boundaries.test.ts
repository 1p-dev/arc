import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  boundarySteps,
  checkChainSteps,
  DEFAULT_CONCURRENCY,
  OWNED_BY_ANOTHER_LANE,
  resolveConcurrency,
  runBoundarySteps,
  SERIAL_ENV_VAR,
  type StepRunResult,
} from "../../scripts/run-check-boundaries.mjs";

/**
 * The derivation behind the `runtime-boundaries` battery lane.
 *
 * The lane's whole point is that it cannot drift from `pnpm check`: it reads
 * the chain out of package.json instead of holding a copy. So the two things
 * worth pinning are that it reads the chain correctly, and that a chain it
 * cannot read stops the lane instead of quietly running a shorter list.
 */

const RUNTIME_ROOT = path.resolve(import.meta.dirname, "../..");
const packageJsonText = (): string => fs.readFileSync(path.join(RUNTIME_ROOT, "package.json"), "utf8");

const withCheck = (chain: string): string => JSON.stringify({ scripts: { check: chain } });

describe("run-check-boundaries derives the lane's list from `pnpm check`", () => {
  it("reads the steps of a chain in order", () => {
    expect(checkChainSteps(withCheck("pnpm a && pnpm b:c && pnpm d:e-f"))).toEqual(["a", "b:c", "d:e-f"]);
  });

  it("drops exactly the steps another lane owns, and keeps their order otherwise", () => {
    expect(
      boundarySteps(withCheck("pnpm format:check && pnpm typecheck && pnpm lint && pnpm lint:wire:header-names")),
    ).toEqual(["format:check", "lint:wire:header-names"]);
    // `lint` is owned; `lint:wire:header-names` merely starts with it. A prefix
    // match here would silently drop nineteen boundary guards.
    expect(OWNED_BY_ANOTHER_LANE.get("lint")).toBe("runtime-lint");
    expect(OWNED_BY_ANOTHER_LANE.get("typecheck")).toBe("tc-runtime");
    expect([...OWNED_BY_ANOTHER_LANE.keys()].toSorted((left, right) => left.localeCompare(right))).toEqual([
      "lint",
      "typecheck",
    ]);
  });

  it("refuses a step it cannot read, naming it, instead of skipping it", () => {
    // Fail closed. A step this cannot parse is a check that would silently
    // stop running -- the exact failure the lane exists to end.
    expect(() => checkChainSteps(withCheck("pnpm format:check && node scripts/whatever.mjs"))).toThrow(
      /cannot read the check step `node scripts\/whatever\.mjs`/u,
    );
    expect(() => checkChainSteps(withCheck("pnpm test -- --changed"))).toThrow(/cannot read the check step/u);
    expect(() => checkChainSteps(JSON.stringify({ scripts: {} }))).toThrow(/no `check` script/u);
  });

  it("reads THIS package's real chain, and every step it yields is a real script", () => {
    // The control that the parser is aimed at the file that exists: a rule
    // proven only against hand-written fixtures can be pointed at nothing.
    const text = packageJsonText();
    const scripts = (JSON.parse(text) as { scripts: Record<string, string> }).scripts;
    const steps = boundarySteps(text);
    expect(steps.length).toBeGreaterThanOrEqual(25);
    for (const step of steps) {
      expect(scripts[step], `${step} is not a script in package.json`).toBeDefined();
    }
    expect(steps).not.toContain("typecheck");
    expect(steps).not.toContain("lint");
    expect(steps).toContain("lint:paths:comparison-centralised");
    expect(steps).toContain("check:pi-patch-pins");
    // The RPC reference page, which nothing checked until it was 29 methods behind (2026-11-18).
    expect(steps).toContain("check:rpc-methods-doc");
  });
});

function createCollector() {
  let text = "";
  return {
    writer: {
      write(chunk: Buffer | string) {
        text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        return true;
      },
    },
    read: () => text,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("run-check-boundaries execution pool and serial mode", () => {
  it("defaults to a pool of 2 and drops to 1 on --serial or CHECK_BOUNDARIES_SERIAL", () => {
    expect(DEFAULT_CONCURRENCY).toBe(2);
    expect(resolveConcurrency([], {})).toBe(2);
    expect(resolveConcurrency(["--serial"], {})).toBe(1);
    expect(resolveConcurrency([], { [SERIAL_ENV_VAR]: "1" })).toBe(1);
    expect(resolveConcurrency([], { [SERIAL_ENV_VAR]: "true" })).toBe(1);
    expect(resolveConcurrency([], { [SERIAL_ENV_VAR]: "0" })).toBe(2);
    expect(resolveConcurrency([], { [SERIAL_ENV_VAR]: "" })).toBe(2);
  });

  it("runs at most 2 steps at a time and prints buffered output grouped in step order", async () => {
    const stdout = createCollector();
    const stderr = createCollector();
    const gates = new Map<string, ReturnType<typeof deferred<StepRunResult>>>();
    const started: string[] = [];
    const inheritFlags: boolean[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const runPromise = runBoundarySteps(["step-0", "step-1", "step-2", "step-3"], {
      concurrency: 2,
      stdout: stdout.writer,
      stderr: stderr.writer,
      runStep: async (name, { inheritStdio }) => {
        started.push(name);
        inheritFlags.push(inheritStdio);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const gate = deferred<StepRunResult>();
        gates.set(name, gate);
        const result = await gate.promise;
        inFlight -= 1;
        return result;
      },
    });

    // Exactly 2 steps start immediately.
    await Promise.resolve();
    expect(started).toEqual(["step-0", "step-1"]);
    expect(maxInFlight).toBe(2);

    // step-1 finishes while step-0 is still running; step-2 starts immediately,
    // and step-1's output waits until step-0 finishes so output stays ordered and grouped.
    gates.get("step-1")!.resolve({
      ok: true,
      status: 0,
      signal: null,
      durationMs: 1200,
      chunks: [{ stream: "stdout", chunk: Buffer.from("step-1 line A\nstep-1 line B\n") }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["step-0", "step-1", "step-2"]);
    expect(stdout.read()).toBe("");

    // step-0 finishes next; both step-0 and step-1 flush in order, grouped cleanly.
    gates.get("step-0")!.resolve({
      ok: true,
      status: 0,
      signal: null,
      durationMs: 2500,
      chunks: [
        { stream: "stdout", chunk: Buffer.from("step-0 part 1\n") },
        { stream: "stdout", chunk: Buffer.from("step-0 part 2\n") },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["step-0", "step-1", "step-2", "step-3"]);
    expect(maxInFlight).toBe(2);

    gates.get("step-3")!.resolve({ ok: true, status: 0, signal: null, durationMs: 300, chunks: [] });
    gates.get("step-2")!.resolve({ ok: true, status: 0, signal: null, durationMs: 400, chunks: [] });

    const { exitCode, failures } = await runPromise;
    expect(exitCode).toBe(0);
    expect(failures).toEqual([]);
    expect(maxInFlight).toBe(2);
    expect(inheritFlags).toEqual([false, false, false, false]);
    expect(stderr.read()).toBe("");
    expect(stdout.read()).toBe(
      [
        "step-0 part 1",
        "step-0 part 2",
        "check:boundaries: ok  step-0  2.5s",
        "step-1 line A",
        "step-1 line B",
        "check:boundaries: ok  step-1  1.2s",
        "check:boundaries: ok  step-2  0.4s",
        "check:boundaries: ok  step-3  0.3s",
        "",
        "check:boundaries: ok -- all 4 step(s) passed.",
        "",
      ].join("\n"),
    );
  });

  it("reports a failing step with the exact summary and runs all remaining steps", async () => {
    const stdout = createCollector();
    const stderr = createCollector();
    const ran: string[] = [];

    const { exitCode, failures } = await runBoundarySteps(["step-a", "step-b", "step-c"], {
      concurrency: 2,
      stdout: stdout.writer,
      stderr: stderr.writer,
      runStep: async (name) => {
        ran.push(name);
        if (name === "step-b") {
          return {
            ok: false,
            status: 1,
            signal: null,
            durationMs: 900,
            // No trailing newline: runner must still start the FAILED line at column 0.
            chunks: [{ stream: "stderr", chunk: Buffer.from("boom in step-b") }],
          };
        }
        return { ok: true, status: 0, signal: null, durationMs: 100, chunks: [] };
      },
    });

    expect(exitCode).toBe(1);
    expect(failures).toEqual(["step-b"]);
    expect(ran.toSorted()).toEqual(["step-a", "step-b", "step-c"]);
    expect(stdout.read()).toContain("check:boundaries: FAILED  step-b  0.9s\n");
    expect(stderr.read()).toBe(
      [
        "boom in step-b",
        "",
        "check:boundaries: 1 of 3 step(s) failed:",
        "  step-b   (reproduce with: pnpm --dir runtime run step-b)",
        "",
      ].join("\n"),
    );
  });

  it("treats a signal-terminated step (null status) as a failure", async () => {
    const stdout = createCollector();
    const stderr = createCollector();

    const { exitCode, failures } = await runBoundarySteps(["oom-step"], {
      concurrency: 2,
      stdout: stdout.writer,
      stderr: stderr.writer,
      runStep: async () => ({ ok: false, status: null, signal: "SIGKILL", durationMs: 500, chunks: [] }),
    });

    expect(exitCode).toBe(1);
    expect(failures).toEqual(["oom-step"]);
    expect(stdout.read()).toContain("check:boundaries: FAILED  oom-step  0.5s\n");
    expect(stderr.read()).toContain("check:boundaries: 1 of 1 step(s) failed:\n");
  });

  it("serial mode runs one step at a time with inherited stdio", async () => {
    const stdout = createCollector();
    const stderr = createCollector();
    const events: string[] = [];
    const inheritFlags: boolean[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const { exitCode, failures } = await runBoundarySteps(["first", "second", "third"], {
      concurrency: 1,
      stdout: stdout.writer,
      stderr: stderr.writer,
      runStep: async (name, { inheritStdio }) => {
        inheritFlags.push(inheritStdio);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`start:${name}`);
        await Promise.resolve();
        events.push(`end:${name}`);
        inFlight -= 1;
        return { ok: true, status: 0, signal: null, durationMs: 100, chunks: [] };
      },
    });

    expect(exitCode).toBe(0);
    expect(failures).toEqual([]);
    expect(maxInFlight).toBe(1);
    expect(inheritFlags).toEqual([true, true, true]);
    expect(events).toEqual(["start:first", "end:first", "start:second", "end:second", "start:third", "end:third"]);
  });

  it("spawns real pnpm steps and reports failure summary accurately", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-check-boundaries-test-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "boundaries-runner-fixture",
          scripts: {
            "pass-step": "node -e \"process.stdout.write('passed ok\\\\n')\"",
            "fail-step": "node -e \"process.stderr.write('failed detail\\\\n'); process.exit(2)\"",
          },
        }),
        "utf8",
      );
      const stdout = createCollector();
      const stderr = createCollector();
      const { exitCode, failures } = await runBoundarySteps(["pass-step", "fail-step"], {
        concurrency: 2,
        cwd: tmpDir,
        stdout: stdout.writer,
        stderr: stderr.writer,
      });

      expect(exitCode).toBe(1);
      expect(failures).toEqual(["fail-step"]);
      expect(stdout.read()).toContain("passed ok\n");
      expect(stdout.read()).toContain("check:boundaries: ok  pass-step");
      expect(stdout.read()).toContain("check:boundaries: FAILED  fail-step");
      expect(stderr.read()).toContain("failed detail\n");
      expect(stderr.read()).toContain("check:boundaries: 1 of 2 step(s) failed:\n");
      expect(stderr.read()).toContain("  fail-step   (reproduce with: pnpm --dir runtime run fail-step)\n");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
