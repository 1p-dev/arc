import { describe, expect, it } from "vitest";
import {
  addCodexResetDetails,
  currentLimitResets,
  readLimitResetId,
  readLimitResetLabel,
} from "./provider-usage.limit-resets.js";
import { parseCodexUsagePayload } from "./provider-usage.parsers.js";
import type { ProviderLimitResets } from "./provider-usage.types.js";

const NOW = Date.parse("2026-12-22T22:00:00Z");
const SOON = "2026-12-25T08:00:00Z";
const LATER = "2027-01-10T08:00:00Z";

describe("ChatGPT's limit resets", () => {
  const windows = [
    { label: "5h", usedPercent: 100 },
    { label: "Week", usedPercent: 60 },
    { label: "Code review · Week", usedPercent: 5, accountWide: false },
  ];
  const counted: ProviderLimitResets = {
    count: 3,
    use: "arc",
    linkUrl: "https://chatgpt.com/settings/usage",
    resets: [],
    readAt: NOW,
  };
  const credit = (overrides: Record<string, unknown> = {}) => ({
    id: "credit-1",
    reset_type: "codex_rate_limits",
    status: "available",
    granted_at: "2026-12-01T00:00:00Z",
    expires_at: LATER,
    title: "Full reset (Weekly + 5 hr)",
    ...overrides,
  });

  it("takes the count from the usage answer, and shows nothing for none or an unreadable count", () => {
    const count = (block: unknown) => parseCodexUsagePayload({ rate_limit_reset_credits: block }, NOW).limitResets;
    expect(count({ available_count: 3 })).toEqual(counted);
    for (const block of [
      undefined,
      null,
      [],
      {},
      { available_count: 0 },
      { available_count: -1 },
      { available_count: "3" },
    ]) {
      expect(count(block)).toBeUndefined();
    }
  });

  it("lists the available credits, soonest expiry first and those without one last", () => {
    const detailed = addCodexResetDetails(
      counted,
      {
        available_count: 3,
        credits: [
          credit({ id: "credit-open", expires_at: null, title: null }),
          credit(),
          credit({ id: "credit-soon", expires_at: SOON, reset_type: "something_new" }),
          credit({ id: "credit-spent", status: "redeemed" }),
          credit({ id: "credit-busy", status: "redeeming" }),
          credit({ id: "credit-old", expires_at: "2026-12-01T00:00:00Z" }),
        ],
      },
      { windows, now: NOW },
    );
    expect(detailed?.count).toBe(3);
    expect(detailed?.resets).toEqual([
      {
        id: "credit-soon",
        label: "Full reset (Weekly + 5 hr)",
        expiresAt: Date.parse(SOON),
        left: 1,
        refills: [],
        usableNow: true,
      },
      {
        id: "credit-1",
        label: "Full reset (Weekly + 5 hr)",
        expiresAt: Date.parse(LATER),
        left: 1,
        refills: ["5h", "Week"],
        usableNow: true,
      },
      { id: "credit-open", left: 1, refills: ["5h", "Week"], usableNow: true },
    ]);
  });

  it("keeps the count when the list can't be read, and drops it when the list says none are left", () => {
    for (const payload of [undefined, null, "x", {}, { credits: "x" }]) {
      expect(addCodexResetDetails(counted, payload, { windows, now: NOW })).toEqual(counted);
    }
    expect(addCodexResetDetails(counted, { available_count: 0, credits: [] }, { windows, now: NOW })).toBeUndefined();
  });

  it("never lists more than the count", () => {
    const credits = [credit(), credit({ id: "credit-2" })];
    expect(addCodexResetDetails(counted, { available_count: 1, credits }, { windows, now: NOW })).toMatchObject({
      count: 1,
      resets: [{ id: "credit-1" }],
    });
  });
});

describe("resets held since an earlier reading", () => {
  it("drops one that has expired, and its count", () => {
    const reset = (id: string, expiresAt: number) => ({ id, expiresAt, left: 1, refills: [], usableNow: true });
    const held: ProviderLimitResets = {
      count: 2,
      use: "link",
      resets: [reset("soon", Date.parse(SOON)), reset("later", Date.parse(LATER))],
      readAt: NOW,
    };
    expect(currentLimitResets(held, NOW)).toBe(held);
    expect(currentLimitResets(held, Date.parse(SOON))).toMatchObject({ count: 1, resets: [{ id: "later" }] });
    expect(currentLimitResets(held, Date.parse(LATER))).toBeUndefined();
    expect(currentLimitResets(undefined, NOW)).toBeUndefined();
  });
});

describe("what a provider sends for one reset", () => {
  it("takes only a plain id", () => {
    expect(readLimitResetId("reset_1-A")).toBe("reset_1-A");
    for (const id of ["", "../x", "a b", "a".repeat(129), 7, null]) {
      expect(readLimitResetId(id)).toBeUndefined();
    }
  });

  it("cleans a name of control characters and caps its length", () => {
    const shown = readLimitResetLabel(`Full\u0000\n reset ${"x".repeat(300)}`);
    expect(shown?.startsWith("Full reset x")).toBe(true);
    expect(shown).toHaveLength(120);
    expect(readLimitResetLabel(" \n ")).toBeUndefined();
  });
});
