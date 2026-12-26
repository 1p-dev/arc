import { describe, expect, it } from "vitest";
import { turnOnBills, turnOnBillsText, type TurnOnAfterConnectBillingEntry } from "./provider-turn-on-bills.js";

const NOW = Date.UTC(2026, 11, 24, 12, 30);

const entry = (
  accountName: string,
  facts: Partial<TurnOnAfterConnectBillingEntry> = {},
): TurnOnAfterConnectBillingEntry => ({
  profileId: `example:${accountName}`,
  accountName,
  phrase: "pay_per_use",
  automaticKinds: [],
  pickOnlyKinds: ["Chat"],
  ...facts,
});
const how = (facts: Partial<TurnOnAfterConnectBillingEntry>) => turnOnBills([entry("Team", facts)], NOW, "UTC")[0]?.how;

describe("the accounts that can bill, on the card", () => {
  it("lists those Arc uses by itself first, one line each", () => {
    const bills = turnOnBills([entry("Work"), entry("Spare", { automaticKinds: ["Chat"] })], NOW, "UTC");
    expect(turnOnBillsText(bills)).toBe(
      "These can add to your bill:\nSpare: Arc uses it by itself for Chat\nWork: only when you pick it",
    );
  });

  it("has one heading for one account, and says so when none can bill", () => {
    expect(turnOnBillsText(turnOnBills([entry("Work")], NOW, "UTC"))).toBe(
      "This can add to your bill:\nWork: only when you pick it",
    );
    expect(turnOnBillsText([])).toBe("No account here can bill per use.");
    // One that stays off can: then only what this turns on is spoken of.
    expect(turnOnBillsText([], true)).toBe("Nothing this turns on can bill per use.");
  });

  const plan = { phrase: "in_your_plan" as const, pickOnlyKinds: [] };
  const extra = { phrase: "plan_can_cost_extra" as const, chargesPastPlan: true as const };
  it.each([
    [{ automaticKinds: ["Chat", "Web search"] }, "Arc uses it by itself for Chat and Web search"],
    [
      { automaticKinds: ["Chat"], automaticHarnesses: ["Claude Code", "Codex"] },
      "Arc uses it by itself for Chat, Claude Code and Codex",
    ],
    [{ ...extra, automaticKinds: ["Chat"] }, "can charge extra beyond your plan. Arc uses it by itself for Chat"],
    [extra, "can charge extra beyond your plan, only when you pick it"],
    [{ ...plan, unknownPastPlan: true as const }, "Arc doesn't know whether it charges extra beyond your plan"],
    [
      { ...plan, unknownPastPlan: true as const, automaticKinds: ["Chat"] },
      "Arc doesn't know whether it charges extra beyond your plan. Arc uses it by itself for Chat",
    ],
    [
      { ...plan, unknownPastPlan: true as const, perUseModels: ["a-pro"] },
      "Arc doesn't know whether it charges extra beyond your plan. It bills per use with a-pro",
    ],
    [{ ...plan, perUseModels: ["a-pro"] }, "only with a-pro"],
    [{ ...plan, perUseModels: ["a-pro", "a-max"] }, "only with a-pro and a-max"],
    [{ ...plan, perUseModels: ["a", "b", "c", "d", "e", "f", "g"] }, "only with a, b, c, d, e and 2 more"],
    // A plan's key whose vendor's per-use models the operator allowed, on a plan that charges extra too.
    [
      { ...extra, phrase: "pay_per_use" as const, automaticKinds: ["Chat"], perUseModels: ["a-pro"] },
      "can charge extra beyond your plan. Arc uses it by itself for Chat. It bills per use with a-pro",
    ],
    [
      { automaticKinds: ["Chat"], parkedUntil: NOW + 3_600_000 },
      "paused until 13:30, then Arc uses it by itself for Chat",
    ],
    [{ parkedUntil: NOW + 24 * 3_600_000 }, "paused until 25 Dec 12:30, then only when you pick it"],
    [
      { ...plan, unknownPastPlan: true as const, parkedUntil: NOW + 3_600_000 },
      "paused until 13:30. Arc doesn't know whether it charges extra beyond your plan",
    ],
  ])("says of %j what makes it bill", (facts, words) => {
    expect(how(facts)).toBe(words);
  });

  it("shows hidden characters in an account's name", () => {
    expect(turnOnBills([entry("Work\nSpare: free")], NOW, "UTC")[0]?.account).toBe("Work\\nSpare: free");
  });
});
