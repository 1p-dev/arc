/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";

const APPEAL = "https://antigravity.google.com/appeal";
const SUSPENDED_ID = "google-antigravity:via:cliproxy:a8";
const NOW = Date.now();

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["google-antigravity"], rules: [], lists: [] })),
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
  useProviderCooldowns: () => ({
    [SUSPENDED_ID]: {
      profileId: SUSPENDED_ID,
      provider: "google-antigravity",
      label: "D2",
      until: NOW + 5 * 3_600_000,
      reason: "suspended",
      scope: "account",
    },
  }),
  useProviderHealth: () => ({
    data: {
      updatedAt: NOW,
      issues: [
        {
          profileId: SUSPENDED_ID,
          provider: "google-antigravity",
          label: "D2",
          reason: "auth_permanent",
          severity: "error",
          title: "Signed out",
          message: "This account's sign-in expired.",
          action: "reconnect",
          actionLabel: "Sign in again",
          attention: true,
          credentialType: "oauth",
          source: "oauth_refresh",
        },
      ],
    },
    loading: false,
  }),
  useProviderUsage: () => ({ data: { updatedAt: NOW, providers: [] }, loading: false }),
}));
vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => vi.fn() }));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  state.request.mockReset();
  state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "onboard.status") {
      return {
        ok: true,
        payload: {
          providers: [
            {
              id: SUSPENDED_ID,
              provider: "google-antigravity",
              source: "profile",
              type: "api_key",
              customName: "D2",
              providerSwitchedOff: false,
              routable: true,
              accountKind: "subscription",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a8",
                ref: "ref-ag-d2",
                label: "CLIProxyAPI",
              },
              disabledInRouter: true,
              suspendedByProvider: { appealUrl: APPEAL },
              account: {
                provider: "google-antigravity",
                profileSource: "oauth",
                email: "d2@example.com",
                fetchedAt: NOW - 60_000,
              },
            },
          ],
          accountOrder: {},
        },
      };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.available") return { ok: true, payload: { providers: [] } };
    if (method === "providers.usedFor") {
      return {
        ok: true,
        payload: {
          profileId: params.profileId,
          stepOpen: false,
          rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
        },
      };
    }
    if (method === "models.purposes") return { ok: true, payload: {} };
    if (method === "pools.list") return { ok: false, error: { message: "not supported" } };
    return { ok: true, payload: {} };
  });
});

describe("ProvidersSection: suspension masks signed-out in the account window action bar", () => {
  it("shows Suspended by provider and appeal link without Sign in again or Clear cooldown when both suspended and signed out", async () => {
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={["/admin/accounts"]}>
          <ProvidersSection />
        </MemoryRouter>
      </TooltipProvider>,
    );

    const row = await waitFor(() => {
      const el = document.querySelector(`[data-routing-row="${SUSPENDED_ID}"]`);
      if (!el) throw new Error("missing suspended row");
      return el as HTMLElement;
    });
    expect(row.querySelector("[data-suspended-by-provider]")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: /: details$/ }));

    const dialog = await waitFor(() => {
      const el = document.querySelector("[data-provider-detail]");
      if (!el) throw new Error("missing detail modal");
      return el as HTMLElement;
    });

    expect(dialog.querySelector("[data-suspended-by-provider]")).toBeTruthy();
    expect(dialog.querySelector("[data-suspended-notice]")).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: /Appeal with Google Antigravity/ }).getAttribute("href")).toBe(
      APPEAL,
    );
    expect(within(dialog).queryByRole("button", { name: /Sign in again/ })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Clear cooldown/ })).toBeNull();
  });
});
