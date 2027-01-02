/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountIssue, ProviderUsageSnapshot } from "@/gateway/providerUsage";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const usageSnapshots: { current: ProviderUsageSnapshot[] } = { current: [] };
  const healthIssues: { current: ProviderAccountIssue[] } = { current: [] };
  const openedAddDialogs: Array<{ open: boolean; opensOn: unknown }> = [];
  return {
    request,
    usageSnapshots,
    healthIssues,
    openedAddDialogs,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}), onStatus: () => () => {} },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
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
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: state.healthIssues.current }, loading: false }),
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
vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: (props: { open?: boolean; opensOn?: unknown }) => {
    if (props.open) {
      state.openedAddDialogs.push({ open: true, opensOn: props.opensOn });
      return <div data-testid="add-account-dialog" />;
    }
    return null;
  },
}));

import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { AccountAlertLine } from "@/components/shell/provider-status/AccountAlertLine";
import { resolveHeaderProviderAlert, type HeaderChip } from "@/components/shell/provider-status/header-chips";
import { headerChipTileState, tileValueText } from "@/components/shell/provider-status/tile-state";
import { invalidateProviderAccounts, loadProviderAccounts } from "@/gateway/providerAccounts";

const VIA_ID = "anthropic:via:cliproxy:a1";
const DIRECT_ID = "anthropic:default";
const API_KEY_ID = "openai:key-1";
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function signedOutHealthIssue(profileId: string): ProviderAccountIssue {
  return {
    profileId,
    provider: "anthropic",
    label: "Claude",
    reason: "auth_permanent",
    severity: "error",
    title: "Signed out",
    message: "The sign-in expired.",
    action: "reconnect",
    actionLabel: "Sign in again",
    attention: true,
    credentialType: "oauth",
    source: "oauth_refresh",
  };
}

function routerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: VIA_ID,
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    customName: "Claude Router",
    accountKind: "subscription",
    routerSignInFailed: true,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "ref-a1",
      label: "CLIProxyAPI",
    },
    account: {
      provider: "anthropic",
      profileId: VIA_ID,
      profileSource: "oauth",
      email: "router-user@example.test", // pii-ok: fake
      planLabel: "Claude Max",
      fetchedAt: NOW,
    },
    ...overrides,
  };
}

function mockGatewayRows(rows: unknown[]) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") {
      return {
        ok: true,
        payload: {
          providers: rows,
          accountOrder: { anthropic: [VIA_ID, DIRECT_ID], openai: [API_KEY_ID] },
        },
      };
    }
    if (method === "providers.usedFor") {
      return {
        ok: true,
        payload: {
          accounts: Object.fromEntries(
            (rows as Array<{ id: string }>).map((row) => [
              row.id,
              { profileId: row.id, rows: [{ kind: "chat", routable: true, phrase: "in_your_plan" }] },
            ]),
          ),
        },
      };
    }
    if (method === "pools.list") {
      const accountIds = (rows as Array<{ id: string; provider?: string }>)
        .filter((row) => row.provider !== "cliproxy")
        .map((row) => row.id);
      return {
        ok: true,
        payload: {
          pools: [
            {
              id: "default",
              name: "Default Pool",
              isDefault: true,
              revision: "rev-1",
              accountOrder: accountIds,
              strategy: { kind: "inherit" },
              accountCount: accountIds.length,
            },
          ],
          defaultPoolId: "default",
          unpooledProfileIds: [],
        },
      };
    }
    if (method === "models.list") return { ok: true, payload: { models: [] } };
    if (method === "routers.panel.status") {
      return { ok: true, payload: { instanceId: "cliproxy", ready: true, links: {} } };
    }
    return { ok: true, payload: {} };
  });
}

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  state.usageSnapshots.current = [];
  state.healthIssues.current = [];
  state.openedAddDialogs.length = 0;
  invalidateProviderAccounts();
});

afterEach(() => {
  cleanup();
  invalidateProviderAccounts();
});

describe("router signed-out label and sign-in button across UI surfaces", () => {
  it("propagates routerSignInFailed through loadProviderAccounts onto profiles and byProfile", async () => {
    const gw = {
      status: "connected",
      request: vi.fn(async () => ({
        ok: true,
        payload: {
          providers: [
            routerRow({ routerSignInFailed: true }),
            {
              id: DIRECT_ID,
              provider: "anthropic",
              source: "profile",
              type: "oauth",
              account: {
                provider: "anthropic",
                profileSource: "oauth",
                email: "direct@example.test", // pii-ok: fake
                fetchedAt: NOW,
              },
            },
          ],
          accountOrder: {},
        },
      })),
    } as unknown as GatewayClient;

    const map = await loadProviderAccounts(gw, { force: true });
    expect(map?.profiles?.[VIA_ID]?.routerSignInFailed).toBe(true);
    expect(map?.byProfile[VIA_ID]?.routerSignInFailed).toBe(true);
    expect(map?.profiles?.[DIRECT_ID]?.routerSignInFailed).toBeUndefined();
    expect(map?.byProfile[DIRECT_ID]?.routerSignInFailed).toBeUndefined();
  });

  it("shows Signed out from routerSignInFailed in Accounts list & modal, opens router panel with named account (no API key dialog), and clears once unflagged", async () => {
    state.usageSnapshots.current = [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: VIA_ID,
        viaLabel: "CLIProxyAPI",
        status: "active",
        windows: [{ label: "5h", usedPercent: 20 }],
      },
    ];
    mockGatewayRows([
      {
        id: "cliproxy:default",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerType: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
      },
      routerRow({ routerSignInFailed: true }),
    ]);

    const { unmount } = render(<ProvidersSection />);
    const row = await screen.findByText("Claude Router");
    expect(screen.getByText("Signed out")).toBeInTheDocument();

    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Signed out")).toBeInTheDocument();
    const link = within(dialog).getByRole("link", { name: "Sign in in CLIProxyAPI" });
    expect(link).toHaveAttribute("href", "/admin/routers/cliproxy");
    expect(dialog.querySelector(`[data-router-sign-in-notice="${VIA_ID}"]`)?.textContent).toContain(
      "Pick router-user@example.test in CLIProxyAPI to sign in again.", // pii-ok: fake
    );
    expect(within(dialog).queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(state.openedAddDialogs).toEqual([]);

    unmount();

    // Prefix fallback when email is absent.
    mockGatewayRows([
      routerRow({
        routerSignInFailed: true,
        account: { provider: "anthropic", profileId: VIA_ID, profileSource: "oauth", fetchedAt: NOW },
      }),
    ]);
    const second = render(<ProvidersSection />);
    fireEvent.click(await screen.findByText("Claude Router"));
    const secondDialog = await screen.findByRole("dialog");
    expect(secondDialog.querySelector(`[data-router-sign-in-notice="${VIA_ID}"]`)?.textContent).toContain(
      "Pick a1 in CLIProxyAPI to sign in again.",
    );
    second.unmount();

    // Label clears once routerSignInFailed is gone.
    mockGatewayRows([routerRow({ routerSignInFailed: undefined })]);
    render(<ProvidersSection />);
    await screen.findByText("Claude Router");
    expect(screen.queryByText("Signed out")).toBeNull();
  });

  it("shows Signed out and the router sign-in button in the tile-opened ConnectedProviderDetailModal (never an API key form), and clears when unflagged", async () => {
    mockGatewayRows([routerRow({ routerSignInFailed: true })]);

    const { rerender } = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={VIA_ID}
        title="Claude"
        healthIssue={null}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByText("Signed out")).toBeInTheDocument();
      expect(within(dialog).getByRole("link", { name: "Sign in in CLIProxyAPI" })).toHaveAttribute(
        "href",
        "/admin/routers/cliproxy",
      );
    });
    expect(dialog.querySelector(`[data-router-sign-in-notice="${VIA_ID}"]`)?.textContent).toContain(
      "Pick router-user@example.test in CLIProxyAPI to sign in again.", // pii-ok: fake
    );
    expect(within(dialog).queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(state.openedAddDialogs).toEqual([]);

    // Also responds to a signed-out usageSnapshot when opened from a status tile.
    mockGatewayRows([routerRow({ routerSignInFailed: undefined })]);
    rerender(
      <ConnectedProviderDetailModal
        open={false}
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={VIA_ID}
        title="Claude"
        healthIssue={null}
      />,
    );
    rerender(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={VIA_ID}
        title="Claude"
        healthIssue={null}
        usageSnapshot={{
          provider: "anthropic",
          displayName: "Claude",
          profileId: VIA_ID,
          viaLabel: "CLIProxyAPI",
          status: "needs-sign-in",
          windows: [],
          error: "Signed out",
        }}
      />,
    );
    const usageDialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(usageDialog).getByRole("link", { name: "Sign in in CLIProxyAPI" })).toHaveAttribute(
        "href",
        "/admin/routers/cliproxy",
      );
    });
  });

  it("clears Signed out live while ConnectedProviderDetailModal stays open when the live account prop clears despite a stale opening row", async () => {
    mockGatewayRows([routerRow({ routerSignInFailed: true })]);
    const liveAccount = {
      provider: "anthropic",
      profileId: VIA_ID,
      profileSource: "oauth" as const,
      email: "router-user@example.test", // pii-ok: fake
      planLabel: "Claude Max",
      fetchedAt: NOW,
      routerSignInFailed: true,
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "ref-a1",
        label: "CLIProxyAPI",
      },
    };

    const { rerender } = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={VIA_ID}
        title="Claude"
        account={liveAccount}
        healthIssue={null}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    // Wait until onboard.status has populated row (with stale routerSignInFailed: true).
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("onboard.status", {});
      expect(within(dialog).getByText("Signed out")).toBeInTheDocument();
      expect(within(dialog).getByRole("link", { name: "Sign in in CLIProxyAPI" })).toBeInTheDocument();
    });

    // Live account prop updates while the modal remains open (row is not refetched).
    rerender(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={VIA_ID}
        title="Claude"
        account={{ ...liveAccount, routerSignInFailed: undefined }}
        healthIssue={null}
      />,
    );

    await waitFor(() => {
      expect(within(dialog).queryByText("Signed out")).toBeNull();
      expect(within(dialog).queryByRole("link", { name: "Sign in in CLIProxyAPI" })).toBeNull();
    });
  });

  it("does not mark direct OAuth or real API-key accounts signed out in ConnectedProviderDetailModal from a usage 401 snapshot alone", async () => {
    const signedOutUsageSnapshot: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: DIRECT_ID,
      status: "needs-sign-in",
      windows: [],
      error: "Signed out",
    };

    mockGatewayRows([
      {
        id: DIRECT_ID,
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        customName: "Direct Claude",
        accountKind: "subscription",
        account: {
          provider: "anthropic",
          profileId: DIRECT_ID,
          profileSource: "oauth",
          email: "direct@example.test", // pii-ok: fake
          fetchedAt: NOW,
        },
      },
    ]);

    const directModal = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={DIRECT_ID}
        title="Claude"
        healthIssue={null}
        usageSnapshot={signedOutUsageSnapshot}
      />,
    );
    const directDialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("onboard.status", {});
    });
    expect(within(directDialog).queryByText("Signed out")).toBeNull();
    expect(within(directDialog).queryByRole("button", { name: "Sign in again" })).toBeNull();
    directModal.unmount();

    mockGatewayRows([
      {
        id: API_KEY_ID,
        provider: "openai",
        source: "profile",
        type: "api_key",
        customName: "OpenAI Key",
        accountKind: "api",
      },
    ]);
    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai"
        profileId={API_KEY_ID}
        title="OpenAI"
        healthIssue={null}
        usageSnapshot={{ ...signedOutUsageSnapshot, provider: "openai", profileId: API_KEY_ID }}
      />,
    );
    const keyDialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(keyDialog).queryByText("Signed out")).toBeNull();
      expect(within(keyDialog).queryByRole("button", { name: "Sign in again" })).toBeNull();
    });
  });

  it("shows Signed out on header status tiles and alert line from routerSignInFailed alone and clears back to the meter when unflagged", () => {
    const makeChip = (accountOverrides: Record<string, unknown> = {}): HeaderChip => ({
      key: VIA_ID,
      family: "Claude",
      providerId: "anthropic",
      profileId: VIA_ID,
      viaLabel: "CLIProxyAPI",
      provider: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: VIA_ID,
        viaLabel: "CLIProxyAPI",
        status: "active",
        windows: [{ label: "5h", usedPercent: 42 }],
      },
      percents: [42],
      max: 42,
      tokenUsage: null,
      account: {
        provider: "anthropic",
        profileId: VIA_ID,
        profileSource: "oauth",
        email: "router-user@example.test", // pii-ok: fake
        fetchedAt: NOW,
        routerSignInFailed: true,
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "ref-a1",
          label: "CLIProxyAPI",
        },
        ...accountOverrides,
      },
    });

    const flaggedChip = makeChip();
    expect(resolveHeaderProviderAlert(flaggedChip, null, null)).toEqual({ kind: "error", error: "Signed out" });
    const flaggedState = headerChipTileState(flaggedChip, null, null);
    expect(tileValueText(flaggedState)).toBe("Signed out");

    render(
      <AccountAlertLine
        chip={flaggedChip}
        name="Claude"
        state={flaggedState}
        cooled={null}
        healthIssue={null}
        now={NOW}
        onStatusRefresh={() => {}}
      />,
    );
    expect(screen.getByText(/Pick router-user@example\.test in CLIProxyAPI to sign in again\./)).toBeInTheDocument();

    // Clears back to meter once routerSignInFailed is gone.
    const clearedChip = makeChip({ routerSignInFailed: undefined });
    expect(resolveHeaderProviderAlert(clearedChip, null, null)).toBeNull();
    expect(tileValueText(headerChipTileState(clearedChip, null, null))).toBe("42%");

    // Suppressed when routerDown, disabledInRouter, routerPaused, or suspendedByProvider.
    expect(resolveHeaderProviderAlert(makeChip({ routerDown: true }), null, null)).toBeNull();
    expect(resolveHeaderProviderAlert(makeChip({ disabledInRouter: true }), null, null)).toBeNull();
    expect(resolveHeaderProviderAlert(makeChip({ routerPaused: true }), null, null)).toBeNull();
    expect(resolveHeaderProviderAlert(makeChip({ suspendedByProvider: {} }), null, null)).toBeNull();
  });

  it("keeps direct OAuth and real API-key accounts unchanged and preserves Router unreachable ahead of Signed out", async () => {
    // 1. Direct OAuth signed-out account still shows Sign in again and opens AddAccountDialog.
    mockGatewayRows([
      {
        id: DIRECT_ID,
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        customName: "Direct Claude",
        accountKind: "subscription",
        account: {
          provider: "anthropic",
          profileId: DIRECT_ID,
          profileSource: "oauth",
          email: "direct@example.test", // pii-ok: fake
          fetchedAt: NOW,
        },
      },
    ]);
    const directModal = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId={DIRECT_ID}
        title="Claude"
        healthIssue={signedOutHealthIssue(DIRECT_ID)}
      />,
    );
    const directDialog = await screen.findByRole("dialog");
    const signInBtn = await within(directDialog).findByRole("button", { name: "Sign in again" });
    expect(directDialog.querySelector(`[data-router-sign-in-link="${DIRECT_ID}"]`)).toBeNull();
    fireEvent.click(signInBtn);
    expect(state.openedAddDialogs).toHaveLength(1);
    expect(state.openedAddDialogs[0]?.opensOn).toEqual({
      step: "connect",
      providerId: "anthropic",
      profileId: DIRECT_ID,
    });
    directModal.unmount();

    // 2. Real API-key account shows no Signed out badge and no router sign-in link.
    state.openedAddDialogs.length = 0;
    mockGatewayRows([
      {
        id: API_KEY_ID,
        provider: "openai",
        source: "profile",
        type: "api_key",
        customName: "OpenAI Key",
        accountKind: "api",
      },
    ]);
    const keyModal = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai"
        profileId={API_KEY_ID}
        title="OpenAI"
        healthIssue={null}
      />,
    );
    const keyDialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(keyDialog).queryByText("Signed out")).toBeNull();
      expect(within(keyDialog).queryByRole("link", { name: /Sign in in/i })).toBeNull();
    });
    keyModal.unmount();

    // 3. Existing Router unreachable still wins over Signed out when routerDown is true.
    mockGatewayRows([routerRow({ routerSignInFailed: true, routerDown: true })]);
    render(<ProvidersSection />);
    await screen.findByText("Claude Router");
    expect(screen.getByText("Router unreachable")).toBeInTheDocument();
    expect(screen.queryByText("Signed out")).toBeNull();
  });
});
