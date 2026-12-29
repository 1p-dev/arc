/** @vitest-environment jsdom */

/**
 * T-1209 item 1: A newly connected client-key-only router waiting on D-1201 Allow
 * says plainly on the Routers card (and in Settings) that chat won't use the
 * connection until the owner clicks Allow, offers Allow right on the card, and
 * shows Chat on once allowed.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["cliproxy"], rules: [], lists: [] })),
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
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  const { UsedForSection } = await import("@/components/provider-detail/UsedForSection");
  return {
    ProviderDetailModal: (props: {
      profileId?: string;
      actions?: Parameters<typeof AccountActionBar>[0]["actions"];
      usedFor?: Parameters<typeof UsedForSection>[0];
      focusSection?: "used-for";
    }) => (
      <div data-test-modal={props.profileId} data-focus-section={props.focusSection ?? ""}>
        {props.actions ? <AccountActionBar actions={props.actions} /> : null}
        {props.usedFor ? <UsedForSection {...props.usedFor} /> : null}
      </div>
    ),
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { RoutersConnectionBlock } from "@/components/settings/pools/RoutersConnectionBlock";
import { ProvidersSection } from "@/components/settings/ProvidersSection";

const wire = (kind: string, routable: boolean, phrase: string, extra: Record<string, unknown> = {}) => ({
  kind,
  place: routable ? "routable" : "not_routable",
  routable,
  phrase,
  canBill: phrase === "pay_per_use" || phrase === "plan_can_cost_extra",
  ...extra,
});

beforeEach(() => {
  state.request.mockReset();
  state.routing.getTable.mockClear();
  state.routing.setTable.mockClear();
  state.toast.success.mockClear();
  state.toast.error.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("RoutersConnectionBlock: Allow wait visibility and post-Allow status", () => {
  it("shows Finish setup, plain chat wait wording, and an Allow button on a held client-key-only router card", () => {
    state.request.mockResolvedValue({ ok: false });
    const onFinishSetup = vi.fn();

    render(
      <RoutersConnectionBlock
        routers={[
          {
            id: "cliproxy:default",
            provider: "cliproxy",
            name: "CLIProxyAPI",
            baseUrl: "https://router.example.test/v1",
            syncedCount: 0,
            unpinnedPoolOn: false,
            stepOffered: true,
            chatOn: false,
          },
        ]}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
        onFinishSetup={onFinishSetup}
      />,
    );

    expect(document.querySelector('[data-router-status="finish-setup"]')).toHaveTextContent("Finish setup");
    const wait = document.querySelector('[data-router-allow-wait="cliproxy:default"]') as HTMLElement;
    expect(wait).toBeTruthy();
    expect(wait).toHaveTextContent("Chat won't use this connection until you click Allow.");
    const allowBtn = within(wait).getByRole("button", { name: "Allow" });
    fireEvent.click(allowBtn);
    expect(onFinishSetup).toHaveBeenCalledWith("cliproxy:default");
  });

  it("draws a router as a card, and as a row between lines on a surface of a card's colour (`flat`)", () => {
    state.request.mockResolvedValue({ ok: false });
    const routers = [{ id: "cliproxy:default", provider: "cliproxy", name: "CLIProxyAPI", syncedCount: 0 }];
    const card = () => document.querySelector('[data-router-connection-card="cliproxy:default"]');

    const { rerender } = render(<RoutersConnectionBlock routers={routers} onSync={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(card()).toHaveClass("bg-card", "shadow-surface");
    rerender(<RoutersConnectionBlock routers={routers} onSync={vi.fn()} onOpenSettings={vi.fn()} flat />);
    expect(card()).not.toHaveClass("shadow-surface");
    expect(card()?.parentElement).toHaveClass("border-y");
  });

  it("clears the Allow wait and shows Chat on once allowed", () => {
    state.request.mockResolvedValue({ ok: false });

    render(
      <RoutersConnectionBlock
        routers={[
          {
            id: "cliproxy:default",
            provider: "cliproxy",
            name: "CLIProxyAPI",
            baseUrl: "https://router.example.test/v1",
            syncedCount: 0,
            unpinnedPoolOn: true,
            stepOffered: false,
            chatOn: true,
          },
        ]}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
        onFinishSetup={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-router-status="finish-setup"]')).toBeNull();
    expect(document.querySelector('[data-router-allow-wait="cliproxy:default"]')).toBeNull();
    expect(document.querySelector('[data-router-chat-on="cliproxy:default"]')).toHaveTextContent("Chat on");
  });

  it("hides Chat on whenever the router is off, unreachable, not used in Arc, missing address, or awaiting Allow (P3-1)", () => {
    state.request.mockResolvedValue({ ok: false });

    const cases = [
      { id: "cliproxy:chat-off", chatOn: false },
      { id: "cliproxy:off", operatorDisabled: true },
      { id: "cliproxy:switched-off", providerSwitchedOff: true },
      { id: "cliproxy:down", unreachable: true },
      { id: "cliproxy:not-arc", notUsedInArc: true },
      { id: "cliproxy:no-addr", needsAddress: true },
      { id: "cliproxy:held", stepOffered: true },
    ];

    render(
      <RoutersConnectionBlock
        routers={cases.map((overrides) => ({
          id: overrides.id,
          provider: "cliproxy",
          name: "CLIProxyAPI",
          baseUrl: "https://router.example.test/v1",
          syncedCount: 0,
          unpinnedPoolOn: true,
          chatOn: true,
          ...overrides,
        }))}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
        onFinishSetup={vi.fn()}
      />,
    );

    for (const c of cases) {
      expect(document.querySelector(`[data-router-chat-on="${c.id}"]`)).toBeNull();
    }
  });
});

describe("ProvidersSection: client-key-only CLIProxyAPI card Allow flow", () => {
  it("surfaces the Allow banner directly on the router card, confirms places through the step dialog, and shows Chat on after", async () => {
    let allowed = false;

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            configured: true,
            providers: [
              {
                id: "cliproxy:default",
                provider: "cliproxy",
                source: "profile",
                type: "api_key",
                baseUrl: "https://router.example.test/v1",
                isRouterConnection: true,
                routable: allowed,
                place: allowed ? "routable" : "not_routable",
                ...(allowed ? {} : { placeStepOpen: true }),
              },
            ],
            providerDefs: [{ id: "cliproxy", name: "CLIProxyAPI", router: true }],
          },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            profileId: "cliproxy:default",
            stepOpen: !allowed,
            rows: [
              wire("chat", allowed, "pay_per_use", allowed ? {} : { proposed: "routable", held: true, why: "held" }),
            ],
          },
        };
      }
      if (method === "providers.confirmPlaces") {
        const places = Array.isArray(params?.places)
          ? (params.places as Array<{ kind?: string; place?: string }>)
          : [];
        allowed = places.some((entry) => entry.kind === "chat" && entry.place === "routable");
        return {
          ok: true,
          payload: {
            profileId: "cliproxy:default",
            stepOpen: false,
            rows: [wire("chat", allowed, "pay_per_use")],
          },
        };
      }
      if (method === "routing.pools.list") {
        return {
          ok: true,
          payload: {
            pools: [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [] }],
          },
        };
      }
      if (method === "routing.profiles.list") {
        return { ok: true, payload: { profiles: [] } };
      }
      if (method === "routing.purposes.get") {
        return { ok: true, payload: { purposes: {} } };
      }
      if (method === "providers.list") {
        return { ok: true, payload: { providers: [] } };
      }
      return { ok: false };
    });

    render(<ProvidersSection />);

    // Before Allow: the Routers card shows Finish setup + plain chat notice + Allow button.
    const waitBanner = await waitFor(() => {
      const el = document.querySelector('[data-router-allow-wait="cliproxy:default"]');
      if (!el) throw new Error("router Allow wait banner not rendered");
      return el as HTMLElement;
    });
    expect(document.querySelector('[data-router-status="finish-setup"]')).toHaveTextContent("Finish setup");
    expect(waitBanner).toHaveTextContent("Chat won't use this connection until you click Allow.");

    // Clicking Allow on the router card opens the Used-for confirmation step directly (no hunt under Settings).
    fireEvent.click(within(waitBanner).getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("CLIProxyAPI (router.example.test) is connected")).toBeInTheDocument();
    expect(within(dialog).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "true");

    // Confirming "Use automatically" writes providers.confirmPlaces and updates the card to Chat on.
    fireEvent.click(within(dialog).getByRole("button", { name: "Use automatically" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await waitFor(() => {
      expect(document.querySelector('[data-router-allow-wait="cliproxy:default"]')).toBeNull();
      expect(document.querySelector('[data-router-chat-on="cliproxy:default"]')).toHaveTextContent("Chat on");
    });

    const confirmCalls = state.request.mock.calls.filter(([m]) => m === "providers.confirmPlaces");
    expect(confirmCalls).toEqual([
      ["providers.confirmPlaces", { profileId: "cliproxy:default", places: [{ kind: "chat", place: "routable" }] }],
    ]);
  });
});
