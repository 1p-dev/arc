/** @vitest-environment jsdom */
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import { invalidateProviderAccounts, loadProviderAccounts } from "@/gateway/providerAccounts";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { buildHeaderChips, buildHeaderStatusTabs, chipCooldown, headerChipAlertStateKey, type HeaderStatusTab } from "./header-chips";
import { headerChipTileState } from "./tile-state";
import { useAccountUses } from "./useAccountUses";

const gwState = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gwState.gateway,
}));

const NOW = Date.parse("2026-12-20T12:00:00Z");

async function accountsFromOnboard(providers: unknown[]): Promise<ProviderAccountsMap> {
  invalidateProviderAccounts();
  const gw = {
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: { providers, accountOrder: {} } })),
  } as unknown as GatewayClient;
  const loaded = await loadProviderAccounts(gw, { force: true });
  if (!loaded) throw new Error("expected loaded ProviderAccountsMap");
  return loaded;
}

function renderDetail(
  tab: HeaderStatusTab,
  uses?: Array<{ kind: "chat"; phrase: "in_your_plan" | "plan_can_cost_extra" | "pay_per_use" }>,
) {
  const cooled = chipCooldown({}, tab.chip, NOW);
  const state = headerChipTileState(tab.chip, cooled);
  const alertKey = headerChipAlertStateKey(tab.chip, cooled);
  return render(
    <MemoryRouter>
      <AccountStatusDetail
        tab={tab}
        state={state}
        cooled={cooled}
        healthIssue={null}
        alertStateKey={alertKey}
        muteMode="none"
        uses={uses}
        now={NOW}
        onClose={() => {}}
        onOpenDetails={() => {}}
        onStatusRefresh={() => {}}
        onMuteForever={() => {}}
        onUnmute={() => {}}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  gwState.request.mockReset();
});

afterEach(() => {
  cleanup();
  invalidateProviderAccounts();
});

describe("AccountStatusDetail badge row stability", () => {
  it("reserves the 18px badge row before delayed plan and billing badges arrive on a profile-backed card", async () => {
    const accountsBefore = await accountsFromOnboard([
      {
        id: "anthropic:via:cliproxy:d1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "D1",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "d1",
          ref: "d1",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "d1@example.com",
          fetchedAt: NOW,
        },
      },
    ]);
    const snap: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:via:cliproxy:d1",
      viaLabel: "CLIProxyAPI",
      status: "active",
      observedAt: NOW,
      lastSuccessAt: NOW,
      windows: [{ label: "5h", usedPercent: 18 }],
    };
    const [tabBefore] = buildHeaderStatusTabs(buildHeaderChips({ providers: [snap], accounts: accountsBefore, now: NOW }));
    const { container, rerender } = renderDetail(tabBefore!, undefined);

    const reservedRow = container.querySelector<HTMLElement>("[data-account-tags]");
    expect(reservedRow).not.toBeNull();
    expect(reservedRow!.className).toContain("min-h-[18px]");
    expect(reservedRow!.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("[data-plan-tag]")).toBeNull();
    expect(container.querySelector("[data-billing]")).toBeNull();

    const accountsAfter = await accountsFromOnboard([
      {
        id: "anthropic:via:cliproxy:d1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "D1",
        billing: "in_your_plan",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "d1",
          ref: "d1",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "d1@example.com",
          planLabel: "Claude Max 20x",
          fetchedAt: NOW,
        },
      },
    ]);
    const [tabAfter] = buildHeaderStatusTabs(buildHeaderChips({ providers: [snap], accounts: accountsAfter, now: NOW }));
    const cooled = chipCooldown({}, tabAfter!.chip, NOW);
    rerender(
      <MemoryRouter>
        <AccountStatusDetail
          tab={tabAfter!}
          state={headerChipTileState(tabAfter!.chip, cooled)}
          cooled={cooled}
          healthIssue={null}
          alertStateKey={headerChipAlertStateKey(tabAfter!.chip, cooled)}
          muteMode="none"
          uses={[{ kind: "chat", phrase: "in_your_plan" }]}
          now={NOW}
          onClose={() => {}}
          onOpenDetails={() => {}}
          onStatusRefresh={() => {}}
          onMuteForever={() => {}}
          onUnmute={() => {}}
        />
      </MemoryRouter>,
    );

    const loadedRow = container.querySelector<HTMLElement>("[data-account-tags]");
    expect(loadedRow).not.toBeNull();
    expect(loadedRow!.className).toContain("min-h-[18px]");
    expect(loadedRow!.getAttribute("aria-hidden")).toBeNull();
    expect(container.querySelector("[data-plan-tag]")?.textContent).toBe("Max 20x");
    expect(container.querySelectorAll("[data-billing]")).toHaveLength(1);
    expect(container.querySelector("[data-billing]")?.textContent).toBe("In your plan");
  });

  it("renders the billing chip immediately from onboard.status billingPhrase while providers.usedFor is pending", async () => {
    const accounts = await accountsFromOnboard([
      {
        id: "anthropic:via:cliproxy:d1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "D1",
        billing: "in_your_plan",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "d1",
          ref: "d1",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "d1@example.com",
          planLabel: "Claude Max 20x",
          fetchedAt: NOW,
        },
      },
    ]);
    const snap: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:via:cliproxy:d1",
      viaLabel: "CLIProxyAPI",
      status: "active",
      observedAt: NOW,
      lastSuccessAt: NOW,
      windows: [{ label: "5h", usedPercent: 18 }],
    };
    const [tab] = buildHeaderStatusTabs(buildHeaderChips({ providers: [snap], accounts, now: NOW }));

    const { container, rerender } = renderDetail(tab!, undefined);
    expect(container.querySelector("[data-plan-tag]")?.textContent).toBe("Max 20x");
    expect(container.querySelector("[data-billing='in_your_plan']")?.textContent).toBe("In your plan");

    // Once providers.usedFor returns an empty list, drop the non-paid-extra fallback while keeping the reserved row.
    const cooled = chipCooldown({}, tab!.chip, NOW);
    rerender(
      <MemoryRouter>
        <AccountStatusDetail
          tab={tab!}
          state={headerChipTileState(tab!.chip, cooled)}
          cooled={cooled}
          healthIssue={null}
          alertStateKey={headerChipAlertStateKey(tab!.chip, cooled)}
          muteMode="none"
          uses={[]}
          now={NOW}
          onClose={() => {}}
          onOpenDetails={() => {}}
          onStatusRefresh={() => {}}
          onMuteForever={() => {}}
          onUnmute={() => {}}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-billing]")).toBeNull();
    expect(container.querySelector("[data-account-tags]")?.className).toContain("min-h-[18px]");
  });

  it.each([
    ["openai-codex", "ChatGPT", "pro ($4.20)", "Pro"],
    ["openai-codex", "ChatGPT", "pro_lite", "Pro Lite"],
    ["openai-codex", "ChatGPT", "$4.20", undefined],
    ["anthropic", "Claude", "max_20x", "Max 20x"],
  ])("tags an account with no stored plan by the plan's name (%s, %s: %s)", (provider, family, plan, tag) => {
    const [tab] = buildHeaderStatusTabs([
      {
        key: `${provider}:work`,
        family,
        providerId: provider,
        profileId: `${provider}:work`,
        provider: { provider, displayName: family, plan, windows: [{ label: "Week", usedPercent: 40 }] },
        percents: [40, 0],
        max: 40,
        tokenUsage: null,
        account: null,
      },
    ]);
    const { container } = renderDetail(tab!, undefined);
    expect(container.querySelector("[data-plan-tag]")?.textContent).toBe(tag);
  });

  it.each<[string, string, string | undefined, string | undefined, string | undefined]>([
    ["openai-codex", "ChatGPT", "ChatGPT Pro ($4.20)", "ChatGPT Pro ($4.20)", "Pro"],
    ["openai-codex", "ChatGPT", "pro ($4.20)", "ChatGPT Pro ($4.20)", "Pro"],
    ["openai-codex", "ChatGPT", "pro ($4.20)", "pro ($4.20)", "Pro"],
    ["openai-codex", "ChatGPT", "pro_lite ($4.20)", "pro_lite ($4.20)", "Pro Lite"],
    ["openai-codex", "ChatGPT", "$4.20", "$4.20", undefined],
    ["openai-codex", "ChatGPT", "$4.20", undefined, undefined],
    ["openai-codex", "ChatGPT", "pro ($4.20)", undefined, "Pro"],
    ["openai-codex", "ChatGPT", "pro_lite ($4.20)", undefined, "Pro Lite"],
    ["openai-codex", "ChatGPT", "pro_lite", undefined, "Pro Lite"],
    ["openai-codex", "ChatGPT", "ChatGPT Pro", "$4.20", "Pro"],
    ["openai-codex", "ChatGPT", "plus", undefined, "Plus"],
    ["anthropic", "Claude", "max_20x", "max_20x", "Max 20x"],
    ["anthropic", "Claude", "max_20x", undefined, "Max 20x"],
    ["google-antigravity", "Antigravity", "ultra-lite", "ultra-lite", "Ultra Lite"],
    ["xai", "Grok", "SuperGrok", undefined, "SuperGrok"],
  ])(
    "tags an account with stored plan and label by its tier without credits (%s, %s: plan=%s, label=%s)",
    (provider, family, plan, planLabel, tag) => {
      const [tab] = buildHeaderStatusTabs([
        {
          key: `${provider}:work`,
          family,
          providerId: provider,
          profileId: `${provider}:work`,
          provider: { provider, displayName: family, windows: [{ label: "Week", usedPercent: 40 }] },
          percents: [40, 0],
          max: 40,
          tokenUsage: null,
          account: {
            provider,
            profileId: `${provider}:work`,
            profileSource: "oauth",
            email: "work@example.com",
            ...(plan !== undefined ? { plan } : {}),
            ...(planLabel !== undefined ? { planLabel } : {}),
            fetchedAt: NOW,
          },
        },
      ]);
      const { container } = renderDetail(tab!, undefined);
      expect(container.querySelector("[data-plan-tag]")?.textContent).toBe(tag);
    },
  );

  it.each<[string, string | undefined]>([
    ["pro ($4.20)", "Pro"],
    ["$4.20", undefined],
  ])(
    "falls back to the cleaned usage snapshot plan (%s) when stored plan and planLabel hold only a credit balance",
    (snapshotPlan, tag) => {
      const [tab] = buildHeaderStatusTabs([
        {
          key: "openai-codex:work",
          family: "ChatGPT",
          providerId: "openai-codex",
          profileId: "openai-codex:work",
          provider: {
            provider: "openai-codex",
            displayName: "ChatGPT",
            plan: snapshotPlan,
            windows: [{ label: "Week", usedPercent: 40 }],
          },
          percents: [40, 0],
          max: 40,
          tokenUsage: null,
          account: {
            provider: "openai-codex",
            profileId: "openai-codex:work",
            profileSource: "oauth",
            email: "work@example.com",
            plan: "$4.20",
            planLabel: "$4.20",
            fetchedAt: NOW,
          },
        },
      ]);
      const { container } = renderDetail(tab!, undefined);
      expect(container.querySelector("[data-plan-tag]")?.textContent).toBe(tag);
    },
  );

  it("omits the reserved badge row for a keyless provider with no account or profileId", () => {
    const [tab] = buildHeaderStatusTabs([
      {
        key: "Ollama",
        family: "Ollama",
        providerId: "ollama",
        headerChipMode: "token-count",
        provider: null,
        percents: [0, 0],
        max: 0,
        tokenUsage: null,
        account: null,
        countsTokens: true,
      },
    ]);
    const { container } = renderDetail(tab!, undefined);
    expect(container.querySelector("[data-account-tags]")).toBeNull();
  });
});

describe("useAccountUses", () => {
  it("keeps last known rows visible on reopen while refreshing providers.usedFor in the background", async () => {
    let resolveSecond!: (value: unknown) => void;
    gwState.request
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          profileId: "anthropic:via:cliproxy:d1",
          stepOpen: false,
          rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
        },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) => useAccountUses("anthropic:via:cliproxy:d1", open),
      { initialProps: { open: true } },
    );

    await waitFor(() => {
      expect(result.current.usesFor("anthropic:via:cliproxy:d1")).toHaveLength(1);
    });
    expect(result.current.usesFor("anthropic:via:cliproxy:d1")?.[0]?.phrase).toBe("in_your_plan");

    // Close and reopen: previous rows remain visible while the second request is still pending.
    rerender({ open: false });
    rerender({ open: true });
    expect(result.current.usesFor("anthropic:via:cliproxy:d1")?.[0]?.phrase).toBe("in_your_plan");
    expect(gwState.request).toHaveBeenCalledTimes(2);

    // When the background refresh completes, the updated rows replace the previous ones.
    await act(async () => {
      resolveSecond({
        ok: true,
        payload: {
          profileId: "anthropic:via:cliproxy:d1",
          stepOpen: false,
          rows: [{ kind: "chat", place: "routable", routable: true, phrase: "plan_can_cost_extra", canBill: true }],
        },
      });
    });

    await waitFor(() => {
      expect(result.current.usesFor("anthropic:via:cliproxy:d1")?.[0]?.phrase).toBe("plan_can_cost_extra");
    });
  });
});
