/**
 * A guard against the SEVENTH copy.
 *
 * {971}'s suggestion, and the right one: the useful assertion here is not
 * another correct-output case but something that fails when a new duration
 * string is formatted outside `lib/duration`. This rule had six independent
 * implementations across the meter surfaces -- `formatCooldownRemaining`,
 * `compactDuration`, its countdown twin, `formatResetTime`, the composer's
 * ring, and a hand-rolled "valid for 8h 5m" inside a click handler. Three
 * separate commits each fixed the copies their author happened to know about,
 * and the operator kept finding the next one on localhost:3248.
 *
 * The check is deliberately about TIME ARITHMETIC rather than about formatting.
 * Detecting "is this string a duration" needs a parser and would miss the
 * interesting cases anyway; dividing by an hour or a minute is unambiguous, is
 * what every copy did, and is easy to grep. A new hit is not automatically a
 * bug -- it is a decision someone has to make out loud, either by routing
 * through `lib/duration` or by adding the file here with a reason.
 *
 * Scope is the meter surfaces, not the whole app. Other pages format their own
 * relative times and consolidating those was never in this brief; widening the
 * scan would turn a guard into a backlog.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const UI_SRC = path.resolve(__dirname, "..");

/** Surfaces that show a meter, a countdown, or an elapsed time to the operator. */
const WATCHED = [
  "components/UsageBar.tsx",
  "components/ProviderDetailModal.tsx",
  "components/provider-detail/AccountUsage.tsx",
  "components/provider-detail/account-facts.ts",
  "components/ModelInfoModal.tsx",
  "components/chat/UsageCommandButton.tsx",
  "components/chat/ContextUsageIndicator.tsx",
  "components/settings/ProvidersSection.tsx",
  "gateway/providerUsage.ts",
  "lib/modelAvailability.ts",
];

/**
 * Time arithmetic: dividing or modding by a minute, an hour or a day. The
 * shapes every one of the six copies used.
 *
 * `60 * 60_000` as a DURATION CONSTANT (e.g. "For 2 hours" menu items) is not
 * arithmetic on an elapsed span, so only division and remainder count.
 */
const TIME_MATH = /[/%]\s*\(?\s*(?:60_?000|3_?600_?000|86_?400_?000|1000\s*\*\s*60)/;

function readIfPresent(rel: string): string | null {
  const full = path.join(UI_SRC, rel);
  try {
    if (!statSync(full).isFile()) return null;
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

describe("one owner for durations", () => {
  it("keeps time arithmetic out of the meter surfaces", () => {
    const offenders: string[] = [];
    for (const rel of WATCHED) {
      const source = readIfPresent(rel);
      // A watched file that has moved or been renamed must not silently stop
      // being watched: that is how a guard rots into decoration.
      expect(source, `watched file is missing: ${rel}`).not.toBeNull();
      source!.split("\n").forEach((line, i) => {
        if (TIME_MATH.test(line)) offenders.push(`${rel}:${i + 1}  ${line.trim()}`);
      });
    }

    expect(
      offenders,
      `Duration arithmetic outside lib/duration.\n\n` +
        `Route it through formatTimeUntil / formatTimeSince / formatDurationSpan,\n` +
        `or add the file to WATCHED's exemptions with a reason.\n\n` +
        offenders.join("\n"),
    ).toEqual([]);
  });

  // The guard is only worth anything if the thing it guards exists where it
  // says. A rename of lib/duration would otherwise leave a scan that passes
  // while every consumer has quietly reimplemented the rule again.
  it("finds the owner it is protecting", () => {
    const owner = readIfPresent("lib/duration.ts");
    expect(owner).not.toBeNull();
    for (const fn of ["formatDurationSpan", "formatTimeUntil", "formatTimeSince"]) {
      expect(owner).toContain(`export function ${fn}`);
    }
  });

  // Proves the pattern can fail, so a green run means "no arithmetic found"
  // rather than "the regex never matches anything".
  it("actually detects the shapes the six copies used", () => {
    expect(TIME_MATH.test("const mins = Math.floor(diffMs / 60_000);")).toBe(true);
    expect(TIME_MATH.test("const h = Math.floor(ms / 3_600_000);")).toBe(true);
    expect(TIME_MATH.test("const m = Math.round((ms % 3_600_000) / 60000);")).toBe(true);
    expect(TIME_MATH.test("const s = Math.floor(ms / (1000 * 60));")).toBe(true);
    // ...and does not fire on a duration CONSTANT, which is not a span being
    // decomposed for display.
    expect(TIME_MATH.test('{ label: "For 2 hours", durationMs: 2 * 60 * 60_000 },')).toBe(false);
  });
});
