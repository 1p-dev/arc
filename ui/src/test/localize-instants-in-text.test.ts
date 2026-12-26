import { describe, expect, it } from "vitest";
import { formatAvailabilityUntil, localizeInstantsInText } from "@/lib/modelAvailability";

/** The runtime's reasons carry ISO instants; the Run on menus show them in the reader's own time. */

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const NOW = at(23, 14).getTime();
const clock = (date: Date) => formatAvailabilityUntil(date.getTime());
const waiting = (date: Date) => `Antigravity CLI's sign-in on studio-pc is waiting: at its limit until ${date.toISOString()}.`;

describe("localizeInstantsInText", () => {
  it("gives the clock alone for a time today", () => {
    const until = at(23, 17, 30);
    expect(localizeInstantsInText(waiting(until), NOW)).toBe(
      `Antigravity CLI's sign-in on studio-pc is waiting: at its limit until ${clock(until)}.`,
    );
  });

  it("adds the day for a time on another day", () => {
    const until = at(24, 9);
    expect(localizeInstantsInText(waiting(until), NOW)).toContain(`at its limit until tomorrow at ${clock(until)}.`);
    const later = at(26, 9);
    const weekday = later.toLocaleDateString(undefined, { weekday: "long" });
    expect(localizeInstantsInText(waiting(later), NOW)).toContain(`until ${weekday} at ${clock(later)}.`);
  });

  it("reads right after \"at\", and changes every time in the text", () => {
    const today = at(23, 17, 30);
    const tomorrow = at(24, 9);
    expect(localizeInstantsInText(`resets at ${today.toISOString()}, then at ${tomorrow.toISOString()}`, NOW)).toBe(
      `resets at ${clock(today)}, then tomorrow at ${clock(tomorrow)}`,
    );
  });

  it("leaves a text without a time as it is", () => {
    for (const text of ["", 'Account pool "Shop" does not allow Codex.', "Released 2026-12-23. At 17:30 it ends."]) {
      expect(localizeInstantsInText(text, NOW)).toBe(text);
    }
  });
});
