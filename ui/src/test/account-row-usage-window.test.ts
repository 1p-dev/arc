import { describe, expect, it } from "vitest";
import { accountRowUsageWindow } from "@/lib/accountRowUsageWindow";

describe("accountRowUsageWindow", () => {
  it("returns undefined for absent or empty windows", () => {
    expect(accountRowUsageWindow(undefined)).toBeUndefined();
    expect(accountRowUsageWindow([])).toBeUndefined();
  });

  it("keeps the exact Week window for Claude/Codex accounts", () => {
    const picked = accountRowUsageWindow([
      { label: "5h", usedPercent: 18 },
      { label: "Week", usedPercent: 82 },
      { label: "Fable 5", usedPercent: 7 },
    ]);
    expect(picked).toEqual({ label: "Week", usedPercent: 82 });
  });

  it("picks the serving Gemini Models · Week (84%) for an Antigravity account while Claude/GPT group is blocked", () => {
    const picked = accountRowUsageWindow([
      { label: "Gemini Models · Week", usedPercent: 84, accountWide: false },
      { label: "Gemini Models · 5h", usedPercent: 15, accountWide: false },
      { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, accountWide: false },
    ]);
    expect(picked).toEqual({ label: "Gemini Models · Week", usedPercent: 84, accountWide: false });
  });

  it("picks the most constrained serving group when multiple Antigravity groups still serve", () => {
    const picked = accountRowUsageWindow([
      { label: "Gemini Models · Week", usedPercent: 42, accountWide: false },
      { label: "Gemini Models · 5h", usedPercent: 15, accountWide: false },
      { label: "Claude and GPT models · Week", usedPercent: 76, accountWide: false },
    ]);
    expect(picked).toEqual({ label: "Claude and GPT models · Week", usedPercent: 76, accountWide: false });
  });

  it("falls back to 100% when every per-group window is blocked", () => {
    const picked = accountRowUsageWindow([
      { label: "Gemini Models · Week", usedPercent: 100, blocked: true, accountWide: false },
      { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, accountWide: false },
    ]);
    expect(picked).toEqual({ label: "Gemini Models · Week", usedPercent: 100, blocked: true, accountWide: false });
  });

  it("falls back to non-weekly serving windows when no Week window exists", () => {
    const picked = accountRowUsageWindow([
      { label: "Gemini Models · 5h", usedPercent: 35, accountWide: false },
      { label: "Claude and GPT models · 5h", usedPercent: 60, accountWide: false },
    ]);
    expect(picked).toEqual({ label: "Claude and GPT models · 5h", usedPercent: 60, accountWide: false });
  });
});
