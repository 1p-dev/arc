/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import type { GatewaySnapshot } from "@/gateway/types";

const state = vi.hoisted(() => ({
  routing: {
    getTable: vi.fn(async () => ({ providerOrder: [] as string[], rules: [], lists: [] })),
    setTable: vi.fn(async () => undefined),
  },
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: state.toast }));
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
vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: ({
    open,
    onClose,
    onAdded,
  }: {
    open: boolean;
    onClose: () => void;
    onAdded?: () => void;
  }) =>
    open ? (
      <div data-testid="add-account-dialog">
        <button
          type="button"
          onClick={() => {
            onClose();
            onAdded?.();
          }}
        >
          finish-last-step
        </button>
        <button type="button" onClick={onClose}>
          close-dialog
        </button>
      </div>
    ) : null,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { OnboardingGate, ReadinessProvider } from "@/components/setup/OnboardingGate";
import { READINESS_CACHE_KEY } from "@/gateway/useGatewayReadiness";
import RouterPanelOpen from "@/pages/admin/RouterPanelOpen";

const ROUTER_SIGNIN_CODE = "C".repeat(43); // secret-scan-ok -- synthetic test code
const ROUTER_SIGNIN_URL = `https://router.example/__router__/cliproxy/signin?code=${ROUTER_SIGNIN_CODE}`;

const EMPTY_LINKED_ROUTER = {
  id: "cliproxy:default",
  provider: "cliproxy",
  source: "profile",
  type: "api_key",
  preview: "Vault key",
  baseUrl: "http://127.0.0.1:8317/v1",
  routerType: "cliproxy",
  routerKeyLinked: true,
  providerSwitchedOff: false,
  routable: true,
};

const SYNCED_ROUTER_ACCOUNT = {
  id: "anthropic:via:cliproxy:a1",
  provider: "anthropic",
  source: "profile",
  type: "api_key",
  accountKind: "subscription",
  customName: "Claude via Router",
  providerSwitchedOff: false,
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "ref-1",
    label: "CLIProxyAPI",
  },
};

function makeEventedGateway(opts: {
  onboarding?: GatewaySnapshot["onboarding"];
  getOnboardPayload: () => { hasCredentials: boolean; providers: Record<string, unknown>[] };
}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const request = vi.fn(async (method: string) => {
    if (method === "onboard.status") {
      return { ok: true, payload: opts.getOnboardPayload() };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.available") return { ok: true, payload: { providers: [] } };
    if (method === "providers.usedFor") return { ok: false, error: { message: "unknown" } };
    if (method === "routers.panel.status") {
      return {
        ok: true,
        payload: {
          instanceId: "cliproxy",
          supported: true,
          enabled: true,
          hasBaseUrl: true,
          routerOriginConfigured: true,
          managementKeyLinked: true,
          defaultPinnedSha256: [],
          ready: true,
        },
      };
    }
    if (method === "routers.panel.signin") {
      return {
        ok: true,
        payload: {
          url: ROUTER_SIGNIN_URL,
          expiresAt: Date.now() + 120_000,
          routerOrigin: "https://router.example",
        },
      };
    }
    return { ok: true, payload: {} };
  });

  return {
    status: "connected" as const,
    error: null as string | null,
    serverInfo: { version: "0.0.0-test", host: "gw.example.test", connId: "conn-1" },
    features: { methods: ["job.list"], events: [] },
    snapshot: {
      presence: [],
      health: { ok: true, agents: [] },
      ...(opts.onboarding ? { onboarding: opts.onboarding } : {}),
    } as GatewaySnapshot,
    request,
    on: (event: string, fn: (payload: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => {
        set.delete(fn);
      };
    },
    emit: (event: string, payload: unknown) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload);
      }
    },
    onStatus: () => () => {},
  };
}

beforeEach(() => {
  localStorage.clear();
  state.routing.getTable.mockClear();
  state.routing.setTable.mockClear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("First-run screen with an empty linked router", () => {
  it("shows Connect your first provider below the Routers block on the first-run screen, and not on other embedded pages", async () => {
    const gw = makeEventedGateway({
      getOnboardPayload: () => ({ hasCredentials: false, providers: [EMPTY_LINKED_ROUTER] }),
    });

    // First-run screen (OnboardingGate's embedded firstRun mode): card appears below the Routers block.
    const firstRunView = render(
      <GatewayContext.Provider value={gw as never}>
        <ProvidersSection embedded firstRun />
      </GatewayContext.Provider>,
    );
    const heading = await screen.findByText("Connect your first provider");
    const routersSection = document.querySelector("[data-routers-section]");
    expect(routersSection).not.toBeNull();
    expect(routersSection!.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector("[data-bill-line]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
    firstRunView.unmount();

    // Twin 1: welcome's embedded page (`embedded` without `firstRun`) does not show the card.
    const welcomeView = render(
      <GatewayContext.Provider value={gw as never}>
        <ProvidersSection embedded />
      </GatewayContext.Provider>,
    );
    await screen.findByRole("button", { name: "Add account" });
    expect(document.querySelector("[data-routers-section]")).not.toBeNull();
    expect(screen.queryByText("Connect your first provider")).toBeNull();
    welcomeView.unmount();

    // Twin 2: update screen's embedded page (`embedded flat` without `firstRun`) does not show the card.
    render(
      <GatewayContext.Provider value={gw as never}>
        <ProvidersSection embedded flat />
      </GatewayContext.Provider>,
    );
    await screen.findByRole("button", { name: "Add account" });
    expect(document.querySelector("[data-routers-section]")).not.toBeNull();
    expect(screen.queryByText("Connect your first provider")).toBeNull();
  });

  it("hides Connect your first provider on firstRun when a synced router account is listed", async () => {
    const gw = makeEventedGateway({
      getOnboardPayload: () => ({
        hasCredentials: true,
        providers: [EMPTY_LINKED_ROUTER, SYNCED_ROUTER_ACCOUNT],
      }),
    });

    render(
      <GatewayContext.Provider value={gw as never}>
        <ProvidersSection embedded firstRun />
      </GatewayContext.Provider>,
    );

    await screen.findByRole("button", { name: "Add account" });
    expect(screen.queryByText("Connect your first provider")).toBeNull();
  });

  it("rechecks and leaves OnboardingGate with no reload when a router model list or synced account arrives", async () => {
    let hasCredentials = false;
    let providers: Record<string, unknown>[] = [EMPTY_LINKED_ROUTER];
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: false, onboarded: false },
      getOnboardPayload: () => ({ hasCredentials, providers }),
    });

    render(
      <GatewayContext.Provider value={gw as never}>
        <MemoryRouter>
          <ReadinessProvider>
            <OnboardingGate>
              <div data-testid="app-content">app</div>
            </OnboardingGate>
          </ReadinessProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const heading = await screen.findByText("Connect your first provider");
    const routersSection = document.querySelector("[data-routers-section]");
    expect(routersSection).not.toBeNull();
    expect(routersSection!.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId("app-content")).toBeNull();

    // First model list or synced router account arrives -> catalog:discovery triggers a live recheck.
    hasCredentials = true;
    providers = [EMPTY_LINKED_ROUTER, SYNCED_ROUTER_ACCOUNT];
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:discovery"] });
    });

    await waitFor(() => expect(screen.getByTestId("app-content")).toBeInTheDocument());
  });

  it("rechecks and leaves OnboardingGate when router accounts are named (catalog:router.accounts.named)", async () => {
    let hasCredentials = false;
    let providers: Record<string, unknown>[] = [EMPTY_LINKED_ROUTER];
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: false, onboarded: false },
      getOnboardPayload: () => ({ hasCredentials, providers }),
    });

    render(
      <GatewayContext.Provider value={gw as never}>
        <MemoryRouter>
          <ReadinessProvider>
            <OnboardingGate>
              <div data-testid="app-content">app</div>
            </OnboardingGate>
          </ReadinessProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await screen.findByText("Connect your first provider");
    expect(screen.queryByTestId("app-content")).toBeNull();

    hasCredentials = true;
    providers = [EMPTY_LINKED_ROUTER, SYNCED_ROUTER_ACCOUNT];
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:router.accounts.named"] });
    });

    await waitFor(() => expect(screen.getByTestId("app-content")).toBeInTheDocument());
  });

  it("keeps an open add-account dialog mounted until its last step finishes even if discovery lands mid-flow", async () => {
    let hasCredentials = false;
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: false, onboarded: false },
      getOnboardPayload: () => ({ hasCredentials, providers: [EMPTY_LINKED_ROUTER] }),
    });

    render(
      <GatewayContext.Provider value={gw as never}>
        <MemoryRouter>
          <ReadinessProvider>
            <OnboardingGate>
              <div data-testid="app-content">app</div>
            </OnboardingGate>
          </ReadinessProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await screen.findByText("Connect your first provider");
    fireEvent.click(screen.getByRole("button", { name: /Browse installed providers/i }));
    expect(await screen.findByTestId("add-account-dialog")).toBeInTheDocument();

    // A regular providers.connect broadcast does not flip readiness or close the dialog.
    hasCredentials = true;
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:providers.connect"] });
    });
    expect(JSON.parse(localStorage.getItem(READINESS_CACHE_KEY) ?? "{}").hasModels).toBe(false);
    expect(screen.getByTestId("add-account-dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("app-content")).toBeNull();

    // Even when discovery rechecks and flips readiness to true, the open dialog stays mounted until its last step finishes.
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:discovery"] });
    });
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(READINESS_CACHE_KEY) ?? "{}").hasModels).toBe(true),
    );
    expect(screen.getByTestId("add-account-dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("app-content")).toBeNull();

    // Finishing the last step closes the dialog and immediately lets the user into the app.
    fireEvent.click(screen.getByRole("button", { name: "finish-last-step" }));
    await waitFor(() => expect(screen.getByTestId("app-content")).toBeInTheDocument());
  });

  it("lets /admin/routers/<id> through OnboardingGate and renders RouterPanelOpen with no model; twin on /admin/accounts stays gated", async () => {
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: false, onboarded: false },
      getOnboardPayload: () => ({ hasCredentials: false, providers: [EMPTY_LINKED_ROUTER] }),
    });
    const realLocation = window.location;
    const replace = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: { ...realLocation, replace },
    });
    try {
      render(
        <GatewayContext.Provider value={gw as never}>
          <MemoryRouter initialEntries={["/admin/routers/cliproxy"]}>
            <ReadinessProvider>
              <OnboardingGate>
                <Routes>
                  <Route path="/admin/routers/:instanceId" element={<RouterPanelOpen />} />
                  <Route path="*" element={<div data-testid="other-route">other</div>} />
                </Routes>
              </OnboardingGate>
            </ReadinessProvider>
          </MemoryRouter>
        </GatewayContext.Provider>,
      );

      await waitFor(() => expect(replace).toHaveBeenCalledWith(ROUTER_SIGNIN_URL));
      expect(gw.request).toHaveBeenCalledWith("routers.panel.signin", { instanceId: "cliproxy" });
      expect(document.querySelector("[data-router-panel-open]")).not.toBeNull();
      expect(screen.queryByText("Connect your first provider")).toBeNull();

      cleanup();
      render(
        <GatewayContext.Provider value={gw as never}>
          <MemoryRouter initialEntries={["/admin/accounts"]}>
            <ReadinessProvider>
              <OnboardingGate>
                <div data-testid="other-route">other</div>
              </OnboardingGate>
            </ReadinessProvider>
          </MemoryRouter>
        </GatewayContext.Provider>,
      );

      expect(await screen.findByText("Connect your first provider")).toBeInTheDocument();
      expect(screen.queryByTestId("other-route")).toBeNull();
    } finally {
      Object.defineProperty(window, "location", { configurable: true, writable: true, value: realLocation });
    }
  });
});
