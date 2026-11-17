import { describe, expect, it } from "vitest";
import type { HarnessPoolSession, HarnessPoolView } from "@/gateway/harnessPool";
import {
  coolingChipText,
  coolingLine,
  harnessFromPath,
  harnessPath,
  harnessTabs,
  isCooling,
  nextDeadline,
  poolAccountName,
  ruleUseLine,
  sessionStanding,
  waitingCount,
} from "@/pages/admin/harnesses/model";

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const MIN = 60_000;

const session = (patch: Partial<HarnessPoolSession> = {}): HarnessPoolSession => ({
  sessionKey: "agent:claude:acp:one",
  state: "idle",
  mode: "persistent",
  liveTurn: false,
  lastActivityAt: NOW - MIN,
  accounts: [],
  ...patch,
});

const view = (patch: Partial<HarnessPoolView> = {}): HarnessPoolView => ({
  harness: "claude",
  scope: "harness:claude",
  rule: null,
  onLimit: "fallover",
  pools: [],
  sessions: [],
  now: NOW,
  ...patch,
});

describe("the harness tabs", () => {
  it("opens Claude Code at the bare route and any other harness at its own, never a query", () => {
    expect(harnessFromPath("/admin/harnesses")).toBe("claude");
    expect(harnessFromPath("/admin/harnesses/")).toBe("claude");
    expect(harnessFromPath("/admin/harnesses/codex")).toBe("codex");
    expect(harnessFromPath("/admin/harnesses/Codex/extra")).toBe("codex");
    expect(harnessFromPath("/admin/harnesses/not a name")).toBe("claude");
    expect(harnessPath("claude")).toBe("/admin/harnesses");
    expect(harnessPath("codex")).toBe("/admin/harnesses/codex");
  });

  it("always has Claude Code and Codex, then the harnesses the table names, then the open one", () => {
    expect(harnessTabs([], "claude")).toEqual(["claude", "codex"]);
    expect(harnessTabs(["gemini", "codex"], "claude")).toEqual(["claude", "codex", "gemini"]);
    expect(harnessTabs(["gemini"], "opencode")).toEqual(["claude", "codex", "gemini", "opencode"]);
  });
});

describe("a cooling account", () => {
  it("cools only until its time: a cooldown that has passed is spent, with no event to say so", () => {
    expect(isCooling({ restingUntil: NOW + MIN }, NOW)).toBe(true);
    expect(isCooling({ restingUntil: NOW }, NOW)).toBe(false);
    expect(isCooling({ restingUntil: NOW - MIN }, NOW)).toBe(false);
    expect(isCooling({}, NOW)).toBe(false);
  });

  it("says the time left and why, in the words Accounts uses for a cooldown", () => {
    expect(coolingChipText(NOW + 164 * MIN, NOW)).toBe("Cooling 2h 44m");
    expect(coolingChipText(NOW + 10_000, NOW)).toBe("Cooling 1m");
    expect(coolingLine({ profileId: "a:b", canBill: false, restingUntil: NOW + 3 * 60 * MIN, reason: "weekly-limit" }, NOW)).toMatch(
      /^Weekly usage limit reached\. Back /,
    );
    expect(coolingLine({ profileId: "a:b", canBill: false, restingUntil: NOW + 3 * 60 * MIN }, NOW)).toMatch(/^Cooling\. Back /);
  });

  it("names an account as Accounts does: its own name, else the provider's", () => {
    expect(poolAccountName({ label: "work@example.com" }, "anthropic")).toBe("work@example.com");
    expect(poolAccountName({}, "openai-codex")).toBe("ChatGPT");
  });
});

describe("a session's standing", () => {
  it("lets one state win: waiting, then a fault, then a cut-off turn, then stopped, then what it is doing", () => {
    const waiting = { until: NOW + MIN, since: NOW - MIN, reason: "all-accounts-resting" as const };
    expect(sessionStanding(session({ state: "error", waiting }))).toBe("waiting");
    expect(sessionStanding(session({ state: "error" }))).toBe("error");
    expect(sessionStanding(session({ state: "running", liveTurn: false }))).toBe("cut-off");
    expect(sessionStanding(session({ state: "idle", halted: true }))).toBe("stopped");
    expect(sessionStanding(session({ state: "running", liveTurn: true }))).toBe("working");
    expect(sessionStanding(session({ state: "idle" }))).toBe("idle");
  });
});

describe("what changes by the clock", () => {
  it("is the nearest cooldown or wait still ahead, and nothing once they have passed", () => {
    const v = view({
      pools: [{ provider: "anthropic", accounts: [{ profileId: "anthropic:a", canBill: false, restingUntil: NOW + 30 * MIN }, { profileId: "anthropic:b", canBill: false, restingUntil: NOW - MIN }] }],
      sessions: [session({ waiting: { until: NOW + 10 * MIN, since: NOW - MIN, reason: "all-accounts-resting" } })],
    });
    expect(nextDeadline(v, NOW)).toBe(NOW + 10 * MIN);
    expect(nextDeadline(v, NOW + 31 * MIN)).toBeNull();
    expect(waitingCount(v)).toBe(1);
  });
});

describe("a rule the page does not edit", () => {
  it("is said in words, an Auto pick with models as Auto and not as a fixed chain", () => {
    expect(ruleUseLine({ models: ["a/b"] })).toBeNull();
    expect(ruleUseLine({ auto: true, models: ["a/b"] })).toBe("chooses its model with Auto pick");
    expect(ruleUseLine({ list: "main" })).toBe("takes its models from the list “main”");
    expect(ruleUseLine({ role: "coding" })).toBe("chooses its model by the role “coding”");
    expect(ruleUseLine({ need: "fast" })).toBe("chooses its model as a fast pick");
  });
});
