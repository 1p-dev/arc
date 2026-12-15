/** @vitest-environment jsdom */

/**
 * Retired Gemini CLI OAuth accounts (D-1215 / T-1215): an existing install with a stored
 * `google-gemini-cli` profile renders "No longer supported", the one plain notice line,
 * and only a Remove action on both the Accounts row and the detail window — with plain
 * words and no raw provider id.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import type { GatewayClient } from "@/gateway/client";

const RETIRED_NOTICE =
  "Gemini CLI sign-in is no longer supported. Use Antigravity or a Google Gemini API key instead.";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: () => () => {}, onStatus: () => () => {} },
    cooldowns: {},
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
  useProviderCooldowns: () => state.cooldowns,
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

beforeEach(() => {
  state.request.mockReset();
  clearSessionIndexReadCache(state.gateway as unknown as GatewayClient);
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "onboard.status") {
      return {
        ok: true,
        payload: {
          providers: [
            {
              id: "google-gemini-cli:default",
              provider: "google-gemini-cli",
              source: "profile",
              type: "oauth",
              accountKind: "subscription",
              extensionStatus: "extension_not_installed",
              extensionRetired: true,
              missingExtensionHint: RETIRED_NOTICE,
              account: {
                provider: "google-gemini-cli",
                profileSource: "oauth",
                email: "person@example.com",
                fetchedAt: 0,
              },
            },
            {
              id: "google:default",
              provider: "google",
              source: "profile",
              type: "api_key",
              accountKind: "api",
              billingPhrase: "pay_per_use",
              extensionStatus: "installed",
            },
          ],
          accountOrder: {},
        },
      };
    }
    if (method === "providers.available") {
      return {
        ok: true,
        payload: {
          providers: [
            {
              id: "google",
              label: "Google",
              authKinds: ["api_key"],
              connectCards: [
                {
                  cardId: "google-api",
                  provider: "google",
                  title: "Google Gemini API key",
                  subtitle: "Google AI Studio / Gemini API key",
                  auth: "api_key",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "pools.list") {
      return {
        ok: true,
        payload: {
          pools: [
            {
              id: "default",
              name: "Default Pool",
              isDefault: true,
              accountOrder: ["google-gemini-cli:default", "google:default"],
            },
          ],
        },
      };
    }
    if (method === "providers.usedFor") {
      return {
        ok: true,
        payload: {
          profileId: params?.profileId,
          stepOpen: false,
          rows: [
            {
              kind: "chat",
              place: "routable",
              routable: true,
              phrase: "pay_per_use",
              canBill: true,
              decidedBy: "nothing",
            },
          ],
        },
      };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "models.purposes") return { ok: true, payload: { revision: 1, purposes: {} } };
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

describe("Retired Gemini CLI OAuth account row and modal (T-1215)", () => {
  it("shows No longer supported, the plain notice line, and Remove on the row without leaking provider ids", async () => {
    const { container } = render(
      <TooltipProvider>
        <ProvidersSection />
      </TooltipProvider>,
    );

    const retiredRow = (await screen.findByText("No longer supported")).closest("[data-routing-row]") as HTMLElement;
    expect(retiredRow).toBeTruthy();

    expect(within(retiredRow).getByText("No longer supported")).toBeTruthy();
    expect(within(retiredRow).getByText(RETIRED_NOTICE)).toBeTruthy();
    expect(within(retiredRow).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(within(retiredRow).queryByText("Pay per use")).toBeNull();
    expect(within(retiredRow).queryByText(/reinstall the extension/i)).toBeNull();
    expect(container.textContent).not.toContain("google-gemini-cli");
  });

  it("opens the account detail window with No longer supported, the one plain line, and only a Remove button", async () => {
    render(
      <TooltipProvider>
        <ProvidersSection />
      </TooltipProvider>,
    );

    const openBtn = await screen.findByRole("button", { name: /person@example\.com: details$/ });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("No longer supported")).toBeTruthy();
    expect(within(dialog).getByText(RETIRED_NOTICE)).toBeTruthy();
    expect(within(dialog).queryByText(/reinstall the extension/i)).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Test" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Remove from/i })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(dialog.textContent).not.toContain("google-gemini-cli");
  });
});
