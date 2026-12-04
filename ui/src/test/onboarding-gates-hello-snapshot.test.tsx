/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BootstrapGate } from "@/components/setup/BootstrapGate";
import { OnboardingGate, ReadinessProvider } from "@/components/setup/OnboardingGate";
import { GatewayContext } from "@/gateway/store";
import type { GatewaySnapshot } from "@/gateway/types";

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: ({ onProviderAdded }: { onProviderAdded?: () => void }) => (
    <div data-testid="providers-section">
      <button type="button" onClick={onProviderAdded}>
        provider-added
      </button>
    </div>
  ),
}));

vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: () => <div data-testid="bootstrap-chat">bootstrap</div>,
}));

function makeFakeGateway(opts: {
  onboarding?: GatewaySnapshot["onboarding"];
  request?: (method: string) => Promise<{ ok: boolean; payload?: unknown }>;
}) {
  const statusSubs = new Set<(status: string, error?: string) => void>();
  const request = vi.fn(
    opts.request ??
      (async (method: string) => {
        if (method === "onboard.status") return { ok: true, payload: { hasCredentials: true } };
        if (method === "onboarding.status") return { ok: true, payload: { onboarded: true } };
        if (method === "onboarding.kickoff") return { ok: true, payload: { ensured: true } };
        return { ok: true, payload: {} };
      }),
  );

  const gw = {
    status: "connected",
    error: null as string | null,
    serverInfo: { version: "0.0.0-test", host: "gw.example.test", connId: "conn-1" },
    features: { methods: ["job.list"], events: [] },
    snapshot: {
      presence: [],
      health: { ok: true, agents: [] },
      ...(opts.onboarding ? { onboarding: opts.onboarding } : {}),
    } as GatewaySnapshot,
    request,
    on: () => () => {},
    onStatus: (fn: (status: string, error?: string) => void) => {
      statusSubs.add(fn);
      return () => {
        statusSubs.delete(fn);
      };
    },
  };
  return gw;
}

function renderGates(gw: ReturnType<typeof makeFakeGateway>) {
  return render(
    <GatewayContext.Provider value={gw as never}>
      <MemoryRouter>
        <ReadinessProvider>
          <OnboardingGate>
            <BootstrapGate>
              <div data-testid="app-content">accounts-ready</div>
            </BootstrapGate>
          </OnboardingGate>
        </ReadinessProvider>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("OnboardingGate + BootstrapGate with hello-ok onboarding snapshot (T-1201)", () => {
  it("opens both gates immediately on cold localStorage with zero onboarding RPCs when hello-ok supplies readiness", () => {
    const gw = makeFakeGateway({ onboarding: { hasCredentials: true, onboarded: true } });

    renderGates(gw);

    expect(screen.getByTestId("app-content")).toBeInTheDocument();
    expect(gw.request).not.toHaveBeenCalled();
  });

  it("blocks on ProvidersSection when hello-ok reports hasCredentials=false and still runs live recheck on provider add", async () => {
    const gw = makeFakeGateway({
      onboarding: { hasCredentials: false, onboarded: true },
      request: async (method) => {
        if (method === "onboard.status") return { ok: true, payload: { hasCredentials: true } };
        return { ok: true, payload: {} };
      },
    });

    const view = renderGates(gw);

    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.queryByTestId("app-content")).not.toBeInTheDocument();
    expect(gw.request).not.toHaveBeenCalled();

    screen.getByRole("button", { name: "provider-added" }).click();

    expect(await screen.findByTestId("app-content")).toBeInTheDocument();
    expect(gw.request).toHaveBeenCalledWith("onboard.status", {});

    // A later health broadcast shallow-copies gw.snapshot while preserving the
    // original connect-time onboarding block; re-rendering must not revert recheck().
    gw.snapshot = { ...gw.snapshot, health: { ok: true, ts: 2, agents: [] } };
    view.rerender(
      <GatewayContext.Provider value={gw as never}>
        <MemoryRouter>
          <ReadinessProvider>
            <OnboardingGate>
              <BootstrapGate>
                <div data-testid="app-content">accounts-ready</div>
              </BootstrapGate>
            </OnboardingGate>
          </ReadinessProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );
    expect(screen.getByTestId("app-content")).toBeInTheDocument();
  });

  it("overrides a stale localStorage oc:onboarded hint when hello-ok reports onboarded=false", async () => {
    localStorage.setItem("oc:onboarded", "true");
    const gw = makeFakeGateway({ onboarding: { hasCredentials: true, onboarded: false } });

    renderGates(gw);

    expect(await screen.findByTestId("bootstrap-chat")).toBeInTheDocument();
    expect(screen.queryByTestId("app-content")).not.toBeInTheDocument();
    expect(localStorage.getItem("oc:onboarded")).toBeNull();
    // Only onboarding.kickoff from BootstrapChat should have run -- never onboarding.status.
    expect(gw.request.mock.calls.map(([method]) => method)).not.toContain("onboarding.status");
    expect(gw.request.mock.calls.map(([method]) => method)).not.toContain("onboard.status");
  });

  it("dispatches onboard.status and onboarding.status in parallel when hello-ok omits snapshot.onboarding", async () => {
    let resolveOnboard!: (res: { ok: boolean; payload: unknown }) => void;
    let resolveOnboarding!: (res: { ok: boolean; payload: unknown }) => void;

    const gw = makeFakeGateway({
      request: (method) => {
        if (method === "onboard.status") {
          return new Promise((resolve) => {
            resolveOnboard = resolve;
          });
        }
        if (method === "onboarding.status") {
          return new Promise((resolve) => {
            resolveOnboarding = resolve;
          });
        }
        return Promise.resolve({ ok: true, payload: {} });
      },
    });

    renderGates(gw);

    // Both RPCs must be in flight BEFORE either has resolved (no serial waterfall).
    await waitFor(() => {
      const methods = gw.request.mock.calls.map(([method]) => method);
      expect(methods).toContain("onboard.status");
      expect(methods).toContain("onboarding.status");
    });

    resolveOnboard({ ok: true, payload: { hasCredentials: true } });
    resolveOnboarding({ ok: true, payload: { onboarded: true } });

    expect(await screen.findByTestId("app-content")).toBeInTheDocument();
    // BootstrapGate must reuse ReadinessProvider's parallel probe rather than firing a second RPC.
    expect(gw.request.mock.calls.filter(([m]) => m === "onboarding.status")).toHaveLength(1);
    expect(gw.request.mock.calls.filter(([m]) => m === "onboard.status")).toHaveLength(1);
  });
});
