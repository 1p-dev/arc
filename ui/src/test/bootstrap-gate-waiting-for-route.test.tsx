/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BootstrapGate } from "@/components/setup/BootstrapGate";
import { OnboardingGate, ReadinessProvider } from "@/components/setup/OnboardingGate";
import { GatewayContext } from "@/gateway/store";
import type { GatewaySnapshot } from "@/gateway/types";
import {
  KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS,
  KICKOFF_ROUTE_WAIT_POLL_MS,
  KICKOFF_WAITING_MESSAGE,
} from "@/lib/onboardingSession";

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
  default: ({ welcomeMessage }: { welcomeMessage?: React.ReactNode }) => (
    <div data-testid="bootstrap-chat">{welcomeMessage}</div>
  ),
}));

function makeEventedGateway(opts: {
  onboarding?: GatewaySnapshot["onboarding"];
  request: (method: string, params?: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown }>;
}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const request = vi.fn(opts.request);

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
  return gw;
}

function renderGates(gw: ReturnType<typeof makeEventedGateway>) {
  return render(
    <GatewayContext.Provider value={gw as never}>
      <MemoryRouter>
        <ReadinessProvider>
          <OnboardingGate>
            <BootstrapGate>
              <div data-testid="app-content">app</div>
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
  vi.useRealTimers();
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("First-run onboarding wait for route and late Player One plan arrival (T-1212)", () => {
  it("shows a calm waiting status on waiting_for_route (never an error) and fires immediately on config.changed", async () => {
    let routeReady = false;
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: true, onboarded: false },
      request: async (method) => {
        if (method === "onboarding.kickoff") {
          return routeReady
            ? { ok: true, payload: { ensured: true, status: "queued" } }
            : { ok: true, payload: { ensured: false, reason: "waiting_for_route" } };
        }
        return { ok: true, payload: {} };
      },
    });

    renderGates(gw);

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(KICKOFF_WAITING_MESSAGE));
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
    expect(gw.request.mock.calls.filter(([m]) => m === "onboarding.kickoff")).toHaveLength(1);

    // Discovery lands and broadcasts config.changed -> kickoff re-checks and succeeds immediately.
    routeReady = true;
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:discovery"] });
    });

    await waitFor(() => expect(screen.queryByText(KICKOFF_WAITING_MESSAGE)).not.toBeInTheDocument());
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
    expect(gw.request.mock.calls.filter(([m]) => m === "onboarding.kickoff")).toHaveLength(2);
  });

  it("caps automatic waiting_for_route polls at KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS and keeps a plain waiting line (never an error)", async () => {
    vi.useFakeTimers();
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: true, onboarded: false },
      request: async (method) => {
        if (method === "onboarding.kickoff") {
          return { ok: true, payload: { ensured: false, reason: "waiting_for_route" } };
        }
        return { ok: true, payload: {} };
      },
    });

    renderGates(gw);

    // Advance well past the 30s ceiling (15 * 2s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KICKOFF_ROUTE_WAIT_POLL_MS * (KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS + 5));
    });

    const kickoffCalls = gw.request.mock.calls.filter(([m]) => m === "onboarding.kickoff");
    expect(kickoffCalls).toHaveLength(KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS);
    expect(screen.getByRole("status")).toHaveTextContent(KICKOFF_WAITING_MESSAGE);
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
    // Once the polling ceiling is reached, offer calm recovery actions instead of an endless spinner.
    expect(screen.getByRole("button", { name: /Try again/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Manage providers/i })).toBeInTheDocument();
  });

  it("manual Try again re-enters the waiting_for_route loop and fires when config.changed lands", async () => {
    let phase: "failed" | "waiting" | "ready" = "failed";
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: true, onboarded: false },
      request: async (method) => {
        if (method === "onboarding.kickoff") {
          if (phase === "failed") return { ok: true, payload: { ensured: false, reason: "failed" } };
          if (phase === "waiting") return { ok: true, payload: { ensured: false, reason: "waiting_for_route" } };
          return { ok: true, payload: { ensured: true, status: "queued" } };
        }
        return { ok: true, payload: {} };
      },
    });

    renderGates(gw);

    // Initial kickoff failed -> error banner with Try again button appears.
    await waitFor(() => expect(screen.getByText("Your AI provider returned an error")).toBeInTheDocument());

    // Operator swaps accounts and clicks Try again while the new route is still priming.
    phase = "waiting";
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(KICKOFF_WAITING_MESSAGE));
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();

    // New route lands and emits config.changed -> kickoff must fire again and settle without reload.
    phase = "ready";
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:discovery"] });
    });

    await waitFor(() => expect(screen.queryByText(KICKOFF_WAITING_MESSAGE)).not.toBeInTheDocument());
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
    const kickoffCalls = gw.request.mock.calls.filter(([m]) => m === "onboarding.kickoff");
    expect(kickoffCalls).toHaveLength(3);
    expect(kickoffCalls[1]?.[1]).toMatchObject({ retry: true });
    expect(kickoffCalls[2]?.[1]).toMatchObject({ retry: true });
  });

  it("unblocks OnboardingGate automatically on catalog:player-one-plans without unmounting mid-step on providers.connect", async () => {
    let hasCredentials = false;
    const gw = makeEventedGateway({
      onboarding: { hasCredentials: false, onboarded: false },
      request: async (method) => {
        if (method === "onboard.status") return { ok: true, payload: { hasCredentials } };
        if (method === "onboarding.kickoff") return { ok: true, payload: { ensured: true, status: "queued" } };
        return { ok: true, payload: {} };
      },
    });

    renderGates(gw);
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();

    // A regular providers.connect broadcast must NOT tear down OnboardingGate / AddAccountDialog before its last step.
    hasCredentials = true;
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:providers.connect"] });
    });
    expect(gw.request.mock.calls.filter(([m]) => m === "onboard.status")).toHaveLength(0);
    expect(screen.getByTestId("providers-section")).toBeInTheDocument();

    // When the background Player One claim plan check lands, OnboardingGate rechecks and opens BootstrapChat with no reload.
    await act(async () => {
      gw.emit("config.changed", { reasons: ["catalog:player-one-plans"] });
    });

    await waitFor(() => expect(screen.getByTestId("bootstrap-chat")).toBeInTheDocument());
    await waitFor(() => expect(gw.request).toHaveBeenCalledWith("onboarding.kickoff", expect.any(Object)));
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
  });
});
