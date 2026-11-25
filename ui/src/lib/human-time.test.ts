import { afterAll, describe, expect, it } from "vitest";
import { humanDateTime, humanStamp, humanTime } from "@/lib/human-time";

/**
 * Human time on its own; its twin in the live arc app is held to it by `src/test/human-time-parity.test.ts`. The words
 * follow the viewer's own calendar, so the zone is pinned, and the moments are made from local fields as well, so they
 * hold in a zone the pin did not reach.
 */

const ZONE = process.env.TZ;
process.env.TZ = "Europe/Malta";
afterAll(() => {
  if (ZONE === undefined) delete process.env.TZ;
  else process.env.TZ = ZONE;
});

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** Wednesday 25 Nov 2026, 14:21:05, local. */
const NOW = new Date(2026, 10, 25, 14, 21, 5).getTime();

describe("humanTime", () => {
  it("says a recent moment by how long ago it was", () => {
    expect(humanTime(NOW, NOW)).toBe("just now");
    expect(humanTime(NOW - 59 * SEC, NOW)).toBe("just now");
    expect(humanTime(NOW - MIN, NOW)).toBe("1 min ago");
    expect(humanTime(NOW - 2 * MIN, NOW)).toBe("2 min ago");
    expect(humanTime(NOW - 59 * MIN - 59 * SEC, NOW)).toBe("59 min ago");
    expect(humanTime(NOW - HOUR, NOW)).toBe("an hour ago");
    expect(humanTime(NOW - 119 * MIN - 59 * SEC, NOW)).toBe("an hour ago");
  });

  it("says an older moment by its day, with the clock today and yesterday", () => {
    expect(humanTime(NOW - 2 * HOUR, NOW)).toBe("today 12:21");
    expect(humanTime(new Date(2026, 10, 25, 7, 4).getTime(), NOW)).toBe("today 07:04");
    expect(humanTime(new Date(2026, 10, 24, 23, 59).getTime(), NOW)).toBe("yesterday 23:59");
    expect(humanTime(new Date(2026, 10, 24, 0, 0).getTime(), NOW)).toBe("yesterday 00:00");
    expect(humanTime(new Date(2026, 10, 23, 23, 59).getTime(), NOW)).toBe("Mon 23 Nov");
    expect(humanTime(new Date(2026, 1, 9, 12, 0).getTime(), NOW)).toBe("Mon 9 Feb");
    expect(humanTime(new Date(2025, 11, 31, 12, 0).getTime(), NOW)).toBe("31 Dec 2025");
    expect(humanTime(new Date(2019, 4, 3, 12, 0).getTime(), NOW)).toBe("3 May 2019");
  });

  it("says yesterday across a month's and a year's end", () => {
    expect(humanTime(new Date(2026, 10, 30, 21, 15).getTime(), new Date(2026, 11, 1, 9, 0).getTime())).toBe("yesterday 21:15");
    expect(humanTime(new Date(2025, 11, 31, 21, 15).getTime(), new Date(2026, 0, 1, 9, 0).getTime())).toBe("yesterday 21:15");
  });

  it("says a moment after now, a clock out of step, as just now", () => {
    expect(humanTime(NOW + 5 * SEC, NOW)).toBe("just now");
    expect(humanTime(NOW + 3 * HOUR, NOW)).toBe("just now");
  });

  it("reads now from the clock when it is not given", () => {
    expect(humanTime(Date.now() - 5 * MIN)).toBe("5 min ago");
  });

  it("says nothing for what is not a moment", () => {
    for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY, 1e20, null, undefined, "2026-11-25"] as unknown as number[]) {
      expect([bad, humanTime(bad, NOW), humanStamp(bad), humanDateTime(bad)]).toEqual([bad, "", "", ""]);
    }
  });
});

describe("humanStamp", () => {
  it("is the exact moment, for a hover: weekday, day, month, year and the clock to the second", () => {
    expect(humanStamp(NOW)).toBe("Wed 25 Nov 2026, 14:21:05");
    expect(humanStamp(new Date(2025, 0, 4, 9, 3, 7).getTime())).toBe("Sat 4 Jan 2025, 09:03:07");
  });
});

describe("humanDateTime", () => {
  it("is the moment for a <time datetime>, as the machine reads it", () => {
    expect(humanDateTime(NOW)).toBe(new Date(NOW).toISOString());
  });
});
