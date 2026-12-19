import { describe, expect, it } from "vitest";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import {
  buildHeaderChips,
  buildHeaderStatusTabs,
  chipCooldown,
  headerStatusFreshness,
  resolveHeaderProviderAlert,
} from "./header-chips";
import { tileStateIsActive } from "./tile-order";
import { headerChipTileState, tileCaptionText, tileStateWords, tileValueText } from "./tile-state";

/**
 * Antigravity CLI paired-computer sign-in tiles (A-1126-41, T-1215, D-1214/D-1215):
 * - one tile per paired computer sign-in, scoped to the active project;
 * - shows remaining % (`reads: "left"`) matching the Machines tab when `agy usage --json` reports;
 * - shows "Not reported" (never "No limits", "Signed in", or a made-up number) when a machine cannot report;
 * - preserves Paused / Signed out / Needs verifying and freshness across both fresh and orchestrator-shaped stale snapshots.
 */

const NOW = Date.parse("2026-12-15T00:05:00Z");

const signIn = (over: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot => ({
  provider: "antigravity",
  displayName: "Google · pc",
  profileId: "google-antigravity:node-pc",
  windows: [],
  signIn: {
    harness: "antigravity",
    nodeId: "node-pc",
    computerName: "pc",
    agentIds: ["agy-pc"],
    projectIds: ["proj-1p"],
    status: "signed-in",
  },
  ...over,
});

const claude: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "5h", usedPercent: 42 }],
};

function chipsFor(
  providers: ProviderUsageSnapshot[],
  opts: {
    accounts?: ProviderAccountsMap | null;
    projectId?: string;
    projectAgentMembership?: Record<string, string[]> | null;
  } = {},
) {
  return buildHeaderChips({
    providers,
    accounts: opts.accounts ?? null,
    ollamaTokens: null,
    grokTokens: null,
    now: NOW,
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    ...(opts.projectAgentMembership !== undefined ? { projectAgentMembership: opts.projectAgentMembership } : {}),
  });
}

describe("an Antigravity CLI sign-in's tile", () => {
  it("is one tile per computer's sign-in, named by the computer, with no Arc profileId and email in tooltip", () => {
    const chips = chipsFor([
      signIn({
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          computerName: "pc",
          agentIds: ["agy-pc"],
          email: "work@example.com",
          projectIds: ["proj-1p"],
        },
      }),
      signIn({
        profileId: "google-antigravity:node-mac",
        signIn: {
          harness: "antigravity",
          nodeId: "node-mac",
          computerName: "mac",
          agentIds: ["agy-mac"],
          projectIds: ["proj-1p"],
        },
      }),
    ]);
    const tabs = buildHeaderStatusTabs(chips);

    expect(tabs.map((tab) => [tab.label, tab.chip.family, tab.chip.profileId])).toEqual([
      ["pc", "Google", undefined],
      ["mac", "Google", undefined],
    ]);
    expect(tabs[0]?.title).toBe("pc · work@example.com · Google");
    expect(tabs[1]?.title).toBe("mac · Google");
  });

  it("leaves every other provider's tile as it was", () => {
    const without = chipsFor([claude]);
    const withSignIn = chipsFor([claude, signIn()]);

    expect(withSignIn.slice(0, without.length)).toEqual(without);
    expect(withSignIn).toHaveLength(without.length + 1);
  });

  it("shows Not reported (never plan name, Signed in, or No limits) when the machine cannot report, fresh or stale", () => {
    const freshNamed = signIn({
      plan: "Google AI Ultra",
      observedAt: NOW - 2 * 60_000,
      signIn: {
        harness: "antigravity",
        nodeId: "node-win",
        computerName: "win-pc",
        agentIds: ["agy-local"],
        projectIds: ["proj-local"],
        quotaStatus: "not_reported",
        quotaReason: "unsupported_version",
      },
    });
    const [named] = chipsFor([freshNamed]);
    const namedState = headerChipTileState(named, chipCooldown({}, named));
    expect(namedState).toEqual({ kind: "not-reported", plan: "Google AI Ultra" });
    expect(tileValueText(namedState)).toBe("Not reported");
    expect(tileStateWords(namedState, NOW)).toBe("not reported");
    expect(tileStateIsActive(namedState)).toBe(true);
    expect(resolveHeaderProviderAlert(named, chipCooldown({}, named))).toBeNull();

    const [unnamed] = chipsFor([signIn()]);
    const unnamedState = headerChipTileState(unnamed, chipCooldown({}, unnamed));
    expect(unnamedState).toEqual({ kind: "not-reported" });
    expect(tileValueText(unnamedState)).toBe("Not reported");

    // Orchestrator-shaped failed first read: error + refreshIssue + stale: true + observedAt + empty windows.
    const failedFirstRead = signIn({
      windows: [],
      error: "Command timed out",
      stale: true,
      observedAt: NOW - 60_000,
      nextRefreshAt: NOW + 4 * 60_000,
      refreshIssue: {
        message: "Command timed out",
        observedAt: NOW - 60_000,
        retryAt: NOW + 4 * 60_000,
      },
      signIn: {
        harness: "antigravity",
        nodeId: "node-win",
        computerName: "win-pc",
        agentIds: ["agy-local"],
        projectIds: ["proj-local"],
        quotaStatus: "not_reported",
        quotaReason: "command_failed",
      },
    });
    const [staleChip] = chipsFor([failedFirstRead]);
    const staleState = headerChipTileState(staleChip, chipCooldown({}, staleChip));
    expect(resolveHeaderProviderAlert(staleChip, chipCooldown({}, staleChip))).toBeNull();
    expect(staleState).toEqual({ kind: "not-reported" });
    expect(tileValueText(staleState)).toBe("Not reported");
    expect(headerStatusFreshness(staleChip, undefined, NOW)).toBe("No usage yet · retrying in 4m");
  });

  it("shows remaining % (reads: left) of the most-used serving window and freshness, on fresh and stale snapshots", () => {
    const windows = [
      { label: "Gemini Models · 5h", usedPercent: 17, resetAt: NOW + 40 * 60_000, accountWide: false as const },
      { label: "Gemini Models · Week", usedPercent: 45, resetAt: NOW + 5 * 86_400_000, accountWide: false as const },
      { label: "Claude and GPT models · 5h", usedPercent: 0, resetAt: NOW + 5 * 3_600_000, accountWide: false as const },
      { label: "Claude and GPT models · Week", usedPercent: 0, resetAt: NOW + 6 * 86_400_000, accountWide: false as const },
    ];
    const [freshChip] = chipsFor([
      signIn({
        windows,
        observedAt: NOW - 5 * 60_000,
        lastSuccessAt: NOW - 5 * 60_000,
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          computerName: "pc",
          agentIds: ["agy-pc"],
          projectIds: ["proj-1p"],
          quotaStatus: "ok",
        },
      }),
    ]);
    const freshState = headerChipTileState(freshChip, chipCooldown({}, freshChip));

    expect(freshState).toEqual({ kind: "meter", percent: 45, label: "Gemini Models · Week", reads: "left" });
    expect(tileValueText(freshState)).toBe("55% left");
    expect(tileStateWords(freshState, NOW)).toBe("55% of Gemini Models · Week left");
    expect(headerStatusFreshness(freshChip, undefined, NOW)).toBe("Updated 5m ago");

    // Orchestrator-shaped stale snapshot: keeps last good meter and shows retrying in footer without erroring.
    const [staleChip] = chipsFor([
      signIn({
        windows,
        error: "Sidekick read timed out",
        stale: true,
        observedAt: NOW - 60_000,
        lastSuccessAt: NOW - 12 * 60_000,
        nextRefreshAt: NOW + 3 * 60_000,
        refreshIssue: {
          message: "Sidekick read timed out",
          observedAt: NOW - 60_000,
          retryAt: NOW + 3 * 60_000,
        },
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          computerName: "pc",
          agentIds: ["agy-pc"],
          projectIds: ["proj-1p"],
          quotaStatus: "ok",
        },
      }),
    ]);
    expect(resolveHeaderProviderAlert(staleChip, chipCooldown({}, staleChip))).toBeNull();
    const staleState = headerChipTileState(staleChip, chipCooldown({}, staleChip));
    expect(staleState).toEqual({ kind: "meter", percent: 45, label: "Gemini Models · Week", reads: "left" });
    expect(tileValueText(staleState)).toBe("55% left");
    expect(headerStatusFreshness(staleChip, undefined, NOW)).toBe("Updated 12m ago · retrying in 3m");
  });

  it("shows 100% left (not Idle) when every reported window is untouched", () => {
    const [chip] = chipsFor([
      signIn({
        windows: [
          { label: "Gemini Models · 5h", usedPercent: 0, resetAt: NOW + 5 * 3_600_000, accountWide: false },
          { label: "Gemini Models · Week", usedPercent: 0, resetAt: NOW + 7 * 86_400_000, accountWide: false },
        ],
        observedAt: NOW - 60_000,
        lastSuccessAt: NOW - 60_000,
      }),
    ]);
    const state = headerChipTileState(chip, chipCooldown({}, chip));
    expect(state).toEqual({ kind: "meter", percent: 0, label: "Gemini Models · 5h", reads: "left" });
    expect(tileValueText(state)).toBe("100% left");
    expect(tileStateIsActive(state)).toBe(true);
  });

  it("follows serving groups when one non-account-wide group is spent, and alerts when near limit or all blocked", () => {
    const [partialChip] = chipsFor([
      signIn({
        windows: [
          { label: "Gemini Models · Week", usedPercent: 45, resetAt: NOW + 5 * 86_400_000, accountWide: false },
          { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, resetAt: NOW + 86_400_000, accountWide: false },
        ],
      }),
    ]);
    expect(partialChip.max).toBe(45);
    expect(resolveHeaderProviderAlert(partialChip, chipCooldown({}, partialChip))).toBeNull();
    expect(tileValueText(headerChipTileState(partialChip, chipCooldown({}, partialChip)))).toBe("55% left");

    const [lowChip] = chipsFor([
      signIn({
        windows: [
          { label: "Gemini Models · Week", usedPercent: 92, resetAt: NOW + 5 * 86_400_000, accountWide: false },
        ],
      }),
    ]);
    expect(lowChip.max).toBe(92);
    expect(resolveHeaderProviderAlert(lowChip, chipCooldown({}, lowChip))).toEqual({ kind: "usage" });
    expect(tileValueText(headerChipTileState(lowChip, chipCooldown({}, lowChip)))).toBe("8% left");

    const [blockedChip] = chipsFor([
      signIn({
        windows: [
          { label: "Gemini Models · 5h", usedPercent: 100, blocked: true, resetAt: NOW + 3_600_000, accountWide: false },
        ],
      }),
    ]);
    expect(blockedChip.max).toBe(100);
    const blockedState = headerChipTileState(blockedChip, chipCooldown({}, blockedChip));
    expect(blockedState).toEqual({ kind: "blocked", label: "Gemini Models · 5h", retryAt: NOW + 3_600_000 });
    expect(tileValueText(blockedState)).toBe("Blocked");
    expect(tileCaptionText(blockedState, NOW)).toBe("back in 1h 0m");
  });

  it("is Paused while resting and Signed out / Needs verifying when signIn.status fails, even on stale snapshots", () => {
    const until = NOW + 2 * 3_600_000;
    const [pausedChip] = chipsFor([
      signIn({
        resting: { until, reason: "5h-limit" },
        stale: true,
        observedAt: NOW - 60_000,
        refreshIssue: { message: "Timeout", observedAt: NOW - 60_000, retryAt: NOW + 4 * 60_000 },
      }),
    ]);
    const cooled = chipCooldown({}, pausedChip);
    const pausedState = headerChipTileState(pausedChip, cooled);

    expect(cooled?.profileId).toBe("");
    expect(pausedState).toEqual({ kind: "paused", until });
    expect(tileValueText(pausedState)).toBe("Paused");
    expect(tileCaptionText(pausedState, NOW)).toBe("back in 2h 0m");

    const [expiredStale] = chipsFor([
      signIn({
        stale: true,
        error: "Timeout",
        observedAt: NOW - 60_000,
        refreshIssue: { message: "Timeout", observedAt: NOW - 60_000, retryAt: NOW + 4 * 60_000 },
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          computerName: "pc",
          agentIds: ["agy-pc"],
          projectIds: ["proj-1p"],
          status: "expired",
        },
      }),
    ]);
    expect(resolveHeaderProviderAlert(expiredStale, chipCooldown({}, expiredStale))).toEqual({
      kind: "error",
      error: "Signed out",
    });
    expect(headerChipTileState(expiredStale, chipCooldown({}, expiredStale))).toEqual({ kind: "signed-out" });

    const [verifyingStale] = chipsFor([
      signIn({
        stale: true,
        observedAt: NOW - 60_000,
        refreshIssue: { message: "Timeout", observedAt: NOW - 60_000, retryAt: NOW + 4 * 60_000 },
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          computerName: "pc",
          agentIds: ["agy-pc"],
          projectIds: ["proj-1p"],
          status: "needs-verifying",
        },
      }),
    ]);
    expect(headerChipTileState(verifyingStale, chipCooldown({}, verifyingStale))).toEqual({
      kind: "problem",
      title: "Needs verifying",
    });
  });

  it("scopes Antigravity sign-in tiles to the active project via signIn.projectIds (D-1214)", () => {
    const wsl1p = signIn({
      profileId: "google-antigravity:node-wsl",
      signIn: {
        harness: "antigravity",
        nodeId: "node-wsl",
        computerName: "work-linux",
        agentIds: ["agy-pc"],
        projectIds: ["proj-1p", "proj-harness-test"],
        email: "work@example.com",
      },
    });
    const winLocal = signIn({
      profileId: "google-antigravity:node-win",
      signIn: {
        harness: "antigravity",
        nodeId: "node-win",
        computerName: "home-win",
        agentIds: ["agy-local"],
        projectIds: ["proj-local"],
        email: "personal@example.com",
      },
    });
    const unlinked = signIn({
      profileId: "google-antigravity:node-default",
      signIn: {
        harness: "antigravity",
        nodeId: "node-default",
        computerName: "default-box",
        agentIds: ["agy-default"],
        projectIds: [DEFAULT_PROJECT_ID],
      },
    });
    const all = [wsl1p, winLocal, unlinked];

    expect(chipsFor(all, { projectId: "proj-1p" }).map((c) => c.name)).toEqual(["work-linux"]);
    expect(chipsFor(all, { projectId: "proj-local" }).map((c) => c.name)).toEqual(["home-win"]);
    expect(chipsFor(all, { projectId: DEFAULT_PROJECT_ID }).map((c) => c.name)).toEqual(["default-box"]);
    expect(chipsFor(all).map((c) => c.name)).toEqual(["work-linux", "home-win", "default-box"]);
  });

  it("falls back to signIn.agentIds against projectAgentMembership when signIn.projectIds is absent", () => {
    const wslLegacy = signIn({
      profileId: "google-antigravity:node-wsl",
      signIn: {
        harness: "antigravity",
        nodeId: "node-wsl",
        computerName: "work-linux",
        agentIds: ["agy-pc"],
      },
    });
    const winLegacy = signIn({
      profileId: "google-antigravity:node-win",
      signIn: {
        harness: "antigravity",
        nodeId: "node-win",
        computerName: "home-win",
        agentIds: ["agy-local"],
      },
    });
    const membership = {
      "agy-pc": ["proj-1p"],
      "agy-local": [],
    };
    expect(chipsFor([wslLegacy, winLegacy], { projectId: "proj-1p", projectAgentMembership: membership }).map((c) => c.name)).toEqual([
      "work-linux",
    ]);
  });

  describe("two sign-ins on one computer, each in its own home", () => {
    // What usage.status sends for a computer with a second sign-in in a home of its own, in the shape the runtime
    // builds it (Antigravity's usageEntries through buildOwnSignInUsageEntry): the account's own home has been read,
    // the new home not yet.
    const defaultHome = signIn({
      displayName: "Google · work-linux",
      profileId: "google-antigravity:node-wsl",
      plan: "Google AI Ultra",
      windows: [
        { label: "Gemini Models · 5h", usedPercent: 0, resetAt: NOW + 4 * 3_600_000, accountWide: false },
        { label: "Gemini Models · Week", usedPercent: 93, resetAt: NOW + 2 * 86_400_000, accountWide: false },
        { label: "Claude and GPT models · 5h", usedPercent: 0, resetAt: NOW + 5 * 3_600_000, accountWide: false },
        {
          label: "Claude and GPT models · Week",
          usedPercent: 100,
          resetAt: NOW + 5 * 86_400_000,
          accountWide: false,
          blocked: true,
        },
      ],
      observedAt: NOW - 5 * 60_000,
      lastSuccessAt: NOW - 5 * 60_000,
      signIn: {
        harness: "antigravity",
        nodeId: "node-wsl",
        computerName: "work-linux",
        agentIds: ["agy-pc"],
        projectIds: ["proj-1p"],
        status: "signed-in",
        email: "first@example.com",
        emailTold: true,
        quotaStatus: "ok",
      },
    });
    const secondHome = signIn({
      displayName: "Google · work-linux (~/local-d1)",
      profileId: "google-antigravity:node-wsl~local-d1",
      signIn: {
        harness: "antigravity",
        nodeId: "node-wsl",
        home: "local-d1",
        computerName: "work-linux",
        agentIds: ["agy-d1"],
        projectIds: ["proj-1p"],
        status: "signed-in",
        email: "second@example.com",
        emailTold: true,
      },
    });

    it("keys each home's tile apart, the default home keeping its key, so each reads its own state", () => {
      const chips = chipsFor([defaultHome, secondHome]);

      expect(chips.map((chip) => chip.key)).toEqual(["antigravity:node-wsl", "antigravity:node-wsl~local-d1"]);
      expect(new Set(buildHeaderStatusTabs(chips).map((tab) => tab.value)).size).toBe(2);
      // The tile states by key, as the strip keeps them: the new home says Not reported, never the other home's 7%.
      const valueByKey = Object.fromEntries(
        chips.map((chip) => [chip.key, tileValueText(headerChipTileState(chip, chipCooldown({}, chip)))]),
      );
      expect(valueByKey).toEqual({
        "antigravity:node-wsl": "7% left",
        "antigravity:node-wsl~local-d1": "Not reported",
      });
    });

    it("names the home as the Machines tab does, leading with it on the tile face", () => {
      const tabs = buildHeaderStatusTabs(chipsFor([defaultHome, secondHome]));

      expect(tabs.map((tab) => [tab.label, tab.faceLabel, tab.title])).toEqual([
        ["work-linux", undefined, "work-linux · first@example.com · Google"],
        [
          "work-linux (~/local-d1)",
          "~/local-d1 · work-linux",
          "work-linux (~/local-d1) · second@example.com · Google",
        ],
      ]);
    });

    it("keeps every other name: a lone home's and another computer's, in any project", () => {
      const [alone] = buildHeaderStatusTabs(chipsFor([secondHome]));
      expect([alone?.label, alone?.faceLabel, alone?.chip.key]).toEqual([
        "work-linux",
        undefined,
        "antigravity:node-wsl~local-d1",
      ]);

      const [, , other] = buildHeaderStatusTabs(chipsFor([defaultHome, secondHome, signIn()]));
      expect([other?.label, other?.faceLabel, other?.value]).toEqual(["pc", undefined, "provider:antigravity:node-pc"]);

      // The computer holds both homes whichever project is in view, so the home keeps its name where the other is hidden.
      const elsewhere = signIn({ ...defaultHome, signIn: { ...defaultHome.signIn!, projectIds: ["proj-local"] } });
      const scoped = buildHeaderStatusTabs(chipsFor([elsewhere, secondHome], { projectId: "proj-1p" }));
      expect(scoped.map((tab) => [tab.label, tab.faceLabel])).toEqual([
        ["work-linux (~/local-d1)", "~/local-d1 · work-linux"],
      ]);
    });
  });

  it("hides a sign-in chip when its google-antigravity family is switched off or its machine profile is disabled", () => {
    const switchedOffAccounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {},
      profiles: {
        "google-antigravity:node-pc": {
          id: "google-antigravity:node-pc",
          provider: "google-antigravity",
        },
      },
      providerIds: ["google-antigravity"],
      switchedOffProviders: ["google-antigravity"],
    };
    expect(chipsFor([signIn()], { accounts: switchedOffAccounts })).toEqual([]);

    const disabledProfileAccounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {},
      profiles: {
        "google-antigravity:node-pc": {
          id: "google-antigravity:node-pc",
          provider: "google-antigravity",
          disabled: { until: null, setAt: NOW - 60_000 },
        },
      },
      providerIds: ["google-antigravity"],
      switchedOffProviders: [],
    };
    expect(chipsFor([signIn()], { accounts: disabledProfileAccounts })).toEqual([]);
  });

  it("uses customName on named machine sign-in tabs without faceLabel truncation and keeps computer in tooltip", () => {
    const defaultHome = signIn({
      profileId: "google-antigravity:node-wsl",
      signIn: {
        harness: "antigravity",
        nodeId: "node-wsl",
        computerName: "work-linux",
        customName: "Antigravity d1",
        agentIds: ["agy-1"],
        email: "d1@example.com",
      },
    });
    const secondHome = signIn({
      profileId: "google-antigravity:node-wsl~agy-d2",
      signIn: {
        harness: "antigravity",
        nodeId: "node-wsl",
        home: "agy-d2",
        computerName: "work-linux",
        customName: "Antigravity d2",
        agentIds: ["agy-2"],
        email: "d2@example.com",
      },
    });
    const unnamedWin = signIn({
      profileId: "google-antigravity:node-win",
      signIn: {
        harness: "antigravity",
        nodeId: "node-win",
        computerName: "work-win",
        agentIds: ["agy-win"],
        email: "win@example.com",
      },
    });

    const tabs = buildHeaderStatusTabs(chipsFor([defaultHome, secondHome, unnamedWin]));
    expect(tabs.map((tab) => [tab.label, tab.faceLabel, tab.hasCustomName, tab.title])).toEqual([
      ["Antigravity d1", undefined, true, "Antigravity d1 · work-linux · d1@example.com · Google"],
      ["Antigravity d2", undefined, true, "Antigravity d2 · work-linux (~/agy-d2) · d2@example.com · Google"],
      ["work-win", undefined, undefined, "work-win · win@example.com · Google"],
    ]);
  });
});
