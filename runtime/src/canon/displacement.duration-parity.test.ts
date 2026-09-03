// The runtime's "how long is left" phrasing and the UI's meter labels are two
// implementations of ONE rule, in packages with no import path between them.
//
// The UI file that owns the rule (ui/src/lib/duration.ts) exists because there
// were once four copies of it that disagreed, three of them rendering a bare
// "1d" for anything between 24 and 47 hours. The runtime then became a fifth
// copy that stopped at hours, which is how the live mai card of 2026-08-31 came
// to read "rate-limited, about 572 hours to go" -- the right number in a unit
// nobody can act on.
//
// So this pin does not compare prose. It runs BOTH implementations over the
// same spans and compares the units each one names, which is the part that must
// never drift; wording, "about", and the choice of words for one are free to
// differ. The UI module is loaded by a computed path so the runtime's
// type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { describeTraceReason } from "./displacement.js";
import { formatApproxDuration } from "./duration.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDurationModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "duration.ts");

let formatDurationSpan: (ms: number, style: "countdown" | "elapsed") => string;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Every span whose rendering this rule has ever got wrong, plus the live one. */
const SPANS: Array<{ label: string; ms: number }> = [
  { label: "30 seconds", ms: 30_000 },
  { label: "9 minutes", ms: 9 * MINUTE },
  { label: "59 minutes", ms: 59 * MINUTE },
  { label: "1 hour", ms: HOUR },
  { label: "90 minutes", ms: 90 * MINUTE },
  { label: "23 hours", ms: 23 * HOUR },
  { label: "just under a day", ms: 24 * HOUR - MINUTE },
  { label: "1 day", ms: 24 * HOUR },
  { label: "25 hours", ms: 25 * HOUR },
  { label: "just under 2 days", ms: 48 * HOUR - MINUTE },
  { label: "2 days", ms: 48 * HOUR },
  { label: "the live mai span (571.56h)", ms: Math.round(571.56 * HOUR) },
  { label: "24 days", ms: 24 * 24 * HOUR },
];

/**
 * The units a label names, as {days, hours, minutes}, with zero components
 * dropped. The UI keeps "1d 0h" so a ticking meter's shape does not flicker; a
 * one-shot error sentence has no shape to keep, and says "about a day". That is
 * the ONE difference the two are allowed, and dropping zeroes is the rule that
 * expresses it rather than a special case for that value.
 */
function units(label: string): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (unit: string, value: number) => {
    if (value !== 0) {
      out[unit] = value;
    }
  };
  for (const [, value, unit] of label.matchAll(/(\d+)\s*(d|h|m|day|hour|minute)/gu)) {
    const key = unit.startsWith("d") ? "days" : unit.startsWith("h") ? "hours" : "minutes";
    add(key, Number(value));
  }
  // The prose spells the singular out: "a day", "an hour", "a minute".
  if (/\ba day\b/u.test(label)) {
    add("days", 1);
  }
  if (/\ban hour\b/u.test(label)) {
    add("hours", 1);
  }
  if (/\ba minute\b/u.test(label)) {
    add("minutes", 1);
  }
  return out;
}

/** The runtime phrase, reached the way production reaches it. */
function gatewayPhrase(ms: number): string {
  const now = 1_700_000_000_000;
  return describeTraceReason("rate_limit", { until: now + ms, now });
}

beforeAll(async () => {
  const mod = (await import(/* @vite-ignore */ uiDurationModule)) as {
    formatDurationSpan: typeof formatDurationSpan;
  };
  formatDurationSpan = mod.formatDurationSpan;
});

describe("the gateway phrase and the UI meter name the same units", () => {
  it("loads the UI helper (control: the parity check has something to compare)", () => {
    expect(typeof formatDurationSpan).toBe("function");
    expect(formatDurationSpan(90 * MINUTE, "countdown")).toBe("1h 30m");
  });

  // The canon owner against the UI copy: the two implementations of the rule.
  it.each(SPANS)("agrees on $label", ({ ms }) => {
    expect(units(formatApproxDuration(ms))).toEqual(units(formatDurationSpan(ms, "countdown")));
  });

  // ...and the composed sentence, so a caller cannot reintroduce its own copy
  // between the owner and the operator.
  it.each(SPANS)("composes $label from the owner", ({ ms }) => {
    expect(units(gatewayPhrase(ms))).toEqual(units(formatApproxDuration(ms)));
  });

  // The bytes the operator actually sees, for the span that prompted this.
  it("renders the live mai span in days", () => {
    expect(gatewayPhrase(Math.round(571.56 * HOUR))).toBe("rate-limited, about 23 days to go");
  });

  it("keeps hours only inside the final day", () => {
    expect(gatewayPhrase(25 * HOUR)).toBe("rate-limited, about a day and 1 hour to go");
    expect(gatewayPhrase(47 * HOUR)).toBe("rate-limited, about a day and 23 hours to go");
    expect(gatewayPhrase(48 * HOUR)).toBe("rate-limited, about 2 days to go");
    expect(gatewayPhrase(72 * HOUR)).toBe("rate-limited, about 3 days to go");
  });

  it("still says the small spans the way it always did", () => {
    expect(gatewayPhrase(30_000)).toBe("rate-limited, about a minute to go");
    expect(gatewayPhrase(9 * MINUTE)).toBe("rate-limited, about 9 minutes to go");
    expect(gatewayPhrase(HOUR)).toBe("rate-limited, about an hour to go");
  });

  it("says nothing about duration when the span has passed", () => {
    const now = 1_700_000_000_000;
    expect(describeTraceReason("rate_limit", { until: now - 1, now })).toBe("rate-limited");
  });
});
