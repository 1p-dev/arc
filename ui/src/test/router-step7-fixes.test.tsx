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

const SENT_ID = "openai-codex:via:cliproxy:a6";
const D1_ID = "google-antigravity:via:cliproxy:a2";
const D4_ID = "anthropic:via:cliproxy:a7";

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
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
      key: D4_ID,
      family: "Claude",
      providerId: "anthropic",
      profileId: D4_ID,
      viaLabel: "CLIProxyAPI",
      provider: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: D4_ID,
        viaLabel: "CLIProxyAPI",
        status: "active",
        windows: [{ label: "Week", usedPercent: 82 }],
      },
      percents: [82],
      max: 82,
      tokenUsage: null,
      account: {
        provider: "anthropic",
        profileId: D4_ID,
        profileSource: "oauth",
        customName: "D4",
        email: "d4@example.com",
        fetchedAt: 0,
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a7",
          ref: "a7",
          label: "CLIProxyAPI",
        },
      },
      name: "D4",
    };

    const cooled = {
      profileId: "",
      provider: "anthropic",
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
        ownerBilling: {
          configurable: true,
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
      },
      {
        id: SENT_ID,
        provider: "openai-codex",
        source: "profile",
        type: "oauth",
        customName: "SENT",
        accountKind: "subscription",
        ownerBilling: { configurable: true, models: {} },
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a6",
          ref: "a6",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "openai-codex",
          profileId: SENT_ID,
          profileSource: "oauth",
          email: "sent@example.com",
          plan: "plus",
          planLabel: "ChatGPT Plus",
          fetchedAt: 0,
        },
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: rows, accountOrder: { "openai-codex": [SENT_ID] } } };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              [SENT_ID]: { profileId: SENT_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }],
              },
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
    expect(within(dialog).getAllByText("ChatGPT Plus").length).toBeGreaterThanOrEqual(1);
  });

  it("shows ChatGPT Plus in ConnectedProviderDetailModal when opened without explicit planTier", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: SENT_ID,
                provider: "openai-codex",
                source: "profile",
                type: "oauth",
                customName: "SENT",
                accountKind: "subscription",
                via: {
                  adapter: "cliproxy",
                  connectionProfileId: "cliproxy:default",
                  prefix: "a6",
                  ref: "a6",
                  label: "CLIProxyAPI",
                },
                account: {
                  provider: "openai-codex",
                  profileId: SENT_ID,
                  profileSource: "oauth",
                  email: "sent@example.com",
                  plan: "plus",
                  planLabel: "ChatGPT Plus",
                  fetchedAt: 0,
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
              [SENT_ID]: { profileId: SENT_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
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
        providerId="openai-codex"
        profileId={SENT_ID}
        title="ChatGPT"
        account={{
          provider: "openai-codex",
          profileId: SENT_ID,
          profileSource: "oauth",
          customName: "SENT",
          fetchedAt: 0,
        }}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getAllByText("ChatGPT Plus").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("renders the most constrained serving group usage bar (84%) on an Antigravity Accounts list row", async () => {
    // Sample Antigravity windows: Gemini Models · Week 84% (serving),
    // Gemini Models · 5h 15% (serving), Claude and GPT models · Week Blocked 100% (spent group).
    state.usageSnapshots.current = [
      {
        provider: "google-antigravity",
        displayName: "Antigravity",
        profileId: D1_ID,
        viaLabel: "CLIProxyAPI",
        status: "active",
        windows: [
          { label: "Gemini Models · Week", usedPercent: 84, accountWide: false },
          { label: "Gemini Models · 5h", usedPercent: 15, accountWide: false },
          { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, accountWide: false },
        ],
      },
    ];

    const rows = [
      {
        id: D1_ID,
        provider: "google-antigravity",
        source: "profile",
        type: "oauth",
        customName: "D1",
        accountKind: "subscription",
        ownerBilling: { configurable: true, models: {} },
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "a2",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "google-antigravity",
          profileId: D1_ID,
          profileSource: "oauth",
          email: "d1@example.com",
          fetchedAt: 0,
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

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: rows, accountOrder: { "google-antigravity": [D1_ID] } } };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              [D1_ID]: { profileId: D1_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }],
              },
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
      id: SENT_ID,
      provider: "openai-codex",
      source: "profile",
      type: "oauth",
      customName: "SENT",
      accountKind: "subscription",
      ownerBilling: { configurable: true, models: {} },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a6",
        ref: "a6",
        label: "CLIProxyAPI",
      },
      account: {
        provider: "openai-codex",
        profileId: SENT_ID,
        profileSource: "oauth",
        email: "sent@example.com",
        plan: "plus",
        planLabel: "ChatGPT Plus",
        fetchedAt: 0,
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
          payload: { providers: routerRows, accountOrder: { "openai-codex": [SENT_ID] } },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              [SENT_ID]: { profileId: SENT_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }],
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
    const derivedRow = document.querySelector(`[data-routing-row="${SENT_ID}"]`) as HTMLElement;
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

  it("wires top-bar Refresh in the virtual router-account window (ProvidersSection) to routers.panel.sync", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: { providers: routerRows, accountOrder: { "openai-codex": [SENT_ID] } },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              [SENT_ID]: { profileId: SENT_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }],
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
    const actionBar = dialog.querySelector(`[data-provider-detail-actions="${SENT_ID}"]`) as HTMLElement;
    expect(actionBar).not.toBeNull();
    const refreshBtn = within(actionBar).getByRole("button", { name: /^Refresh$/i });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("routers.panel.sync", { instanceId: "cliproxy" });
    });
    expect(await within(actionBar).findByText("Refreshed from CLIProxyAPI.")).toBeInTheDocument();
  });

  it("wires top-bar Refresh in ConnectedProviderDetailModal for virtual via:cliproxy accounts", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: routerRows } };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              [SENT_ID]: { profileId: SENT_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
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
        providerId="openai-codex"
        profileId={SENT_ID}
        title="ChatGPT"
        account={{
          provider: "openai-codex",
          profileId: SENT_ID,
          profileSource: "oauth",
          customName: "SENT",
          fetchedAt: 0,
        }}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    const actionBar = dialog.querySelector(`[data-provider-detail-actions="${SENT_ID}"]`) as HTMLElement;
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
          payload: { providers: routerRows, accountOrder: { "openai-codex": [SENT_ID] } },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            accounts: {
              [SENT_ID]: { profileId: SENT_ID, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
              "cliproxy:default": {
                profileId: "cliproxy:default",
                rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }],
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

    // 2. Virtual router-account window top-bar Refresh shows error alert instead of "Refreshed from ...".
    fireEvent.click(screen.getByText("SENT"));
    const dialog = await screen.findByRole("dialog");
    const actionBar = dialog.querySelector(`[data-provider-detail-actions="${SENT_ID}"]`) as HTMLElement;
    fireEvent.click(within(actionBar).getByRole("button", { name: /^Refresh$/i }));
    expect(await within(actionBar).findByText("Couldn't read CLIProxyAPI's accounts.")).toBeInTheDocument();
    expect(within(actionBar).queryByText("Refreshed from CLIProxyAPI.")).toBeNull();

    // 3. ConnectedProviderDetailModal also surfaces read: "failed" honestly.
    cleanup();
    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        profileId={SENT_ID}
        title="ChatGPT"
        account={{
          provider: "openai-codex",
          profileId: SENT_ID,
          profileSource: "oauth",
          customName: "SENT",
          fetchedAt: 0,
        }}
      />,
    );
    const connectedDialog = await screen.findByRole("dialog");
    const connectedBar = connectedDialog.querySelector(`[data-provider-detail-actions="${SENT_ID}"]`) as HTMLElement;
    fireEvent.click(await within(connectedBar).findByRole("button", { name: /^Refresh$/i }));
    expect(await within(connectedBar).findByText("Couldn't read CLIProxyAPI's accounts.")).toBeInTheDocument();
    expect(within(connectedBar).queryByText("Refreshed from CLIProxyAPI.")).toBeNull();
  });
});
