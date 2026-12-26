import { describe, expect, it } from "vitest";
import {
  expiryWords,
  fullWindowRefill,
  notUsableWords,
  ownSiteLinkWords,
  refillsWords,
  resetMarkWords,
  resetName,
  withoutItWords,
} from "@/components/limit-resets/limit-reset-words";
import { standingAttempt } from "@/gateway/limitResetAttempts";
import { nextReset, readLimitResets, usableResetCount } from "@/gateway/limitResets";
import { formatLocalDayAtTime } from "@/lib/duration";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 5, 10, 12, 0).getTime();

const reset = (extra: Record<string, unknown> = {}) => ({
  id: "r1",
  left: 1,
  refills: ["5h", "Week"],
  usableNow: true,
  ...extra,
});
const answer = (extra: Record<string, unknown> = {}) => ({ count: 1, use: "arc", resets: [reset()], ...extra });

describe("reading an account's limit resets", () => {
  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a list", []],
    ["words", "2"],
    ["no count", { use: "arc", resets: [reset()] }],
    ["a count of 0", answer({ count: 0 })],
    ["a negative count", answer({ count: -1 })],
    ["a count in words", answer({ count: "1" })],
    ["a count that is not whole", answer({ count: 1.5 })],
  ])("shows nothing for %s", (_name, value) => {
    expect(readLimitResets(value, NOW)).toBeUndefined();
  });

  it("keeps the count when the list is missing or unreadable", () => {
    expect(readLimitResets({ count: 2, use: "arc" }, NOW)).toEqual({ count: 2, use: "arc", resets: [] });
    expect(
      readLimitResets(answer({ count: 2, resets: [null, 4, {}, reset({ id: "" }), reset({ left: 0 })] }), NOW)?.resets,
    ).toEqual([]);
  });

  it("says Arc can use them only for a plain arc", () => {
    expect(readLimitResets(answer(), NOW)?.use).toBe("arc");
    for (const use of [undefined, "link", "ARC", true]) expect(readLimitResets(answer({ use }), NOW)?.use).toBe("link");
  });

  it("takes only a plain true as usable, and drops a reason it doesn't know", () => {
    const read = readLimitResets(answer({ resets: [reset({ usableNow: "true", reason: "something_new" })] }), NOW);
    expect(read?.resets[0]?.usableNow).toBe(false);
    expect(read?.resets[0]).not.toHaveProperty("reason");
  });

  it("puts the first to expire first and those with no expiry last", () => {
    const read = readLimitResets(
      answer({
        count: 3,
        resets: [
          reset({ id: "none" }),
          reset({ id: "late", expiresAt: NOW + 9 * DAY }),
          reset({ id: "soon", expiresAt: NOW + DAY }),
        ],
      }),
      NOW,
    );
    expect(read?.resets.map((entry) => entry.id)).toEqual(["soon", "late", "none"]);
  });

  it("drops an expired reset from the list and the count, and shows nothing when it was the last", () => {
    const gone = reset({ id: "gone", expiresAt: NOW });
    expect(readLimitResets(answer({ count: 2, resets: [gone, reset()] }), NOW)).toMatchObject({
      count: 1,
      resets: [{ id: "r1" }],
    });
    expect(readLimitResets(answer({ resets: [gone] }), NOW)).toBeUndefined();
  });

  it("picks the first to expire that can be used now, else the first to expire", () => {
    const early = reset({ id: "early", expiresAt: NOW + DAY, usableNow: false });
    const later = reset({ id: "later", expiresAt: NOW + 2 * DAY });
    const both = readLimitResets(answer({ count: 2, resets: [later, early] }), NOW)!;
    expect(nextReset(both)?.id).toBe("later");
    expect(usableResetCount(both)).toBe(1);
    expect(nextReset(readLimitResets(answer({ resets: [early] }), NOW)!)?.id).toBe("early");
  });
});

describe("which attempt stands", () => {
  const ids = { resetId: "r1", attemptId: "a1", startedAt: NOW };
  const used = { ...ids, phase: "used" as const, answeredAt: NOW, account: "free" as const };
  const reported = { resetId: "r1", attemptId: "a1", retryUntil: NOW + HOUR };

  it("lets an outcome stand over a report of the same attempt, but not of another", () => {
    expect(standingAttempt(used, reported, NOW - 1, NOW)?.phase).toBe("used");
    expect(standingAttempt(used, { ...reported, attemptId: "a2" }, NOW - 1, NOW)).toMatchObject({ attemptId: "a2" });
  });

  it("ends an attempt that can't be repeated only on a reading taken after that", () => {
    const unconfirmed = { ...ids, phase: "unconfirmed" as const, retryUntil: NOW };
    expect(standingAttempt(unconfirmed, undefined, NOW, NOW + 1)?.phase).toBe("unconfirmed");
    expect(standingAttempt(unconfirmed, undefined, NOW + 1, NOW + 1)).toBeUndefined();
  });

  it("keeps a running attempt whatever is reported, and lets an outcome go after a while", () => {
    expect(standingAttempt({ ...ids, phase: "running" }, reported, NOW + 1, NOW + DAY)?.phase).toBe("running");
    expect(standingAttempt(used, undefined, NOW, NOW + HOUR)).toBeUndefined();
  });
});

describe("the words for a limit reset", () => {
  const mark = (value: unknown) => resetMarkWords(readLimitResets(value, NOW)!);

  it("marks the row by how many there are and whether they can be used", () => {
    expect(mark(answer())).toBe("1 reset ready");
    expect(mark(answer({ count: 3, resets: [reset({ left: 3 })] }))).toBe("3 resets ready");
    expect(mark(answer({ resets: [reset({ usableNow: false })] }))).toBe("1 reset");
    expect(mark(answer({ count: 3, resets: [reset(), reset({ id: "r2", left: 2, usableNow: false })] }))).toBe(
      "1 of 3 resets ready",
    );
  });

  it("names a reset by the provider's label, else plainly", () => {
    expect(resetName({ label: "Welcome reset" })).toBe("Welcome reset");
    expect(resetName({})).toBe("Limit reset");
  });

  it("says what it refills only when the provider does", () => {
    expect(refillsWords(["5h", "Week", "Extra model"])).toBe("Refills 5-hour, week and Extra model");
    expect(refillsWords([])).toBeUndefined();
  });

  it("says when there is no expiry date", () => {
    expect(expiryWords({})).toBe("No expiry date");
    expect(expiryWords({ expiresAt: NOW + DAY })).toMatch(/^Expires .*11/);
  });

  it("says a full limit is needed only for not_at_limit", () => {
    expect(notUsableWords({ reason: "not_at_limit" }, "Northwind", NOW).text).toContain(
      "Northwind allows it once a limit is full",
    );
    for (const reason of ["paused", "wait", "not_eligible", undefined] as const) {
      expect(notUsableWords({ reason }, "Northwind", NOW).text).not.toContain("limit is full");
    }
  });

  it("says when a waiting reset can be used, and falls back to the plain line", () => {
    expect(notUsableWords({ reason: "wait", waitUntil: NOW + DAY }, "Northwind", NOW).text).toBe(
      `Northwind allows it ${formatLocalDayAtTime(NOW + DAY, NOW)}.`,
    );
    for (const odd of [{ reason: "wait" as const }, { reason: "wait" as const, waitUntil: NOW - 1 }, {}]) {
      expect(notUsableWords(odd, "Northwind", NOW)).toEqual({ text: "Can't be used right now." });
    }
  });

  it("says today, tomorrow, then the day", () => {
    expect(formatLocalDayAtTime(NOW + HOUR, NOW)).toMatch(/^today at /);
    expect(formatLocalDayAtTime(NOW + DAY, NOW)).toMatch(/^tomorrow at /);
    expect(formatLocalDayAtTime(NOW + 4 * DAY, NOW)).toMatch(/^on .*14.* at /);
  });

  it("takes the full limit that refills last, a one-model limit only when it is the only full one", () => {
    const week = { label: "Week", usedPercent: 100, resetAt: NOW + 3 * DAY };
    const model = { label: "Extra model", usedPercent: 100, resetAt: NOW + 5 * DAY, accountWide: false };
    const short = { label: "5h", usedPercent: 100, resetAt: NOW + HOUR };
    expect(fullWindowRefill([short, week, model], NOW)?.label).toBe("Week");
    expect(fullWindowRefill([short], NOW)?.label).toBe("5h");
    expect(fullWindowRefill([], NOW)).toBeUndefined();
    expect(fullWindowRefill([model], NOW)?.label).toBe("Extra model");
    expect(fullWindowRefill([{ ...week, usedPercent: 99 }], NOW)).toBeUndefined();
    expect(fullWindowRefill([{ ...week, resetAt: undefined }], NOW)).toBeUndefined();
    expect(withoutItWords({ label: "5h", at: NOW + HOUR }, NOW)).toMatch(
      /^Without it, the 5-hour limit refills by itself today at /,
    );
    expect(withoutItWords({ label: "Week", at: NOW + 3 * DAY }, NOW)).toMatch(
      /^Without it, the week refills by itself on /,
    );
  });

  it("words the link from its address, leaving out a path that isn't plain words", () => {
    expect(ownSiteLinkWords("https://example.com/settings/usage")).toBe("Open example.com Settings, Usage");
    expect(ownSiteLinkWords("https://www.example.com/")).toBe("Open example.com");
    expect(ownSiteLinkWords("https://example.com/a1/%20x?y=1")).toBe("Open example.com");
  });
});
