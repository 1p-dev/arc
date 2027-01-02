/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { displayModelName, groupModelsByFamily } from "@/components/modelProviders";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import type { UsedForAnswer } from "@/gateway/accountUsedFor";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const on = vi.fn(() => () => {});
  const onStatus = () => () => {};
  return {
    request,
    gw: { status: "connected" as const, request, on, onStatus },
    usageSnapshots: [] as ProviderUsageSnapshot[],
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gw,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => ({
    data: { updatedAt: Date.now(), providers: state.usageSnapshots },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: (props: { providerId?: string }) => <span data-logo={props.providerId ?? ""} />,
}));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

const NOW = Date.parse("2026-12-04T05:00:00Z");

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  state.usageSnapshots = [];
});

afterEach(() => {
  cleanup();
});

describe("P4-2 Account Detail modal convergence, paidExtra Allow (D-1204), and routerHolds", () => {
  it("preserves Frank's floating two-column Account Detail modal (no tabs) for via CLIProxyAPI accounts with Through CLIProxyAPI and Managed in CLIProxyAPI", () => {
    state.usageSnapshots = [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaLabel: "CLIProxyAPI",
        status: "active",
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [
          { label: "5h", usedPercent: 28 },
          { label: "Week", usedPercent: 52 },
        ],
      },
    ];

    const usedFor: UsedForAnswer = {
      profileId: "anthropic:via:cliproxy:a1",
      stepOpen: false,
      rows: [
        {
          kind: "chat",
          place: "routable",
          routable: true,
          phrase: "in_your_plan",
          canBill: false,
          position: 1,
        },
      ],
    };

    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        viaLabel="CLIProxyAPI"
        title="Claude"
        customName="Studio Max"
        accountKind="subscription"
        showRouterPanelControls
        routerType="cliproxy"
        address={{ value: "http://127.0.0.1:8317/v1" }}
        credential={{ authType: "API key", keyPreview: "sk-shared-client", source: "Saved profile" }}
        account={{
          provider: "anthropic",
          profileId: "anthropic:via:cliproxy:a1",
          profileSource: "oauth",
          email: "studio@example.com",
          planLabel: "Claude Max 20x",
          fetchedAt: NOW,
        }}
        usedFor={{
          answer: usedFor,
          accountName: "Studio Max",
          biller: "Claude",
          nameOf: () => undefined,
          onSwitch: async () => {},
        }}
        actions={{
          profileId: "anthropic:via:cliproxy:a1",
          providerName: "Claude",
          accountName: "Studio Max",
          managedInLabel: "CLIProxyAPI",
          onTest: () => {},
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    // Floating two-column modal, zero tabs.
    expect(within(dialog).queryByRole("tablist")).toBeNull();
    expect(dialog.querySelector('[data-provider-detail-column="use"]')).not.toBeNull();
    expect(dialog.querySelector('[data-provider-detail-column="facts"]')).not.toBeNull();

    // Concise Through CLIProxyAPI + Managed in CLIProxyAPI, zero Remove button or router-connection internals.
    expect(within(dialog).getByText("Through CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).getByText("Managed in CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Remove$/i })).toBeNull();
    expect(within(dialog).queryByText("sk-shared-client")).toBeNull();
    expect(within(dialog).queryByText("127.0.0.1:8317/v1")).toBeNull();
    expect(within(dialog).queryByText(/Router management panel/i)).toBeNull();
    expect(dialog.textContent).not.toContain("via:cliproxy:a1");
  });

  it("surfaces 'Plan, can cost extra' + one clear Allow button for paidExtra sign-ins (D-1204) and writes routable on confirm", async () => {
    const onSwitch = vi.fn(async () => {});
    const usedFor: UsedForAnswer = {
      profileId: "anthropic:via:cliproxy:a1",
      stepOpen: false,
      rows: [
        {
          kind: "chat",
          place: "not_routable",
          routable: false,
          phrase: "plan_can_cost_extra",
          canBill: true,
          why: "needs_ok",
        },
        {
          kind: "image-description",
          place: "not_routable",
          routable: false,
          phrase: "plan_can_cost_extra",
          canBill: true,
          why: "needs_ok",
        },
      ],
    };

    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        viaLabel="CLIProxyAPI"
        title="Claude"
        customName="Studio Paid Extra"
        accountKind="subscription"
        uses={usedFor.rows}
        usedFor={{
          answer: usedFor,
          accountName: "Studio Paid Extra",
          biller: "Claude",
          nameOf: () => undefined,
          onSwitch,
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getAllByText("Plan, can cost extra").length).toBeGreaterThanOrEqual(1);
    const allowBtn = dialog.querySelector('[data-paid-extra-allow="anthropic:via:cliproxy:a1"]') as HTMLButtonElement;
    expect(allowBtn).not.toBeNull();
    expect(allowBtn.textContent).toBe("Allow");

    // Clicking Allow opens BillingConfirmDialog with extra-usage wording and confirms once.
    fireEvent.click(allowBtn);
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(within(confirmDialog).getByText(/Allow paid extra usage automatically\?/i)).toBeInTheDocument();
    expect(within(confirmDialog).getByText("Plan, can cost extra")).toBeInTheDocument();

    fireEvent.click(within(confirmDialog).getByRole("button", { name: /^Allow$/i }));
    await waitFor(() => {
      expect(onSwitch).toHaveBeenCalledWith("chat", "routable", "plan_can_cost_extra");
      expect(onSwitch).toHaveBeenCalledWith("image-description", "routable", "plan_can_cost_extra");
    });
  });

  it("asks nothing about paid extra usage for a use the person switched off", () => {
    const usedFor: UsedForAnswer = {
      profileId: "anthropic:max",
      stepOpen: false,
      rows: [
        {
          kind: "chat",
          place: "not_routable",
          routable: false,
          phrase: "plan_can_cost_extra",
          canBill: true,
          why: "placed_off",
        },
      ],
    };
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:max"
        title="Claude"
        accountKind="subscription"
        uses={usedFor.rows}
        usedFor={{
          answer: usedFor,
          accountName: "Studio Max",
          biller: "Claude",
          nameOf: () => undefined,
          onSwitch: async () => {},
        }}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("switch", { name: /^Chat:/ })).toBeInTheDocument();
    expect(dialog.querySelector("[data-paid-extra-hold]")).toBeNull();
  });

  it("shows plain router-side hold note with reset time and confirm action when Clear cooldown returns routerHolds", async () => {
    const retryAt = NOW + 90 * 60_000;
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "anthropic:via:cliproxy:a1",
                provider: "anthropic",
                source: "profile",
                type: "oauth",
                customName: "Studio",
                accountKind: "subscription",
                via: {
                  adapter: "cliproxy",
                  connectionProfileId: "cliproxy:default",
                  prefix: "a1",
                  ref: "a1",
                  label: "CLIProxyAPI",
                },
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { profileId: "anthropic:via:cliproxy:a1", stepOpen: false, rows: [] } };
      }
      if (method === "cooldowns.clear") {
        if (params.confirm === true) {
          return { ok: true, payload: { ok: true, cleared: ["anthropic:via:cliproxy:a1"], routerHolds: [] } };
        }
        return {
          ok: true,
          payload: {
            ok: true,
            cleared: ["anthropic:via:cliproxy:a1"],
            routerHolds: [
              {
                profileId: "anthropic:via:cliproxy:a1",
                routerStillHolding: true,
                retryAt,
                note: "CLIProxyAPI still holds a rate-limit pause for this account.",
                requiresConfirm: true,
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
        cooldown={{
          profileId: "anthropic:via:cliproxy:a1",
          provider: "anthropic",
          label: "Studio",
          until: retryAt,
          reason: "rate_limit",
        }}
        nowMs={NOW}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("Managed in CLIProxyAPI")).toBeInTheDocument());

    fireEvent.click(within(dialog).getByRole("button", { name: /Clear cooldown/i }));
    await waitFor(() =>
      expect(
        within(dialog).getByText(/CLIProxyAPI still holds a rate-limit pause for this account\./i),
      ).toBeInTheDocument(),
    );
    expect(within(dialog).getByText(/Resets /i)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: /Clear in CLIProxyAPI/i }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("cooldowns.clear", {
        profileId: "anthropic:via:cliproxy:a1",
        confirm: true,
      }),
    );
  });

  it("keeps displayModelName and standard family grouping in modelProviders after removing router-group builders", () => {
    expect(displayModelName({ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" })).toBe("Claude Sonnet 4.6");
    const groups = groupModelsByFamily([
      { provider: "anthropic", id: "claude-sonnet-4-6" },
      { provider: "google-antigravity", id: "claude-sonnet-4-6" },
    ]);
    expect(groups.map((g) => g.family.id)).toEqual(["anthropic", "google-antigravity"]);
  });
});
