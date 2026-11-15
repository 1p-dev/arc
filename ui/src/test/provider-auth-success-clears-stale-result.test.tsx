/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    request,
    listeners,
    emit(event: string, payload: unknown = {}) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    invalidateUsage: vi.fn(),
    providerUsage: { updatedAt: Date.now(), providers: [] } as {
      updatedAt: number;
      providers: Array<{
        profileId?: string;
        error?: string;
        issue?: { reason?: string };
        stale?: boolean;
        refreshIssue?: {
          message: string;
          observedAt: number;
          retryAt?: number;
          issue?: { reason?: string };
        };
      }>;
    },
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
  invalidateProviderUsage: state.invalidateUsage,
  clearAccountCooldown: vi.fn(async () => undefined),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: state.providerUsage, loading: false }),
}));

vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));

vi.mock("@/components/setup/ProviderSetupScreen", () => ({
  ProviderSetupScreen: ({
    onSuccess,
    initialProviderId,
    initialProfileId,
  }: {
    onSuccess?: () => void;
    initialProviderId?: string;
    initialProfileId?: string;
  }) => (
    <button type="button" onClick={onSuccess} data-setup={initialProviderId} data-profile={initialProfileId}>
      Complete provider sign-in
    </button>
  ),
}));

vi.mock("@/components/setup/ProviderHelpVideo", () => ({
  ProviderHelpVideo: () => null,
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));

vi.mock("@/components/ProviderDetailModal", () => ({
  ProviderDetailModal: () => null,
}));

vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ProviderAddButton, ProviderAddTriggerProvider } from "@/components/settings/provider-add-trigger";

describe("ProvidersSection credential changes", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.gateway.on.mockClear();
    state.invalidateUsage.mockReset();
    state.providerUsage = { updatedAt: Date.now(), providers: [] };
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "openai-codex:default",
                provider: "openai-codex",
                source: "profile",
                type: "oauth",
              },
            ],
          },
        };
      }
      if (method === "config.get") {
        return { ok: true, payload: { config: {} } };
      }
      if (method === "routing.flagships") {
        return { ok: true, payload: { flagships: {} } };
      }
      if (method === "models.list") {
        return {
          ok: true,
          payload: {
            // `testModel: true` is what models.list stamps on the ONE model per
            // provider the canon derivation nominates for connectivity tests
            // (#500, 95e738916). `pickTestModel` requires the stamp, so a
            // fixture without it makes the UI find no model, skip the probe
            // entirely, and fail these tests for a reason unrelated to what
            // they assert. The mock has to mirror the payload the contract
            // now produces.
            models: [
              { id: "gpt-test", provider: "openai-codex", testModel: true },
            ],
          },
        };
      }
      if (method === "providers.probe") {
        return {
          ok: true,
          payload: {
            result: {
              status: "error",
              error: "refresh failed",
              issue: {
                reason: "auth",
                severity: "error",
                title: "ChatGPT sign-in expired",
                message: "Reconnect this ChatGPT account under Settings → Accounts.",
                action: "reconnect",
                actionLabel: "Reconnect ChatGPT",
                attention: true,
              },
            },
          },
        };
      }
      return { ok: true, payload: {} };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("removes the old failed probe as soon as a provider sign-in succeeds", async () => {
    render(
      <ProviderAddTriggerProvider>
        <ProviderAddButton />
        <ProvidersSection />
      </ProviderAddTriggerProvider>,
    );

    await screen.findByText("ChatGPT");
    fireEvent.click(screen.getByRole("button", { name: /account actions$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("ChatGPT sign-in expired")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add an account" }));
    fireEvent.click(await screen.findByRole("button", { name: "ChatGPT Subscription" }));
    fireEvent.click(await screen.findByRole("button", { name: "Complete provider sign-in" }));

    await waitFor(() => {
      expect(screen.queryByText("ChatGPT sign-in expired")).not.toBeInTheDocument();
    });
  });

  it("still allows an exact-account test while an old usage snapshot says signed out", async () => {
    state.providerUsage = {
      updatedAt: Date.now(),
      providers: [{ profileId: "openai-codex:default", error: "Signed out" }],
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Signed out")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /account actions$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.probe", {
        provider: "openai-codex",
        model: "openai-codex/gpt-test",
        profileId: "openai-codex:default",
      });
    });
  });

  it("offers a one-click sign-in on a signed-out account, scoped to that account", async () => {
    // The dashboard's signed-out alert sends the operator here. The card must
    // offer the way back itself, open the sign-in for THIS account (so the
    // runtime knows which row the sign-in is meant to reconnect), and not
    // spend a refresh the provider has already refused on the way.
    state.providerUsage = {
      updatedAt: Date.now(),
      providers: [{ profileId: "openai-codex:default", error: "Signed out" }],
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Signed out")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /account actions$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));

    const signIn = await screen.findByRole("button", { name: "Complete provider sign-in" });
    expect(signIn).toHaveAttribute("data-setup", "codex");
    expect(signIn).toHaveAttribute("data-profile", "openai-codex:default");
    expect(state.request).not.toHaveBeenCalledWith("onboard.oauth.refresh", expect.anything());
  });

  it("offers no sign-in button on an account that is not signed out", async () => {
    render(<ProvidersSection />);

    await screen.findByText("ChatGPT");
    fireEvent.click(screen.getByRole("button", { name: /account actions$/ }));
    expect(screen.queryByRole("button", { name: "Sign in again" })).not.toBeInTheDocument();
  });

  it("returns focus to Add an account when the provider picker closes", async () => {
    render(<ProvidersSection embedded />);

    await screen.findByText("ChatGPT");
    const addProvider = screen.getByRole("button", { name: "Add an account" });
    addProvider.focus();
    fireEvent.click(addProvider);

    expect(await screen.findByRole("heading", { name: "Add an account" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(addProvider).toHaveFocus();
  });

  it("uses the structured auth reason when ChatGPT reports token expired", async () => {
    state.providerUsage = {
      updatedAt: Date.now(),
      providers: [
        {
          profileId: "openai-codex:default",
          error: "Token expired",
          issue: { reason: "auth" },
        },
      ],
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Signed out")).toBeInTheDocument();
  });

  it("does not turn a stale transient usage refresh into a signed-out account", async () => {
    state.providerUsage = {
      updatedAt: Date.now(),
      providers: [
        {
          profileId: "openai-codex:default",
          error: "Signed out",
          issue: { reason: "auth" },
          stale: true,
          refreshIssue: {
            message: "Usage update delayed",
            observedAt: Date.now(),
            retryAt: Date.now() + 60_000,
            issue: { reason: "timeout" },
          },
        },
      ],
    };

    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: /account actions$/ }));
    await screen.findByRole("button", { name: "Test" });
    expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
  });

  it("keeps a permanent refresh-time auth failure actionable", async () => {
    state.providerUsage = {
      updatedAt: Date.now(),
      providers: [
        {
          profileId: "openai-codex:default",
          stale: true,
          refreshIssue: {
            message: "Sign-in expired",
            observedAt: Date.now(),
            issue: { reason: "auth_permanent" },
          },
        },
      ],
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Signed out")).toBeInTheDocument();
  });

  it("keeps provider rows mounted while catalogue-change bursts refresh in the background", async () => {
    let statusCalls = 0;
    let resolveRefresh: ((value: {
      ok: false;
      error: { code: string; message: string };
    }) => void) | undefined;
    const defaultRequest = state.request.getMockImplementation();
    state.request.mockImplementation((method: string, ...args: unknown[]) => {
      if (method === "onboard.status") {
        statusCalls += 1;
        if (statusCalls > 1) {
          return new Promise((resolve) => {
            resolveRefresh = resolve;
          });
        }
      }
      return defaultRequest?.(method, ...args);
    });

    const { container } = render(<ProvidersSection />);
    await screen.findByText("ChatGPT");

    vi.useFakeTimers();
    act(() => {
      state.emit("config.changed", { reasons: ["catalog:providers.connect"] });
      state.emit("config.changed", { reasons: ["catalog:flush"] });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(statusCalls).toBe(2);
    expect(screen.getByText("ChatGPT")).toBeInTheDocument();
    expect(container.querySelector(".animate-pulse")).toBeNull();

    await act(async () => {
      resolveRefresh?.({
        ok: false,
        error: { code: "UNAVAILABLE", message: "Retry shortly" },
      });
      await Promise.resolve();
    });
    expect(screen.getByText("ChatGPT")).toBeInTheDocument();
  });
});
