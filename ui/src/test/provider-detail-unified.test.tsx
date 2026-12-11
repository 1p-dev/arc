/** @vitest-environment jsdom */

/**
 * Verifies the unified account window (`ProviderDetailModal` with header action
 * strip, `Used for` switches, and `Agent access`) and its standalone controller
 * (`ConnectedProviderDetailModal`, used by the header's `ProviderStatusDetails`).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    toast: { success: vi.fn(), error: vi.fn() },
    invalidateUsage: vi.fn(),
    clearCooldown: vi.fn(async () => undefined),
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  invalidateProviderUsage: state.invalidateUsage,
  useProviderUsage: () => ({
    data: {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "anthropic",
          profileId: "anthropic:d3",
          windows: [{ label: "Week", usedPercent: 100 }],
        },
      ],
    },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: state.invalidateUsage,
  clearAccountCooldown: state.clearCooldown,
}));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));
vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: () => null,
}));

import { AccountStatusBadge } from "@/components/provider-detail/account-status-badge";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";

const USED_FOR = {
  profileId: "anthropic:d3",
  stepOpen: false,
  rows: [
    { kind: "chat" as const, place: "routable" as const, routable: true, phrase: "in_your_plan" as const, canBill: false },
    {
      kind: "pdf-reading" as const,
      place: "routable" as const,
      routable: true,
      phrase: "in_your_plan" as const,
      canBill: false,
      position: 1,
    },
  ],
};

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.invalidateUsage.mockReset();
  state.clearCooldown.mockClear();
});

afterEach(cleanup);

describe("ProviderDetailModal unified layout", () => {
  it("renders flush action bar, Used for section (omitting duplicate Capabilities), Agent access, and Billing in right column", () => {
    const onClearCooldown = vi.fn();
    const onTest = vi.fn();
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
        customName="D3"
        account={{
          provider: "anthropic",
          profileId: "anthropic:d3",
          profileSource: "oauth",
          email: "d3@example.com",
          planLabel: "Claude Max 20x",
          fetchedAt: 1,
        }}
        accountKind="subscription"
        uses={USED_FOR.rows}
        usedFor={{
          answer: USED_FOR,
          accountName: "D3",
          biller: "Claude",
          nameOf: () => undefined,
          onSwitch: async () => {},
        }}
        agentUse={{ allowed: true, default: "on" }}
        onSetAgentUse={() => {}}
        actions={{
          profileId: "anthropic:d3",
          providerName: "Claude",
          accountName: "D3",
          isOAuth: true,
          canDisable: true,
          cooldownDescription: "Weekly usage limit reached.",
          onClearCooldown,
          onTest,
          onRefresh: () => {},
          onTurnOff: () => {},
          onRemoveClick: () => {},
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    // Action bar carries Clear cooldown, Test, Refresh, Turn off, Remove.
    const actionBar = dialog.querySelector('[data-provider-detail-actions="anthropic:d3"]') as HTMLElement;
    expect(actionBar).not.toBeNull();
    fireEvent.click(within(actionBar).getByRole("button", { name: "Clear cooldown" }));
    expect(onClearCooldown).toHaveBeenCalledTimes(1);
    fireEvent.click(within(actionBar).getByRole("button", { name: "Test" }));
    expect(onTest).toHaveBeenCalledTimes(1);
    expect(within(actionBar).getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(within(actionBar).getByRole("button", { name: "Turn off" })).toBeInTheDocument();
    expect(within(actionBar).getByRole("button", { name: "Remove" })).toBeInTheDocument();

    // Left column has Used for + Agent access, and omits Usage and duplicate What it can do chips.
    const left = dialog.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    expect(within(left).getByText("Used automatically for")).toBeInTheDocument();
    expect(within(left).getByText("Agent access")).toBeInTheDocument();
    expect(within(left).queryByText("Usage")).toBeNull();
    expect(within(left).queryByText("What it can do")).toBeNull();

    // Right column leads with Usage above Billing and Account facts.
    const right = dialog.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(Array.from(right.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Usage", "Billing", "Account"]);
    expect(within(right).getByText("Billing")).toBeInTheDocument();
    expect(within(right).getByText("Account")).toBeInTheDocument();
  });

  it("says the router covers off uses on a derived router account instead of Off", () => {
    const routerUsedFor = {
      profileId: "cliproxy:a1",
      stepOpen: false,
      rows: [
        {
          kind: "chat" as const,
          place: "not_routable" as const,
          routable: false,
          phrase: "in_your_plan" as const,
          canBill: false,
          decidedBy: "account" as const,
          why: "plan_covers" as const,
          coveredBy: ["anthropic:frank", "openai-codex:sent"],
        },
        {
          kind: "image-generation" as const,
          place: "not_routable" as const,
          routable: false,
          phrase: "in_your_plan" as const,
          canBill: false,
          decidedBy: "account" as const,
          why: "plan_covers" as const,
          coveredBy: ["openai-codex:sent"],
        },
      ],
    };

    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
        customName="Frank"
        viaLabel="CLIProxyAPI"
        accountKind="subscription"
        uses={routerUsedFor.rows}
        usedFor={{
          answer: routerUsedFor,
          accountName: "Frank",
          biller: "Claude",
          nameOf: (id) => (id === "anthropic:frank" ? "Frank" : id === "openai-codex:sent" ? "SENT" : undefined),
          onSwitch: async () => {},
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Through CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).getByText("Through")).toBeInTheDocument();
    expect(within(dialog).getByText("CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).getByRole("switch", { name: /^Chat:/ })).not.toBeChecked();
    expect(within(dialog).getByRole("switch", { name: /^Making images:/ })).not.toBeChecked();
    expect(dialog.textContent).not.toContain("via:cliproxy:a1");
    expect(within(dialog).queryByText("Management key")).toBeNull();
  });

  it("says beside Through that the router refused its management key, and that chat carries on (T-1209)", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a6"
        title="Claude"
        viaLabel="CLIProxyAPI"
        accountKind="subscription"
        routerManagementHeldUntil={Date.now() + 30 * 60 * 1000}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Management key")).toBeInTheDocument();
    expect(dialog.textContent).toMatch(/refused the management key/);
    expect(dialog.textContent).toMatch(/Chat through these accounts carries on/);
  });
});

describe("ConnectedProviderDetailModal (header status panel entry point)", () => {
  it("loads live account state and wires Clear cooldown, Used for switch, and Agent access", async () => {
    const onChanged = vi.fn();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "anthropic",
                profileId: "anthropic:d3",
                source: "profile",
                type: "oauth",
                customName: "D3",
                accountKind: "subscription",
                agentUse: { allowed: true, default: "on" },
                account: {
                  provider: "anthropic",
                  profileId: "anthropic:d3",
                  profileSource: "oauth",
                  email: "d3@example.com",
                  planLabel: "Claude Max 20x",
                  fetchedAt: 1,
                },
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { ok: true, ...USED_FOR } };
      }
      if (method === "providers.setAccountPlace") {
        return { ok: true, payload: { ok: true, clearedAllowed: [] } };
      }
      if (method === "providers.setAgentUse") {
        return {
          ok: true,
          payload: { ok: true, profileId: params.profileId, agentUse: { allowed: params.allowed, by: "operator", at: "2026-12-01T12:00:00Z" } },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
        cooldown={{
          profileId: "anthropic:d3",
          provider: "anthropic",
          label: "d3",
          reason: "weekly-limit",
          until: Date.now() + 2 * 60 * 60 * 1000,
        }}
        onChanged={onChanged}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("Used automatically for")).toBeInTheDocument());
    await waitFor(() => expect(within(dialog).getByText("Agent access")).toBeInTheDocument());

    fireEvent.click(within(dialog).getByRole("button", { name: "Clear cooldown" }));
    await waitFor(() => expect(state.clearCooldown).toHaveBeenCalledWith(state.gateway, "anthropic:d3"));

    fireEvent.click(within(dialog).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountPlace", {
        profileId: "anthropic:d3",
        kind: "pdf-reading",
        place: "not_routable",
      }),
    );

    fireEvent.click(within(dialog).getByRole("switch", { name: /^Let my agents use it:/ }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAgentUse", {
        profileId: "anthropic:d3",
        allowed: false,
      }),
    );
    expect(onChanged).toHaveBeenCalled();
  });

  it("treats an expired disabled.until as on with no Off until chip in AccountStatusBadge and ConnectedProviderDetailModal", async () => {
    const expiredUntil = Date.parse("2026-11-19T12:00:00Z");
    const now = Date.parse("2026-12-01T15:00:00Z");

    const { container } = render(
      <AccountStatusBadge
        profileId="google:default"
        operatorDisabled={{ until: expiredUntil }}
        nowMs={now}
        formatRemaining={() => "1h"}
      />,
    );
    expect(container.textContent).toBe("");
    expect(screen.queryByText(/Off until/i)).not.toBeInTheDocument();

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "google",
                profileId: "google:default",
                type: "api_key",
                source: "profile",
                accountKind: "api",
                disabled: { until: expiredUntil, setAt: expiredUntil - 3600_000 },
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { ok: true, profileId: "google:default", stepOpen: false, rows: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="google"
        profileId="google:default"
        title="Google"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Turn off" })).toBeInTheDocument());
    expect(within(dialog).queryByText(/Off until/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Turn back on" })).not.toBeInTheDocument();
  });

  it("wires the parent router name into Used for on a derived router account modal", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "cliproxy",
                profileId: "cliproxy:default",
                type: "api_key",
                source: "profile",
                customName: "CLIProxyAPI",
                accountKind: "subscription",
                routerType: "cliproxy",
              },
              {
                provider: "anthropic",
                profileId: "anthropic:via:cliproxy:a1",
                type: "oauth",
                source: "profile",
                customName: "Frank",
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
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "anthropic:via:cliproxy:a1",
            stepOpen: false,
            rows: [
              {
                kind: "chat",
                place: "not_routable",
                routable: false,
                phrase: "in_your_plan",
                canBill: false,
                decidedBy: "account",
                why: "plan_covers",
                coveredBy: ["anthropic:frank"],
              },
              {
                kind: "image-generation",
                place: "not_routable",
                routable: false,
                phrase: "in_your_plan",
                canBill: false,
                decidedBy: "account",
                why: "placed_off",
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
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("Through CLIProxyAPI")).toBeInTheDocument());
    expect(within(dialog).getByText("Managed in CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Remove$/i })).toBeNull();
  });
});
