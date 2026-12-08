/** @vitest-environment jsdom */

/**
 * T-1208 (Bug 2): details window "Remove from <pool>" always routes through `PoolMembershipDialog` and
 * `pools.removeAccount` first; full "Disconnect" reads live pools from the server, names every pool it leaves,
 * asks once, and passes `confirmPoolIds` to `onboard.auth.remove`.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}), onStatus: vi.fn(() => () => {}) },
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
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: ({ actions }: { actions?: Parameters<typeof AccountActionBar>[0]["actions"] }) =>
      actions ? (
        <div data-test-modal>
          <AccountActionBar actions={actions} />
        </div>
      ) : null,
  };
});

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";

const CLAUDE = {
  id: "anthropic:default",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  customName: "Claude G1",
};

type PoolState = Array<{ id: string; name: string; isDefault: boolean; accountOrder: string[]; strategy: { kind: "inherit" }; accountCount: number }>;

function makePool(id: string, name: string, accountOrder: string[], isDefault = false) {
  return {
    id,
    name,
    isDefault,
    accountOrder,
    strategy: { kind: "inherit" as const },
    accountCount: accountOrder.length,
  };
}

const callsOf = (method: string) => state.request.mock.calls.filter(([name]) => name === method);

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
});

afterEach(() => cleanup());

describe("Details window Remove from pool & Disconnect (T-1208)", () => {
  it("Remove from Default Pool inside details window keeps the account in G1 and never calls onboard.auth.remove", async () => {
    let serverPools: PoolState = [
      makePool("default", "Default Pool", [CLAUDE.id], true),
      makePool("g1", "G1", [CLAUDE.id], false),
    ];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [CLAUDE] } };
      if (method === "pools.list") return { ok: true, payload: { pools: serverPools, defaultPoolId: "default" } };
      if (method === "pools.removeAccount") {
        serverPools = serverPools.map((p) =>
          p.id === params?.poolId
            ? { ...p, accountOrder: p.accountOrder.filter((id) => id !== params?.profileId) }
            : p,
        );
        return { ok: true, payload: { removedFrom: [params?.poolId] } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));

    const removeBtn = await screen.findByRole("button", { name: "Remove from Default Pool" });
    expect(removeBtn.getAttribute("data-account-remove-from-pool")).toBe(CLAUDE.id);
    fireEvent.click(removeBtn);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Remove Claude G1 from Default Pool?");
    expect(dialog).toHaveTextContent("It stays in G1 unless you remove it from those too.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from Default Pool" }));

    await waitFor(() => expect(callsOf("pools.removeAccount")).toHaveLength(1));
    expect(callsOf("pools.removeAccount")[0]?.[1]).toEqual({ profileId: CLAUDE.id, poolId: "default" });
    expect(callsOf("onboard.auth.remove")).toHaveLength(0);
  });

  it("keeps the account when another request adds it to G1 after the Remove dialog opens (stale-dialog race)", async () => {
    let serverPools: PoolState = [
      makePool("default", "Default Pool", [CLAUDE.id], true),
      makePool("g1", "G1", [], false),
    ];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [CLAUDE] } };
      if (method === "pools.list") return { ok: true, payload: { pools: serverPools, defaultPoolId: "default" } };
      if (method === "pools.removeAccount") {
        // Server sees the account is now ALSO in G1 -> removes from Default only and succeeds!
        serverPools = serverPools.map((p) =>
          p.id === params?.poolId
            ? { ...p, accountOrder: p.accountOrder.filter((id) => id !== params?.profileId) }
            : p,
        );
        return { ok: true, payload: { removedFrom: ["default"] } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove from Default Pool" }));

    const dialog = await screen.findByRole("alertdialog");
    // Dialog opened while Default was its only pool.
    expect(dialog).toHaveTextContent("Default Pool is the only pool it's in.");

    // Another request adds CLAUDE to G1 before the user clicks Disconnect!
    serverPools = [
      makePool("default", "Default Pool", [CLAUDE.id], true),
      makePool("g1", "G1", [CLAUDE.id], false),
    ];

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(callsOf("pools.removeAccount")).toHaveLength(1));
    expect(callsOf("onboard.auth.remove")).toHaveLength(0);
    expect(state.toast.success).toHaveBeenCalledWith(expect.stringContaining("stays in another pool"));
  });

  it("last-pool flow disconnects after one confirm and passes confirmPoolIds from pool_remove_last_pool", async () => {
    const serverPools: PoolState = [
      makePool("default", "Default Pool", [CLAUDE.id], true),
      makePool("g1", "G1", [], false),
    ];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [CLAUDE] } };
      if (method === "pools.list") return { ok: true, payload: { pools: serverPools, defaultPoolId: "default" } };
      if (method === "pools.removeAccount") {
        return {
          ok: false,
          error: {
            code: "pool_remove_last_pool",
            message: "last pool",
            details: {
              accounts: [{ id: CLAUDE.id }],
              poolsByAccount: { [CLAUDE.id]: [{ id: "default", name: "Default Pool" }] },
            },
          },
        };
      }
      if (method === "onboard.auth.remove") {
        return Array.isArray(params?.confirmPoolIds) && params.confirmPoolIds[0] === "default"
          ? { ok: true, payload: { ok: true } }
          : {
              ok: false,
              error: {
                code: "pool_disconnect_confirm",
                details: { pools: [{ id: "default", name: "Default Pool" }] },
              },
            };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove from Default Pool" }));

    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(callsOf("onboard.auth.remove")).toHaveLength(1));
    expect(callsOf("pools.removeAccount")).toHaveLength(1);
    expect(callsOf("onboard.auth.remove")[0]?.[1]).toEqual({
      profileId: CLAUDE.id,
      confirmPoolIds: ["default"],
    });
  });

  it("explicit Disconnect names live pools, passes confirmPoolIds, and re-asks if pools changed meanwhile", async () => {
    let serverPools: PoolState = [
      makePool("default", "Default Pool", [CLAUDE.id], true),
      makePool("g1", "G1", [CLAUDE.id], false),
    ];
    let removeAttempts = 0;

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [CLAUDE] } };
      if (method === "pools.list") return { ok: true, payload: { pools: serverPools, defaultPoolId: "default" } };
      if (method === "onboard.auth.remove") {
        removeAttempts += 1;
        if (removeAttempts === 1) {
          // Simulate Studio being added while the dialog was open -> server refuses stale confirmPoolIds!
          serverPools = [...serverPools, makePool("studio", "Studio", [CLAUDE.id], false)];
          return {
            ok: false,
            error: {
              code: "pool_disconnect_confirm",
              message: "Pools changed",
              details: {
                pools: [
                  { id: "default", name: "Default Pool" },
                  { id: "g1", name: "G1" },
                  { id: "studio", name: "Studio" },
                ],
              },
            },
          };
        }
        return { ok: true, payload: { ok: true } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    const firstDialog = await screen.findByRole("alertdialog");
    expect(firstDialog).toHaveTextContent("Disconnect Claude G1?");
    expect(firstDialog).toHaveTextContent("This disconnects it from Default Pool, G1.");
    fireEvent.click(within(firstDialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(callsOf("onboard.auth.remove")).toHaveLength(1));
    expect(callsOf("onboard.auth.remove")[0]?.[1]).toEqual({
      profileId: CLAUDE.id,
      confirmPoolIds: ["default", "g1"],
    });

    // Server refused stale pools -> dialog reopens naming the fresh pools.
    const refreshedDialog = await screen.findByRole("alertdialog");
    expect(refreshedDialog).toHaveTextContent("This disconnects it from Default Pool, G1, Studio.");
    fireEvent.click(within(refreshedDialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(callsOf("onboard.auth.remove")).toHaveLength(2));
    expect(callsOf("onboard.auth.remove")[1]?.[1]).toEqual({
      profileId: CLAUDE.id,
      confirmPoolIds: ["default", "g1", "studio"],
    });
  });

  it("ConnectedProviderDetailModal Disconnect reads live pools and sends confirmPoolIds", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [CLAUDE] } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            pools: [
              makePool("default", "Default Pool", [CLAUDE.id], true),
              makePool("g1", "G1", [CLAUDE.id], false),
            ],
            defaultPoolId: "default",
          },
        };
      }
      if (method === "onboard.auth.remove") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={vi.fn()}
        providerId="anthropic"
        profileId={CLAUDE.id}
        title="Claude"
      />,
    );

    const disconnectBtn = await screen.findByRole("button", { name: "Disconnect" });
    fireEvent.click(disconnectBtn);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("This disconnects it from Default Pool, G1.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(callsOf("onboard.auth.remove")).toHaveLength(1));
    expect(callsOf("onboard.auth.remove")[0]?.[1]).toEqual({
      profileId: CLAUDE.id,
      confirmPoolIds: ["default", "g1"],
    });
  });

  it("Disconnect on a router connection names the pools of its derived copies on the first ask (P2-2)", async () => {
    const ROUTER = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      customName: "CLIProxyAPI",
    };
    const COPY = {
      id: "anthropic:via:cliproxy:a1",
      provider: "anthropic",
      source: "profile",
      type: "api_key",
      customName: "D1",
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", label: "CLIProxyAPI", prefix: "a1", ref: "r1" },
    };
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [ROUTER, COPY] } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            pools: [
              makePool("default", "Default Pool", [], true),
              makePool("g1", "G1", [COPY.id], false),
            ],
            defaultPoolId: "default",
          },
        };
      }
      if (method === "onboard.auth.remove") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={vi.fn()}
        providerId="cliproxy"
        profileId={ROUTER.id}
        title="CLIProxyAPI"
      />,
    );

    // Wait for onboard.status to populate derivedProfileIds, then press Disconnect.
    await waitFor(() => expect(callsOf("onboard.status")).toHaveLength(1));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("This disconnects it from G1.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(callsOf("onboard.auth.remove")).toHaveLength(1));
    expect(callsOf("onboard.auth.remove")[0]?.[1]).toEqual({
      profileId: ROUTER.id,
      confirmPoolIds: ["g1"],
    });
  });
});
