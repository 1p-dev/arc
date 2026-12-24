#!/usr/bin/env node
/**
 * The `pnpm check` chain, minus the two steps that already have battery lanes.
 *
 * WHY THIS EXISTS. `pnpm check` is twenty-nine steps: five generator and pin
 * checks, the formatter, the plugin-sdk export sync, the type-check, oxlint,
 * and twenty bespoke boundary guards -- the extension/core import boundary, the
 * plugin-sdk subpath rules, the centralised path comparison, the wire header
 * names, the pairing account scope, and the rest. Every one of them is a rule
 * the type-check and the tests cannot see.
 *
 * Until 2026-09-06 `scripts/test-all.sh` ran none of it. `tc-runtime` covered
 * the type-check and `runtime-lint` covered oxlint (added the same week, itself
 * after the battery went green at fca91c87f with 27 lint errors standing on
 * main). The other twenty-seven ran only when a person typed `pnpm check`, and
 * three of them were RED on main when this lane measured them:
 * `check:pi-patch-pins` had been dead for three days with an
 * ERR_MODULE_NOT_FOUND, `lint:plugins:no-extension-test-core-imports` had two
 * feishu suites reaching past the bridge, and `lint:paths:comparison-centralised`
 * had a hand-rolled containment test two days old. A rule nothing runs is not a
 * rule.
 *
 * WHY IT IS DERIVED AND NOT A SECOND LIST. A copy of the chain would drift from
 * the chain, and the drift would be silent: a guard added to `check` next month
 * would simply not be in the battery, which is the hole this closes wearing a
 * different hat. So the list comes from `package.json`'s own `check` script, in
 * its own order, and a step added there is in the next battery with nothing
 * edited here.
 *
 * WHAT IT SKIPS, and only this: the steps whose own battery lane runs them. A
 * step that is neither skipped nor parseable as `pnpm <script>` REFUSES rather
 * than being guessed at -- the same fail-closed rule `scripts/ci/battery-plan.sh`
 * follows for an unknown lane.
 *
 * WHY IT DOES NOT STOP AT THE FIRST RED, unlike `check` itself: this is one CI
 * job whose exit code is its whole verdict, and a run that stops at step three
 * hides whatever twenty-four and twenty-six would have said. It runs them all
 * and lists every failure at the end.
 *
 *   node scripts/run-check-boundaries.mjs           run them (pool of 2)
 *   node scripts/run-check-boundaries.mjs --serial  run them one at a time
 *   node scripts/run-check-boundaries.mjs --list    print the derived list only
 *   CHECK_BOUNDARIES_SERIAL=1 node scripts/run-check-boundaries.mjs
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_CONCURRENCY = 2;
export const SERIAL_ENV_VAR = "CHECK_BOUNDARIES_SERIAL";

/**
 * The steps another battery lane already runs, and the lane that runs each.
 * Named with its owner so that removing a lane and forgetting this map is a
 * question someone has to answer, not a silent gap.
 */
export const OWNED_BY_ANOTHER_LANE = new Map([
  ["typecheck", "tc-runtime"],
  ["lint", "runtime-lint"],
]);

const STEP = /^pnpm ([A-Za-z0-9:_-]+)$/u;

/** The steps of `check`, in order, as script names. */
export function checkChainSteps(packageJsonText) {
  const scripts = JSON.parse(packageJsonText).scripts ?? {};
  const chain = scripts.check;
  if (typeof chain !== "string" || chain.trim() === "") {
    throw new Error("run-check-boundaries: package.json has no `check` script to derive from.");
  }
  return chain.split("&&").map((part) => {
    const step = part.trim();
    const match = STEP.exec(step);
    if (!match) {
      throw new Error(
        `run-check-boundaries: cannot read the check step \`${step}\`.\n` +
          "  Every step must be `pnpm <script>` so this lane can run it on its own.\n" +
          "  Guessing at a step would run something other than what `pnpm check` runs.",
      );
    }
    return match[1];
  });
}

/** Those steps minus the ones another lane owns. */
export function boundarySteps(packageJsonText) {
  return checkChainSteps(packageJsonText).filter((name) => !OWNED_BY_ANOTHER_LANE.has(name));
}

/** Pool size: 1 when `--serial` or `CHECK_BOUNDARIES_SERIAL=1|true` is set, else 2. */
export function resolveConcurrency(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--serial")) {
    return 1;
  }
  const raw = env?.[SERIAL_ENV_VAR]?.trim().toLowerCase();
  if (raw === "1" || raw === "true") {
    return 1;
  }
  return DEFAULT_CONCURRENCY;
}

/** Spawn `pnpm run <name>` and either inherit stdio (serial) or buffer chunks (pooled). */
export function runStepProcess(name, options = {}) {
  const cwd = options.cwd ?? RUNTIME_ROOT;
  const inheritStdio = options.inheritStdio ?? false;
  const activeChildren = options.activeChildren;

  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    let settled = false;

    const child = spawn("pnpm", ["run", name], {
      cwd,
      stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });

    activeChildren?.add(child);

    if (!inheritStdio) {
      child.stdout?.on("data", (chunk) => {
        chunks.push({ stream: "stdout", chunk });
      });
      child.stderr?.on("data", (chunk) => {
        chunks.push({ stream: "stderr", chunk });
      });
    }

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      activeChildren?.delete(child);
      resolve({
        ...result,
        durationMs: Date.now() - started,
        chunks,
      });
    };

    child.on("error", (err) => {
      const message = `run-check-boundaries: failed to spawn \`pnpm run ${name}\`: ${err.message}\n`;
      if (inheritStdio) {
        process.stderr.write(message);
      } else {
        chunks.push({ stream: "stderr", chunk: Buffer.from(message) });
      }
      finish({ ok: false, status: null, signal: null });
    });

    child.on("close", (code, signal) => {
      // A signal (a runner OOM-killing a step) has a null status, which `=== 0`
      // rejects and a truthiness test would not.
      finish({ ok: code === 0 && signal === null, status: code, signal });
    });
  });
}

function flushStepResult(entry, stdout, stderr) {
  const chunks = entry.chunks ?? [];
  if (chunks.length > 0) {
    for (const part of chunks) {
      const target = part.stream === "stderr" ? stderr : stdout;
      target.write(part.chunk);
    }
    const last = chunks[chunks.length - 1];
    const lastBuf = typeof last.chunk === "string" ? Buffer.from(last.chunk) : last.chunk;
    if (lastBuf.length > 0 && lastBuf[lastBuf.length - 1] !== 0x0a) {
      (last.stream === "stderr" ? stderr : stdout).write("\n");
    }
  }
  const seconds = (entry.durationMs / 1000).toFixed(1);
  stdout.write(`check:boundaries: ${entry.ok ? "ok" : "FAILED"}  ${entry.name}  ${seconds}s\n`);
}

/**
 * Run boundary steps serially (`concurrency === 1`) or in a fixed-size pool.
 *
 * In pooled mode each step's stdout/stderr is buffered and flushed as one
 * contiguous block in `steps` order so concurrent steps never interleave and
 * the log layout matches serial runs.
 */
export async function runBoundarySteps(steps, options = {}) {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const cwd = options.cwd ?? RUNTIME_ROOT;
  const activeChildren = options.activeChildren;
  const runStep = options.runStep ?? ((name, stepOpts) => runStepProcess(name, { cwd, activeChildren, ...stepOpts }));

  const failures = [];

  if (concurrency === 1) {
    for (const name of steps) {
      const result = await runStep(name, { inheritStdio: true });
      if (!result.ok) {
        failures.push(name);
      }
      flushStepResult({ name, ...result }, stdout, stderr);
    }
  } else {
    const completed = Array.from({ length: steps.length });
    let nextIndex = 0;
    let nextToPrint = 0;

    const drainOrdered = () => {
      while (nextToPrint < steps.length && completed[nextToPrint] !== undefined) {
        const entry = completed[nextToPrint];
        completed[nextToPrint] = undefined;
        if (!entry.ok) {
          failures.push(entry.name);
        }
        flushStepResult(entry, stdout, stderr);
        nextToPrint += 1;
      }
    };

    const worker = async () => {
      while (true) {
        const index = nextIndex;
        if (index >= steps.length) {
          return;
        }
        nextIndex += 1;
        const name = steps[index];
        const result = await runStep(name, { inheritStdio: false });
        completed[index] = { name, ...result };
        drainOrdered();
      }
    };

    const workerCount = Math.min(concurrency, steps.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  if (failures.length > 0) {
    stderr.write(`\ncheck:boundaries: ${failures.length} of ${steps.length} step(s) failed:\n`);
    for (const name of failures) {
      stderr.write(`  ${name}   (reproduce with: pnpm --dir runtime run ${name})\n`);
    }
    return { exitCode: 1, failures };
  }
  stdout.write(`\ncheck:boundaries: ok -- all ${steps.length} step(s) passed.\n`);
  return { exitCode: 0, failures };
}

async function main() {
  const packageJsonText = readFileSync(path.join(RUNTIME_ROOT, "package.json"), "utf8");
  const steps = boundarySteps(packageJsonText);

  if (process.argv.includes("--list")) {
    for (const step of steps) {
      console.log(step);
    }
    return 0;
  }

  const concurrency = resolveConcurrency(process.argv.slice(2), process.env);
  const mode = concurrency === 1 ? "serial" : `pool of ${concurrency}`;
  const skipped = checkChainSteps(packageJsonText).filter((name) => OWNED_BY_ANOTHER_LANE.has(name));
  console.log(`check:boundaries: ${steps.length} step(s) from \`pnpm check\` (${mode}).`);
  for (const name of skipped) {
    console.log(`  skipped: ${name} -- the ${OWNED_BY_ANOTHER_LANE.get(name)} lane runs it`);
  }

  const activeChildren = new Set();
  const forwardSignal = (signal) => {
    for (const child of activeChildren) {
      child.kill(signal);
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);

  try {
    const { exitCode } = await runBoundarySteps(steps, { concurrency, activeChildren });
    return exitCode;
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
  }
}

// Importable by its own test without running anything.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exit(code);
    },
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
