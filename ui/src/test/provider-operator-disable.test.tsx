/** @vitest-environment jsdom */

/**
 * The per-account operator disable on the providers surface (canon
 * availability, rulings 19/21). The account row is where "I turned this off"
 * has to stay distinguishable from "this broke" -- so these cover the
 * derivation rule that keeps a lapsed disable from lying, the wire shape of
 * permanent-vs-timed, and the precedence that stops two states claiming the
 * same row.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const HOUR_MS = 60 * 60_000;

const state = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    request,
    listeners,
    cooldowns: {} as Record<string, { profileId: string; provider: string; label: string; reason: string; until: number }>,
    disabled: undefined as { until: number | null; setAt: number; note?: string } | undefined,
    gateway: {
      status: "connected",
      request,
      on: vi.fn((event: string, listener: (payload: unknown) => void) => {
        const eventListeners = listeners.get(event) ?? new Set();
        eventListeners.add(listener);
        listeners.set(event, eventListeners);
        return () => eventListeners.delete(listener);
      }),
    },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => state.routing,
}));

vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => state.cooldowns,
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));

vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({
  ASSIST_PILL_CLASS: "",
  AssistPromptButton: () => null,
}));

vi.mock("@/components/setup/ProviderSetupScreen", () => ({
  ProviderSetupScreen: () => null,
}));
vi.mock("@/components/setup/ProviderHelpVideo", () => ({ ProviderHelpVideo: () => null }));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
}));

// Flattened: the duration menu's items are in the document as soon as its
// trigger renders, so a click on one exercises the same handler the real
// popover would.
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const PROFILE_ID = "openai-codex:default";

describe("providers: the operator disable on an account row", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.cooldowns = {};
    state.disabled = undefined;
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: PROFILE_ID,
                provider: "openai-codex",
                source: "profile",
                type: "oauth",
                ...(state.disabled ? { disabled: state.disabled } : {}),
              },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      if (method === "providers.setAccountDisabled") {
        return { ok: true, payload: { ok: true, profileId: PROFILE_ID, until: null } };
      }
      if (method === "providers.clearAccountDisabled") {
        return { ok: true, payload: { ok: true, profileId: PROFILE_ID, cleared: true } };
      }
      return { ok: true, payload: {} };
    });
  });

  it("shows when a timed disable ends, and hides the turn-off control while it stands", async () => {
    state.disabled = { until: Date.now() + 2 * HOUR_MS, setAt: Date.now() };

    render(<ProvidersSection />);

    expect(await screen.findByText(/^Off until \d/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Turn ChatGPT Subscription back on" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Turn ChatGPT Subscription off" }),
    ).not.toBeInTheDocument();
  });

  it("says a permanent disable lasts until you turn it back on, never a date", async () => {
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.queryByText(/^Off until /)).not.toBeInTheDocument();
  });

  // The store is never swept, so onboard.status keeps serving a lapsed entry.
  // A row that trusted it would still read "Off until 14:00" at half past --
  // the precise surface lie this control exists to avoid.
  it("treats a disable whose time has passed as not disabled", async () => {
    state.disabled = { until: Date.now() - 60_000, setAt: Date.now() - HOUR_MS };

    render(<ProvidersSection />);

    expect(await screen.findByRole("button", { name: "Test" })).toBeInTheDocument();
    expect(screen.queryByText(/^Off/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Turn ChatGPT Subscription off" }),
    ).toBeInTheDocument();
  });

  it("sends the chosen duration in milliseconds", async () => {
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: "For 2 hours" }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setAccountDisabled", {
        profileId: PROFILE_ID,
        durationMs: 2 * HOUR_MS,
      });
    });
  });

  // "Permanent" is the ABSENT duration on the wire. The params schema forbids
  // unknown properties, so sending `durationMs: undefined` is not the same
  // thing as omitting it.
  it("omits the duration entirely for a permanent disable", async () => {
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Until I turn it back on" }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setAccountDisabled", {
        profileId: PROFILE_ID,
      });
    });
  });

  it("turns the account back on in one click", async () => {
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Turn ChatGPT Subscription back on" }),
    );

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.clearAccountDisabled", {
        profileId: PROFILE_ID,
      });
    });
    await waitFor(() => {
      expect(screen.queryByText("Off")).not.toBeInTheDocument();
    });
  });

  // Operator intent outranks the failure bookkeeping for what the row REPORTS.
  // Both tags at once would offer two answers to "why is nothing running here".
  it("reports your own reason, not a cooldown, when both apply", async () => {
    state.disabled = { until: null, setAt: Date.now() };
    state.cooldowns = {
      [PROFILE_ID]: {
        profileId: PROFILE_ID,
        provider: "openai-codex",
        label: "default",
        reason: "rate-limit",
        until: Date.now() + HOUR_MS,
      },
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.queryByText(/^Cooling/)).not.toBeInTheDocument();
  });
});
