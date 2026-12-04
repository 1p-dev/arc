/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const usageSnapshots: { current: ProviderUsageSnapshot[] } = { current: [] };
  return {
    request,
    usageSnapshots,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}), onStatus: () => () => {} },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({
    data: { updatedAt: Date.now(), providers: state.usageSnapshots.current },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: (props: { providerId?: string }) => <span data-logo={props.providerId ?? ""} />,
}));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { AccountAlertLine } from "@/components/shell/provider-status/AccountAlertLine";
import type { HeaderChip } from "@/components/shell/provider-status/header-chips";

beforeEach(() => {
  state.request.mockReset();
  state.usageSnapshots.current = [];
});

afterEach(() => {
  cleanup();
});

describe("roll 52 router Step 7 UI fixes", () => {
  it("shows Paused unavailable in CLIProxyAPI with countdown and no Clear cooldown button in header pop-up alert line", () => {
    const now = 1_796_240_000_000;
    const until = now + 11 * 3600_000 + 58 * 60_000;
    const chip: HeaderChip = {
      key: "cliproxy:a7",
      family: "Router",
      providerId: "cliproxy",
      profileId: "cliproxy:a7",
      routerAccount: {
        prefix: "a7",
        type: "claude",
        company: "anthropic",
        routerLabel: "CLIProxyAPI",
        familyLabel: "Claude Code",
      },
      provider: {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a7",
        routerAccountStatus: "active",
        windows: [{ label: "Week", usedPercent: 82 }],
      },
      percents: [82],
      max: 82,
      tokenUsage: null,
      account: {
        provider: "cliproxy",
        profileId: "cliproxy:a7",
        profileSource: "api_key",
        customName: "D4",
        fetchedAt: 0,
        routerAccount: {
          prefix: "a7",
          type: "claude",
          label: "d4@example.com",
          unavailable: true,
          retryAt: until,
        },
      },
      name: "D4",
    };

    const cooled = {
      profileId: "",
      provider: "cliproxy",
      label: "D4",
      until,
      reason: "router_unavailable",
    };

    render(
      <AccountAlertLine
        chip={chip}
        name="D4"
        state={{ kind: "paused", until }}
        cooled={cooled}
        healthIssue={null}
        now={now}
        onStatusRefresh={() => {}}
      />,
    );

    const alert = screen.getByText(/Paused/i).closest("p");
    expect(alert?.textContent).toContain("Paused, unavailable in CLIProxyAPI.");
    expect(alert?.textContent).toContain("11h 58m");
    expect(screen.queryByRole("button", { name: /Clear cooldown/i })).not.toBeInTheDocument();
  });

  it("shows ChatGPT Plus inside Codex a6 (SENT) account window opened from /admin/accounts", async () => {
    const rows = [
      {
        id: "cliproxy:default",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        accountKind: "subscription",
        routerType: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        ownerBilling: { configurable: true, default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
      },
      {
        id: "cliproxy:a6",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        customName: "SENT",
        accountKind: "subscription",
        ownerBilling: { configurable: true, models: {} },
        routerAccount: {
          prefix: "a6",
          type: "codex",
          plan: "plus",
          label: "sent@example.com",
          from: "cliproxy:default",
        },
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: rows, accountOrder: { cliproxy: ["cliproxy:a6", "cliproxy:default"] } } };
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              "cliproxy:a6": { profileId: "cliproxy:a6", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
              "cliproxy:default": { profileId: "cliproxy:default", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
            },
          },
        };
      }
      if (method === "models.list") return { ok: true, payload: { models: [] } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    const sentRow = await screen.findByText("SENT");
    fireEvent.click(sentRow);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("ChatGPT Plus")).toBeInTheDocument();
  });

  it("shows ChatGPT Plus in ConnectedProviderDetailModal when opened without explicit planTier", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "cliproxy:a6",
                provider: "cliproxy",
                source: "profile",
                type: "api_key",
                customName: "SENT",
                accountKind: "subscription",
                routerAccount: {
                  prefix: "a6",
                  type: "codex",
                  plan: "plus",
                  label: "sent@example.com",
                  from: "cliproxy:default",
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
            accounts: {
              "cliproxy:a6": { profileId: "cliproxy:a6", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
            },
          },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="cliproxy"
        profileId="cliproxy:a6"
        title="CLIProxyAPI"
        account={{
          provider: "cliproxy",
          profileId: "cliproxy:a6",
          profileSource: "api_key",
          customName: "SENT",
          fetchedAt: 0,
        }}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByText("ChatGPT Plus")).toBeInTheDocument();
    });
  });

  it("renders the most constrained serving group usage bar (84%) on an Antigravity Accounts list row", async () => {
    // Sample Antigravity windows: Gemini Models · Week 84% (serving),
    // Gemini Models · 5h 15% (serving), Claude and GPT models · Week Blocked 100% (spent group).
    state.usageSnapshots.current = [
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a2",
        routerAccountStatus: "active",
        windows: [
          { label: "Gemini Models · Week", usedPercent: 84, accountWide: false },
          { label: "Gemini Models · 5h", usedPercent: 15, accountWide: false },
          { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, accountWide: false },
        ],
      },
    ];

    const rows = [
      {
        id: "cliproxy:a2",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        customName: "D1",
        accountKind: "subscription",
        ownerBilling: { configurable: true, models: {} },
        routerAccount: {
          prefix: "a2",
          type: "antigravity",
          label: "d1@example.com",
          from: "cliproxy:default",
        },
      },
      {
        id: "cliproxy:default",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        accountKind: "subscription",
        routerType: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        ownerBilling: { configurable: true, default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: rows, accountOrder: { cliproxy: ["cliproxy:a2", "cliproxy:default"] } } };
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              "cliproxy:a2": { profileId: "cliproxy:a2", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
              "cliproxy:default": { profileId: "cliproxy:default", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
            },
          },
        };
      }
      if (method === "models.list") return { ok: true, payload: { models: [] } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    await screen.findByText("D1");

    const meter = await screen.findByRole("meter", { name: /Gemini Models · Week/i });
    expect(meter).toHaveAttribute("aria-valuenow", "84");
    expect(screen.getByText("84%")).toBeInTheDocument();
  });
});

describe("T-1203 router Refresh controls", () => {
  const routerRows = [
    {
      id: "cliproxy:a6",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      customName: "SENT",
      accountKind: "subscription",
      ownerBilling: { configurable: true, models: {} },
      routerAccount: {
        prefix: "a6",
        type: "codex",
        plan: "plus",
        label: "sent@example.com",
        from: "cliproxy:default",
      },
    },
    {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      accountKind: "subscription",
      routerType: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      ownerBilling: {
        configurable: true,
        default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
        models: {},
      },
    },
  ];

  it("shows Sync on the Routers connection card (not derived rows), syncs via routers.panel.sync without opening the modal, and reloads", async () => {
    let statusCalls = 0;
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        statusCalls += 1;
        return {
          ok: true,
          payload: { providers: routerRows, accountOrder: { cliproxy: ["cliproxy:a6", "cliproxy:default"] } },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              "cliproxy:a6": { profileId: "cliproxy:a6", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "In your plan" }],
              },
            },
          },
        };
      }
      if (method === "routers.panel.sync") {
        return { ok: true, payload: { ok: true, instanceId: "cliproxy", status: { instanceId: "cliproxy", supported: true } } };
      }
      if (method === "models.list") return { ok: true, payload: { models: [] } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    await screen.findByText("SENT");

    expect(document.querySelector('[data-routing-row="cliproxy:default"]')).toBeNull();
    const routerCard = document.querySelector('[data-router-connection-card="cliproxy:default"]') as HTMLElement;
    expect(routerCard).not.toBeNull();
    const derivedRow = document.querySelector('[data-routing-row="cliproxy:a6"]') as HTMLElement;
    expect(within(derivedRow).queryByRole("button", { name: /^(Refresh|Sync)$/i })).toBeNull();

    const cardSync = within(routerCard).getByRole("button", { name: /^Sync$/i });
    fireEvent.click(cardSync);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("routers.panel.sync", { instanceId: "cliproxy" });
    });
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.toast.success).toHaveBeenCalledWith("Refreshed CLIProxyAPI accounts.");
  });

  it("wires top-bar Refresh in the derived router-account window (ProvidersSection) to routers.panel.sync", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: { providers: routerRows, accountOrder: { cliproxy: ["cliproxy:a6", "cliproxy:default"] } },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              "cliproxy:a6": { profileId: "cliproxy:a6", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "In your plan" }],
              },
            },
          },
        };
      }
      if (method === "routers.panel.sync") {
        return { ok: true, payload: { ok: true, instanceId: "cliproxy", status: { instanceId: "cliproxy", supported: true } } };
      }
      if (method === "models.list") return { ok: true, payload: { models: [] } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    fireEvent.click(await screen.findByText("SENT"));

    const dialog = await screen.findByRole("dialog");
    const actionBar = dialog.querySelector('[data-provider-detail-actions="cliproxy:a6"]') as HTMLElement;
    expect(actionBar).not.toBeNull();
    const refreshBtn = within(actionBar).getByRole("button", { name: /^Refresh$/i });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("routers.panel.sync", { instanceId: "cliproxy" });
    });
    expect(await within(actionBar).findByText("Refreshed from CLIProxyAPI.")).toBeInTheDocument();
  });

  it("wires top-bar Refresh in ConnectedProviderDetailModal for router-derived cliproxy:aN accounts", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: routerRows } };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              "cliproxy:a6": { profileId: "cliproxy:a6", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
            },
          },
        };
      }
      if (method === "routers.panel.sync") {
        return { ok: true, payload: { ok: true, instanceId: "cliproxy", status: { instanceId: "cliproxy", supported: true } } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="cliproxy"
        profileId="cliproxy:a6"
        title="CLIProxyAPI"
        account={{
          provider: "cliproxy",
          profileId: "cliproxy:a6",
          profileSource: "api_key",
          customName: "SENT",
          fetchedAt: 0,
        }}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    const actionBar = dialog.querySelector('[data-provider-detail-actions="cliproxy:a6"]') as HTMLElement;
    expect(actionBar).not.toBeNull();

    const refreshBtn = await within(actionBar).findByRole("button", { name: /^Refresh$/i });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("routers.panel.sync", { instanceId: "cliproxy" });
    });
    expect(await within(actionBar).findByText("Refreshed from CLIProxyAPI.")).toBeInTheDocument();
  });

  it("reports Couldn't read X's accounts when routers.panel.sync returns read: failed (review P3-1)", async () => {
    state.toast.success.mockClear();
    state.toast.error.mockClear();
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: { providers: routerRows, accountOrder: { cliproxy: ["cliproxy:a6", "cliproxy:default"] } },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              "cliproxy:a6": { profileId: "cliproxy:a6", rows: [{ kind: "chat", routable: true, phrase: "In your plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "In your plan" }],
              },
            },
          },
        };
      }
      if (method === "routers.panel.sync") {
        return {
          ok: true,
          payload: { ok: true, instanceId: "cliproxy", read: "failed", status: { instanceId: "cliproxy", supported: true } },
        };
      }
      if (method === "models.list") return { ok: true, payload: { models: [] } };
      return { ok: true, payload: {} };
    });

    // 1. Routers connection card Sync shows error toast instead of success toast.
    render(<ProvidersSection />);
    await screen.findByText("SENT");
    const routerCard = document.querySelector('[data-router-connection-card="cliproxy:default"]') as HTMLElement;
    expect(routerCard).not.toBeNull();
    fireEvent.click(within(routerCard).getByRole("button", { name: /^Sync$/i }));
    await waitFor(() => {
      expect(state.toast.error).toHaveBeenCalledWith("Couldn't read CLIProxyAPI's accounts.");
    });
    expect(state.toast.success).not.toHaveBeenCalled();

    // 2. Derived router-account window top-bar Refresh shows error alert instead of "Refreshed from ...".
    fireEvent.click(screen.getByText("SENT"));
    const dialog = await screen.findByRole("dialog");
    const actionBar = dialog.querySelector('[data-provider-detail-actions="cliproxy:a6"]') as HTMLElement;
    fireEvent.click(within(actionBar).getByRole("button", { name: /^Refresh$/i }));
    expect(await within(actionBar).findByText("Couldn't read CLIProxyAPI's accounts.")).toBeInTheDocument();
    expect(within(actionBar).queryByText("Refreshed from CLIProxyAPI.")).toBeNull();

    // 3. ConnectedProviderDetailModal also surfaces read: "failed" honestly.
    cleanup();
    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="cliproxy"
        profileId="cliproxy:a6"
        title="CLIProxyAPI"
        account={{
          provider: "cliproxy",
          profileId: "cliproxy:a6",
          profileSource: "api_key",
          customName: "SENT",
          fetchedAt: 0,
        }}
      />,
    );
    const connectedDialog = await screen.findByRole("dialog");
    const connectedBar = connectedDialog.querySelector('[data-provider-detail-actions="cliproxy:a6"]') as HTMLElement;
    fireEvent.click(await within(connectedBar).findByRole("button", { name: /^Refresh$/i }));
    expect(await within(connectedBar).findByText("Couldn't read CLIProxyAPI's accounts.")).toBeInTheDocument();
    expect(within(connectedBar).queryByText("Refreshed from CLIProxyAPI.")).toBeNull();
  });
});
