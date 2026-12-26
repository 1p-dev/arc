import { describe, expect, it } from "vitest";
import type { HarnessPoolListEntry, HarnessPoolSession, HarnessPoolView, HarnessReadyAccount } from "@/gateway/harnessPool";
import {
  CODERS_TAB_PATH,
  coolingChip,
  coolingChipText,
  coolingLine,
  endpointHarnessTabs,
  ENDPOINTS_TAB_PATH,
  explicitHarnessFromPath,
  harnessFromPath,
  harnessPath,
  harnessTabs,
  harnessTransportMode,
  HARNESSES_TAB_PATH,
  isCooling,
  isEndpointsTab,
  MACHINE_HARNESSES,
  MACHINES_TAB_PATH,
  nextDeadline,
  resolveHarnessesRoute,
  ruleUseLine,
  sessionAccountNames,
  sessionStanding,
  standingOf,
  waitingCount,
} from "@/pages/admin/harnesses/model";
import { countHarnessWarnings, poolStandingSummary } from "@/pages/admin/harnesses/HarnessesOverviewTab";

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

const entry = (profileId: string, patch: Partial<HarnessPoolListEntry> = {}): HarnessPoolListEntry => ({
  profileId,
  provider: "anthropic",
  phrase: "in_your_plan",
  canBill: false,
  state: "ready",
  ...patch,
});

const ready = (profileId: string, patch: Partial<HarnessReadyAccount> = {}): HarnessReadyAccount => ({
  profileId,
  provider: "anthropic",
  state: "ready",
  ...patch,
});

const view = (patch: Partial<HarnessPoolView> = {}): HarnessPoolView => ({
  harness: "claude",
  scope: "harness:claude",
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [],
  now: NOW,
  ...patch,
});

describe("the harness tabs and modes", () => {
  it("opens Coders at the bare route and every harness configure view at /admin/harnesses/<name>", () => {
    expect(explicitHarnessFromPath("/admin/harnesses")).toBeNull();
    expect(explicitHarnessFromPath("/admin/harnesses/")).toBeNull();
    expect(explicitHarnessFromPath("/admin/harnesses/claude")).toBe("claude");
    expect(explicitHarnessFromPath("/admin/harnesses/codex")).toBe("codex");
    expect(harnessFromPath("/admin/harnesses")).toBe("claude");
    expect(harnessFromPath("/admin/harnesses/")).toBe("claude");
    expect(harnessFromPath("/admin/harnesses/codex")).toBe("codex");
    expect(harnessFromPath("/admin/harnesses/antigravity")).toBe("antigravity");
    expect(harnessFromPath("/admin/harnesses/Codex/extra")).toBe("codex");
    expect(harnessFromPath("/admin/harnesses/not a name")).toBe("claude");
    expect(harnessPath("claude")).toBe("/admin/harnesses/claude");
    expect(harnessPath("codex")).toBe("/admin/harnesses/codex");
    expect(harnessPath("antigravity")).toBe("/admin/harnesses/antigravity");

    expect(CODERS_TAB_PATH).toBe("/admin/harnesses");
    expect(MACHINES_TAB_PATH).toBe("/admin/harnesses?tab=machines");
    expect(HARNESSES_TAB_PATH).toBe("/admin/harnesses?tab=harnesses");
    expect(resolveHarnessesRoute("/admin/harnesses", "")).toEqual({ tab: "coders", detailHarness: null });
    expect(resolveHarnessesRoute("/admin/harnesses", "?tab=machines")).toEqual({ tab: "machines", detailHarness: null });
    expect(resolveHarnessesRoute("/admin/harnesses", "?tab=harnesses")).toEqual({ tab: "harnesses", detailHarness: null });
    expect(resolveHarnessesRoute("/admin/harnesses", "?tab=endpoints")).toEqual({ tab: "endpoints", detailHarness: null });
    expect(resolveHarnessesRoute("/admin/harnesses/claude", "")).toEqual({ tab: "harnesses", detailHarness: "claude" });
    expect(resolveHarnessesRoute("/admin/harnesses/antigravity", "")).toEqual({ tab: "harnesses", detailHarness: "antigravity" });
  });

  it("splits endpoint-routed harnesses from machine-signed-in harnesses cleanly", () => {
    const always = ["claude", "codex", "kimi", "opencode", "copilot"];
    expect(endpointHarnessTabs([], "claude")).toEqual(always);
    expect(endpointHarnessTabs(["pi", "codex", "antigravity"], "claude")).toEqual([...always, "pi"]);
    expect(endpointHarnessTabs(["pi"], "aider")).toEqual([...always, "pi", "aider"]);
    expect(harnessTabs([], "claude")).toEqual([...always, ...MACHINE_HARNESSES]);

    expect(harnessTransportMode("claude")).toBe("endpoint-routed");
    expect(harnessTransportMode("codex")).toBe("endpoint-routed");
    expect(harnessTransportMode("antigravity")).toBe("machine-signed-in");
    expect(harnessTransportMode("custom", { transportMode: "machine-signed-in" })).toBe("machine-signed-in");
  });

  it("identifies the LLM Endpoints tab query cleanly", () => {
    expect(ENDPOINTS_TAB_PATH).toBe("/admin/harnesses?tab=endpoints");
    expect(isEndpointsTab("?tab=endpoints")).toBe(true);
    expect(isEndpointsTab("?tab=other")).toBe(false);
    expect(isEndpointsTab("")).toBe(false);
  });
});

describe("a cooling account", () => {
  it("cools only until its time: a cooldown that has passed is spent", () => {
    expect(isCooling({ restingUntil: NOW + MIN }, NOW)).toBe(true);
    expect(isCooling({ restingUntil: NOW }, NOW)).toBe(false);
    expect(isCooling({ restingUntil: NOW - MIN }, NOW)).toBe(false);
    expect(isCooling({}, NOW)).toBe(false);
  });

  it("says the time left and why, in the words Accounts uses for a cooldown", () => {
    expect(coolingChipText(NOW + 164 * MIN, NOW)).toBe("Cooling 2h 44m");
    expect(coolingChipText(NOW + 10_000, NOW)).toBe("Cooling 1m");
    expect(coolingLine({ restingUntil: NOW + 3 * 60 * MIN, reason: "weekly-limit" }, NOW)).toMatch(
      /^Weekly usage limit reached\. Back /,
    );
    expect(coolingLine({ restingUntil: NOW + 3 * 60 * MIN }, NOW)).toMatch(/^Cooling\. Back /);
  });

  it("says a used-up trial allowance is used up, with no time it is back", () => {
    const resting = { reason: "plan-limit", restingUntil: NOW + 164 * MIN };
    expect(coolingChip({ ...resting, profileId: "player-one-trial:plan-free-trial" }, NOW)).toEqual({
      text: "Allowance used up",
      title: "Allowance used up.",
    });
    const paid = coolingChip({ ...resting, profileId: "player-one-provider:plan-pro" }, NOW);
    expect(paid.text).toBe("Cooling 2h 44m");
    expect(paid.title).toMatch(/^Plan usage limit reached\. Back /);
  });
});

describe("standing and session names", () => {
  it("reads an expired cooldown as Ready and preserves router/operator states", () => {
    expect(standingOf(ready("a", { state: "cooling", restingUntil: NOW + MIN }), NOW)).toBe("cooling");
    expect(standingOf(ready("a", { state: "cooling", restingUntil: NOW - MIN }), NOW)).toBe("ready");
    for (const state of ["ready", "parked", "signed-out", "needs-ok", "only-when-picked", "disabled-in-router", "router-down", "not-serving"] as const) {
      expect(standingOf(ready("a", { state }), NOW)).toBe(state);
    }
  });

  it("reads a pool with only accounts used when picked as that, and counts it as a warning", () => {
    const kept = view({ readyAccounts: [ready("a", { state: "only-when-picked" })] });
    expect(poolStandingSummary(kept, NOW)).toEqual({ text: "Only when picked", tone: "cooling" });
    expect(countHarnessWarnings({ claude: kept }, NOW)).toBe(1);

    const withReady = view({ readyAccounts: [ready("a", { state: "only-when-picked" }), ready("b")] });
    expect(poolStandingSummary(withReady, NOW)).toEqual({ text: "1 ready", tone: "ok" });
    expect(countHarnessWarnings({ claude: withReady }, NOW)).toBe(0);
  });

  it("names a session's account from readyAccounts or list, falling back to provider display name", () => {
    const v = view({
      readyAccounts: [ready("anthropic:a", { label: "work@example.com" })],
      list: [entry("anthropic:a", { label: "work@example.com" })],
    });
    const on = session({
      accounts: [
        { provider: "anthropic", profileId: "anthropic:a" },
        { provider: "openai-codex", profileId: "openai-codex:gone" },
      ],
    });
    expect(sessionAccountNames(v, on)).toEqual(["work@example.com", "ChatGPT"]);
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
      readyAccounts: [
        ready("anthropic:a", { state: "cooling", restingUntil: NOW + 30 * MIN }),
        ready("anthropic:b", { state: "cooling", restingUntil: NOW - MIN }),
      ],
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
