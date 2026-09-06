#!/usr/bin/env node
/**
 * The `pnpm check` chain, minus the two steps that already have battery lanes.
 *
 * WHY THIS EXISTS. `pnpm check` is twenty-nine steps: five generator and pin
 * checks, the formatter, the plugin-sdk export sync, the type-check, oxlint,
 * and twenty bespoke boundary guards -- the extension/core import boundary, the
 * plugin-sdk subpath rules, the centralised path comparison, the wire header
 * names, the pairing account scope, and the rest. Every one of them is a rule
 * somebody wrote down after an incident.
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
 *   node scripts/run-check-boundaries.mjs           run them
 *   node scripts/run-check-boundaries.mjs --list    print the derived list only
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function main() {
  const packageJsonText = readFileSync(path.join(RUNTIME_ROOT, "package.json"), "utf8");
  const steps = boundarySteps(packageJsonText);

  if (process.argv.includes("--list")) {
    for (const step of steps) {
      console.log(step);
    }
    return 0;
  }

  const skipped = checkChainSteps(packageJsonText).filter((name) => OWNED_BY_ANOTHER_LANE.has(name));
  console.log(`check:boundaries: ${steps.length} step(s) from \`pnpm check\`.`);
  for (const name of skipped) {
    console.log(`  skipped: ${name} -- the ${OWNED_BY_ANOTHER_LANE.get(name)} lane runs it`);
  }

  const failures = [];
  for (const name of steps) {
    const started = Date.now();
    const result = spawnSync("pnpm", ["run", name], {
      cwd: RUNTIME_ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    // A signal (a runner OOM-killing a step) has a null status, which `!== 0`
    // catches and a truthiness test would not.
    const ok = result.status === 0;
    if (!ok) {
      failures.push(name);
    }
    console.log(`check:boundaries: ${ok ? "ok" : "FAILED"}  ${name}  ${seconds}s`);
  }

  if (failures.length > 0) {
    console.error(`\ncheck:boundaries: ${failures.length} of ${steps.length} step(s) failed:`);
    for (const name of failures) {
      console.error(`  ${name}   (reproduce with: pnpm --dir runtime run ${name})`);
    }
    return 1;
  }
  console.log(`\ncheck:boundaries: ok -- all ${steps.length} step(s) passed.`);
  return 0;
}

// Importable by its own test without running anything.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
