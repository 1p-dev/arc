import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import type { ProviderUsageSnapshot, RouterUsageAccount } from "@/gateway/providerUsage";
import { buildHeaderChips, buildHeaderStatusTabs, headerChipSuppliesUsage } from "./header-chips";
import { RouterAccountsPanel, routerAccountStatusText, routerPlanStateText } from "./RouterAccountsPanel";
import { headerChipTileState, tileValueText } from "./tile-state";

/**
 * A CLIProxyAPI router's tile (router plan v2, B-5a): one per router, named by the router, reading each plan behind
 * it at its best account; the detail lists the accounts by plan.
 */

const NOW = Date.parse("2026-11-30T16:00:00Z");

const account = (over: Partial<RouterUsageAccount>): RouterUsageAccount => ({
  ref: "a",
  label: "a",
  type: "claude",
  plan: "Claude Code",
  status: "active",
  windows: [],
  ...over,
});

const router = (over: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot => ({
  provider: "cliproxy",
  displayName: "CLIProxyAPI",
  windows: [{ label: "Claude Code", usedPercent: 35 }],
  usageKind: "router-accounts",
  routerAccounts: [
    account({ ref: "1", label: "one", status: "blocked", retryAt: NOW + 3_600_000, windows: [{ label: "5h", usedPercent: 100, blocked: true }] }),
    account({ ref: "2", label: "two", windows: [{ label: "5h", usedPercent: 35 }] }),
    account({ ref: "3", label: "codex", type: "codex", plan: "Codex", tier: "plus", recentRequests: { success: 4, failed: 1 } }),
  ],
  ...over,
});

function chipsFor(providers: ProviderUsageSnapshot[], accounts: ProviderAccountsMap | null = null) {
  return buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
}

describe("a router's tile", () => {
  it("is one tile per router, named by the router, with no account of Arc's behind it", () => {
    const chips = chipsFor([router()]);
    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs.map((tab) => [tab.label, tab.title, tab.chip.family, tab.chip.key, tab.chip.profileId])).toEqual([
      ["CLIProxyAPI", "CLIProxyAPI", "Router", "router:cliproxy", undefined],
    ]);
    expect(headerChipSuppliesUsage(chips[0])).toBe(true);
  });

  it("reads the plan's best account: one spent account of the pool doesn't turn it red", () => {
    const [chip] = chipsFor([router()]);
    expect(chip.max).toBe(35);
    expect(tileValueText(headerChipTileState(chip, null))).toBe("35%");
  });

  it("reads Blocked only when the runtime leaves nothing but blocked plans, which it does when every plan is", () => {
    const [chip] = chipsFor([router({ windows: [{ label: "Antigravity", usedPercent: 100, blocked: true }] })]);
    expect(tileValueText(headerChipTileState(chip, null))).toBe("Blocked");
  });

  it("stays when the router refuses its management key, and says so, never Update API key", () => {
    const issue = {
      reason: "auth" as const,
      severity: "error" as const,
      title: "Management key rejected",
      message: "CLIProxyAPI refused the management key linked in its router panel.",
      action: "review_setup" as const,
      actionLabel: "Open Accounts",
      attention: true,
    };
    const [chip] = chipsFor([router({ windows: [], routerAccounts: [], error: "Management key rejected", issue })]);
    expect(chip?.family).toBe("Router");
    expect(tileValueText(headerChipTileState(chip, null))).toBe("Management key rejected");
  });

  it("needs a router's snapshot: a plain usage snapshot of the same provider makes no router tile", () => {
    expect(chipsFor([{ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }])).toEqual([]);
  });

  it("goes once the account projection says the router is not configured", () => {
    const accounts = { providerIds: ["anthropic"], byProvider: {}, byProfile: {} } as unknown as ProviderAccountsMap;
    expect(chipsFor([router()], accounts)).toEqual([]);
    const configured = { providerIds: ["cliproxy"], byProvider: {}, byProfile: {} } as unknown as ProviderAccountsMap;
    expect(chipsFor([router()], configured)).toHaveLength(1);
  });
});

describe("the accounts behind the router", () => {
  it("lists every account by plan, with its state, tier and recent requests", () => {
    render(<RouterAccountsPanel accounts={router().routerAccounts ?? []} now={NOW} />);
    expect(screen.getByText("Accounts behind this router")).toBeTruthy();
    expect(document.querySelectorAll("[data-router-plan]")).toHaveLength(2);
    expect(screen.getByText("Blocked · back in 1h 0m")).toBeTruthy();
    expect(screen.getByText("plus")).toBeTruthy();
    expect(screen.getByText("4 answered, 1 failed in the last 3 hours")).toBeTruthy();
  });

  it("marks a plan none of whose accounts serves, which the tile leaves out", () => {
    render(<RouterAccountsPanel accounts={router().routerAccounts ?? []} now={NOW} />);
    expect(document.querySelectorAll("[data-router-plan-blocked]")).toHaveLength(0);
    expect(routerPlanStateText([account({ status: "blocked", retryAt: NOW + 3_600_000 })], NOW)).toBe("Blocked · back in 1h 0m");
    expect(routerPlanStateText([account({ status: "cooling" }), account({ ref: "b", status: "disabled" })], NOW)).toBe("Cooling");
    expect(routerPlanStateText([account({ status: "blocked" }), account({ ref: "b" })], NOW)).toBeNull();
  });

  it("says so when the router reports no accounts", () => {
    render(<RouterAccountsPanel accounts={[]} now={NOW} />);
    expect(screen.getByText("The router reports no accounts behind it.")).toBeTruthy();
  });

  it("names each state in a word, with when a resting account comes back", () => {
    expect(routerAccountStatusText(account({}), NOW)).toBe("Active");
    expect(routerAccountStatusText(account({ status: "cooling", retryAt: NOW + 90_000 }), NOW)).toBe("Cooling · back in 1m 30s");
    expect(routerAccountStatusText(account({ status: "needs-sign-in" }), NOW)).toBe("Needs sign-in");
    expect(routerAccountStatusText(account({ status: "disabled" }), NOW)).toBe("Off");
  });
});
