/**
 * The one time zone rule: strict on what it accepts, helpful on what it
 * refuses. Every write path to the operator card's `timezone` and the browser
 * hint go through `checkIanaTimeZone`, so these cases are the contract.
 */
import { describe, expect, it } from "vitest";
import { checkIanaTimeZone, IANA_TIME_ZONE_EXPECTED, INVALID_TIMEZONE_CODE } from "./iana-time-zone.js";

// Mid-September, when Malta keeps UTC+2 and New York UTC-4.
const SEPTEMBER = Date.UTC(2026, 8, 24, 12, 0, 0);

function offsetAt(zone: string, nowMs: number): string {
  return (
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(new Date(nowMs))
      .find((part) => part.type === "timeZoneName")?.value ?? ""
  );
}

describe("checkIanaTimeZone accepts a canonical IANA name, as written", () => {
  it.each(["Europe/Malta", "America/New_York", "Asia/Tokyo", "America/Argentina/Salta", "UTC"])("%s", (zone) => {
    expect(checkIanaTimeZone(zone)).toEqual({ ok: true, timeZone: zone });
  });

  it("accepts a renamed city's IANA name even where this ICU lists the old spelling", () => {
    // `Asia/Kolkata` is the IANA name; an older ICU lists it as `Asia/Calcutta`.
    // A browser's picker and this runtime can disagree, and both are real names.
    expect(checkIanaTimeZone("Asia/Kolkata")).toEqual({ ok: true, timeZone: "Asia/Kolkata" });
    expect(checkIanaTimeZone("Europe/Kyiv")).toEqual({ ok: true, timeZone: "Europe/Kyiv" });
  });
});

describe("checkIanaTimeZone refuses everything else, naming the form and the nearest zones", () => {
  it.each([
    ["CET", "an abbreviation"],
    ["EST", "an abbreviation"],
    ["GMT+2", "an offset"],
    ["UTC+02:00", "an offset"],
    ["+02:00", "a bare offset"],
    ["Etc/GMT-2", "a fixed-offset zone"],
    ["Etc/UTC", "UTC under another name"],
    ["Malta", "a bare city"],
    ["US/Eastern", "a legacy alias outside a region"],
    ["europe/malta", "the wrong case"],
    ["Asia/KOLKATA", "the wrong case"],
    ["Europe/Malta ", "trailing space"],
    ["Europe/Atlantis", "no such zone"],
    ["", "empty"],
  ])("%s (%s)", (value) => {
    const check = checkIanaTimeZone(value, { nowMs: SEPTEMBER });
    expect(check.ok).toBe(false);
    if (check.ok) {
      return;
    }
    expect(check.code).toBe(INVALID_TIMEZONE_CODE);
    expect(check.expected).toBe(IANA_TIME_ZONE_EXPECTED);
    expect(check.message).toContain(IANA_TIME_ZONE_EXPECTED);
    // Every suggestion is itself accepted: a model that takes one succeeds.
    for (const zone of check.suggestions) {
      expect(checkIanaTimeZone(zone).ok).toBe(true);
    }
    expect(check.suggestions.length).toBeLessThanOrEqual(5);
  });

  it("refuses a value that is not a string at all", () => {
    for (const value of [undefined, null, 2, { zone: "Europe/Malta" }]) {
      expect(checkIanaTimeZone(value)).toMatchObject({ ok: false, code: INVALID_TIMEZONE_CODE });
    }
  });

  it("suggests the city a bare name or a misspelling means", () => {
    const bare = checkIanaTimeZone("Malta", { nowMs: SEPTEMBER });
    expect(!bare.ok && bare.suggestions[0]).toBe("Europe/Malta");
    const cased = checkIanaTimeZone("europe/malta", { nowMs: SEPTEMBER });
    expect(!cased.ok && cased.suggestions[0]).toBe("Europe/Malta");
    const typo = checkIanaTimeZone("Europe/Londn", { nowMs: SEPTEMBER });
    expect(!typo.ok && typo.suggestions).toContain("Europe/London");
    const spaced = checkIanaTimeZone("new york", { nowMs: SEPTEMBER });
    expect(!spaced.ok && spaced.suggestions[0]).toBe("America/New_York");
  });

  it("suggests zones at the offset an offset or abbreviation names, the browser's hint first", () => {
    const offset = checkIanaTimeZone("GMT+2", { nowMs: SEPTEMBER, hint: "Europe/Malta" });
    expect(offset.ok).toBe(false);
    if (offset.ok) {
      return;
    }
    expect(offset.suggestions[0]).toBe("Europe/Malta");
    // Read as a person means it: UTC+2, not POSIX's inverted sign.
    for (const zone of offset.suggestions) {
      expect(offsetAt(zone, SEPTEMBER)).toBe("GMT+02:00");
    }
    const abbreviation = checkIanaTimeZone("CET", { nowMs: SEPTEMBER });
    expect(!abbreviation.ok && abbreviation.suggestions.length).toBeGreaterThan(0);
    const alias = checkIanaTimeZone("US/Eastern", { nowMs: SEPTEMBER });
    expect(!alias.ok && alias.suggestions[0]).toBe("America/New_York");
  });

  it("offers UTC for UTC under another name", () => {
    const check = checkIanaTimeZone("Etc/UTC", { nowMs: SEPTEMBER });
    expect(!check.ok && check.suggestions[0]).toBe("UTC");
  });
});
