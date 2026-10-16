/**
 * The environment a test hands to a battery script it spawns: this process's
 * own, minus every input the battery gives a lane, plus what the test sets.
 *
 * tests-unit runs INSIDE a battery lane step, and `.github/workflows/battery.yml`
 * gives that step the battery's own inputs (`TEST_ALL_OUT`, `BATTERY_ROWS`, and
 * on a changed-files run `BATTERY_CHANGED_SINCE` and `TEST_ALL_CHANGED_FILES`).
 * A spawned `scripts/test-all.sh`, `battery-matrix.sh` or `battery-summary.sh`
 * reads those as its own, so on a changed-files battery the scripts under test
 * answered for the battery's change list instead of the fixture's: 14 tests in
 * the three `ci-*` files went red there and nowhere else (2026-10-16). A full
 * battery leaves both changed-files inputs empty, which is why a tag battery
 * never showed it. runtime/test/scripts/test-parallel.test.ts strips its
 * runner's inputs the same way.
 */
const BATTERY_INPUT = /^(?:TEST_ALL|BATTERY)_/u;

export function batteryFreeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!BATTERY_INPUT.test(name)) env[name] = value;
  }
  return { ...env, ...extra };
}
