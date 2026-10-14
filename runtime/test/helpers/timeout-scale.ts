/**
 * The per-lane test timeout multiplier (agency-agent#692).
 *
 * A family of tests goes red on the GitHub-hosted 4-vCPU runners and green on
 * the 6-core dev box at the same sha, every one of them with
 * `Test timed out in 120000ms` or a self-measured budget overrun. Seven files
 * across both Release batteries of 2026-09-03. The battery's verdict was
 * therefore NOT CLEAN on every run, which hid the real reds among them: the tag
 * run had three code rows inside eight red lanes.
 *
 * THE MEASUREMENT, because the multiplier must be one and not a guess. The one
 * test that measures its own cost is
 * `src/plugins/provider-resolution-timing.probe.test.ts`, and it ran inside a
 * full battery on both machines at 2026-09-03:
 *
 *   dev box (6 cores, run 20260903T052656Z)   24,435 ms
 *   hosted runner (4 vCPU, run 33784096559)   60,123 ms      = 2.46x
 *
 * Two lane aggregates from the same pair of runs agree: runtime-auto-reply's
 * `tests` total went 669.6s -> 1651.0s (2.47x) and runtime-extensions' went
 * 509.7s -> 704.9s (1.38x). So 2.5x is the worst measured ratio, and the
 * runtime lanes are set at 3 to sit above it with margin.
 *
 * WHAT THIS IS NOT. It does not raise a budget locally: unset means 1, which is
 * the dev box, the deploy hosts and anybody's laptop. A budget that grows
 * everywhere stops catching the defect it was written for, and the probe's
 * budget in particular has to stay well under the 183s regression it exists to
 * find. Scaled by 3 it is 180s against a 60s healthy runner reading, which is
 * the same relative headroom the local 60s budget has over its 24s reading.
 *
 * A scale below 1 is REFUSED rather than clamped. Tightening a budget from the
 * environment would invent reds that no code caused, which is the failure this
 * whole change is about, pointed the other way.
 */

/** The env the workflow sets. New name, so there is no legacy spelling. */
export const TEST_TIMEOUT_SCALE_ENV = "PLAYER_ONE_TEST_TIMEOUT_SCALE";

/**
 * Above this, a budget stops being a budget. A typo (`30` for `3`) would push
 * the 120s test timeout past an hour and the probe's past the regression it
 * guards, and nothing would ever fail again -- silently, which is the worst
 * shape of all. Refuse instead.
 */
const MAX_SCALE = 10;

export function resolveTestTimeoutScale(env: Record<string, string | undefined> = process.env): number {
  const raw = env[TEST_TIMEOUT_SCALE_ENV]?.trim();
  if (!raw) {
    return 1;
  }
  const value = Number(raw);
  // Loud, not lenient. This is set by CI; a value that silently falls back to 1
  // restores the exact timeouts the variable exists to remove, and the run
  // reports them as test failures with nothing saying the dial was ignored.
  if (!Number.isFinite(value)) {
    throw new TypeError(`${TEST_TIMEOUT_SCALE_ENV} must be a number, got ${JSON.stringify(raw)}`);
  }
  if (value < 1) {
    throw new RangeError(
      `${TEST_TIMEOUT_SCALE_ENV} must be at least 1 (it may only widen a budget, never tighten one), got ${raw}`,
    );
  }
  if (value > MAX_SCALE) {
    throw new RangeError(`${TEST_TIMEOUT_SCALE_ENV} must be at most ${MAX_SCALE}, got ${raw}`);
  }
  return value;
}

/** A millisecond budget widened by the current scale. Whole milliseconds. */
export function scaleTestTimeout(milliseconds: number, env: Record<string, string | undefined> = process.env): number {
  return Math.round(milliseconds * resolveTestTimeoutScale(env));
}
