/** @vitest-environment jsdom */

/**
 * Test on an account runs the test its provider defines (providers.testAccount)
 * and says which test ran. Brave Search was the case that started it: it has no
 * chat model, so the old Test, which looked for one, answered "No models found
 * for Brave Search" and never reached Brave at all.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROFILE_ID = "brave:default";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    testAnswer: undefined as Record<string, unknown> | undefined,
    gateway: { status: "connected", request, on: vi.fn(() => () => undefined) },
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
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: ({ actions }: { actions?: Parameters<typeof AccountActionBar>[0]["actions"] }) =>
      actions ? <div data-test-modal><AccountActionBar actions={actions} /></div> : null,
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

async function pressTest(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Test" }));
}

describe("Test on a Brave Search account runs Brave's own test", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.testAnswer = {
      ok: true,
      provider: "brave",
      account: PROFILE_ID,
      via: "own",
      method: "Ran a 1-result Brave search",
      detail: "1 result",
      latencyMs: 412,
    };
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: { providers: [{ id: PROFILE_ID, provider: "brave", source: "profile", type: "api_key" }] },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      if (method === "providers.testAccount") return { ok: true, payload: { result: state.testAnswer } };
      return { ok: true, payload: {} };
    });
  });

  it("asks the runtime to test this account, and never looks for a chat model", async () => {
    render(<ProvidersSection />);
    await pressTest();
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.testAccount", { provider: "brave", account: PROFILE_ID }),
    );
    expect(state.request).not.toHaveBeenCalledWith("models.list", expect.anything());
    expect(state.request).not.toHaveBeenCalledWith("providers.probe", expect.anything());
  });

  it("says which test ran, what it found and how long it took", async () => {
    render(<ProvidersSection />);
    await pressTest();
    expect(await screen.findByText("Ran a 1-result Brave search · 1 result · 412 ms")).toBeInTheDocument();
    expect(screen.queryByText(/No models found/)).not.toBeInTheDocument();
  });

  it("says a refused key in Brave's own words, and which test it was", async () => {
    state.testAnswer = {
      ok: false,
      provider: "brave",
      account: PROFILE_ID,
      via: "own",
      method: "Ran a 1-result Brave search",
      latencyMs: 230,
      reason: "auth",
      message: "HTTP 422: The provided subscription token is invalid.",
    };
    render(<ProvidersSection />);
    await pressTest();
    expect(await screen.findByText("HTTP 422: The provided subscription token is invalid.")).toBeInTheDocument();
    expect(screen.getByText("The key was refused")).toBeInTheDocument();
    expect(screen.getByText("Ran a 1-result Brave search")).toBeInTheDocument();
  });

  it("says when the test itself could not run", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: { providers: [{ id: PROFILE_ID, provider: "brave", source: "profile", type: "api_key" }] },
        };
      }
      if (method === "providers.testAccount") return { ok: false, error: { message: "missing scope: operator.write" } };
      return { ok: true, payload: {} };
    });
    render(<ProvidersSection />);
    await pressTest();
    expect(await screen.findByText("missing scope: operator.write")).toBeInTheDocument();
    expect(screen.getByText("The test could not run")).toBeInTheDocument();
  });
});
