/** @vitest-environment jsdom */

/**
 * A router saved without its address (F4, router plan B4). The Accounts row of a CLIProxyAPI account whose row has
 * no address says "Needs address" in its status slot rather than looking connected, and its account window carries
 * the "Needs its router address" notice with "Set address". Its window also shows the router's Address (host and path)
 * with Change, which opens the router's own connect card on the SAME account: what that card saves keeps the account's
 * label, so no second `cliproxy:default` appears.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddAccountOpening } from "@/components/add-account/AddAccountDialog";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
    openings: [] as AddAccountOpening[],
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
// The add dialog stands in here so we can inspect the opening handed to it by the real account window.
vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: ({ open, opensOn }: { open: boolean; opensOn: AddAccountOpening }) => {
    if (open) state.openings.push(opensOn);
    return null;
  },
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const ROUTER = {
  id: "cliproxy:providers-1p-dev",
  provider: "cliproxy",
  source: "profile",
  type: "api_key",
  preview: "Vault key",
  routable: true,
};

function answer(rows: Record<string, unknown>[]) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: rows } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") return { ok: false, error: { message: "unknown" } };
    return { ok: true, payload: {} };
  });
}

async function renderPage(row: Record<string, unknown>) {
  answer([row]);
  render(<ProvidersSection />);
  await screen.findByRole("button", { name: /: details$/ });
}

/** Opens the real account window, the way a press on the row does. */
async function openWindow() {
  fireEvent.click(screen.getByRole("button", { name: /: details$/ }));
  return screen.findByRole("dialog");
}

beforeEach(() => {
  state.request.mockReset();
  state.openings = [];
});

afterEach(() => cleanup());

describe("a router saved without its address", () => {
  it("reads Needs address in the status slot, with Set address in its account window, and not as connected", async () => {
    await renderPage({ ...ROUTER, needsAddress: true });
    const tag = document.querySelector(`[data-needs-address="${ROUTER.id}"]`);
    expect(tag).not.toBeNull();
    expect(tag).toHaveTextContent("Needs address");

    const dialog = await openWindow();
    const notice = dialog.querySelector(`[data-needs-address-notice="${ROUTER.id}"]`) as HTMLElement;
    expect(notice).not.toBeNull();
    expect(notice).toHaveTextContent("Needs its router address");
    fireEvent.click(within(notice).getByRole("button", { name: "Set address" }));
    await waitFor(() => expect(state.openings.length).toBeGreaterThan(0));
    // The router's own card, on the same account, with no address to start from.
    expect(state.openings.at(-1)).toEqual({
      step: "connect",
      providerId: "cliproxy",
      profileId: ROUTER.id,
      address: {},
    });
  });

  it("shows neither the tag nor the notice once the router has its address", async () => {
    await renderPage({ ...ROUTER, baseUrl: "https://providers.1p.dev/v1" });
    expect(document.querySelector("[data-needs-address]")).toBeNull();
    const dialog = await openWindow();
    expect(dialog.querySelector("[data-needs-address-notice]")).toBeNull();
  });
});

describe("the router's window: its Address and Change", () => {
  it("hands the window the address, and Change opens the card on the same account from that address", async () => {
    await renderPage({ ...ROUTER, baseUrl: "https://providers.1p.dev/v1" });
    const dialog = await openWindow();
    expect(within(dialog).getByText("providers.1p.dev/v1")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Change the router's address" }));
    await waitFor(() => expect(state.openings.length).toBeGreaterThan(0));
    expect(state.openings.at(-1)).toEqual({
      step: "connect",
      providerId: "cliproxy",
      profileId: ROUTER.id,
      address: { current: "https://providers.1p.dev/v1" },
    });
  });

  it("hands Change what else the address moves: the router's other accounts and its linked management key", async () => {
    answer([
      { ...ROUTER, baseUrl: "https://providers.1p.dev/v1", routerKeyLinked: true },
      { ...ROUTER, id: "cliproxy:work", customName: "Work router", baseUrl: "https://providers.1p.dev/v1", routerKeyLinked: true },
    ]);
    render(<ProvidersSection />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: /: details$/ })).toHaveLength(2));
    const own = screen.getAllByRole("button", { name: /: details$/ }).find((el) => !el.getAttribute("aria-label")?.startsWith("Work router"));
    fireEvent.click(own as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Change the router's address" }));
    await waitFor(() => expect(state.openings.length).toBeGreaterThan(0));
    expect(state.openings.at(-1)).toMatchObject({
      profileId: ROUTER.id,
      address: { current: "https://providers.1p.dev/v1", alsoMoves: { accounts: ["Work router"], managementKey: true } },
    });
  });

  it("hands Change the linked management key even when the router has no other account", async () => {
    // Once its key is linked: one account, so changing the address unlinks the management key.
    await renderPage({ ...ROUTER, baseUrl: "https://providers.1p.dev/v1", routerKeyLinked: true });
    const dialog = await openWindow();
    fireEvent.click(within(dialog).getByRole("button", { name: "Change the router's address" }));
    await waitFor(() => expect(state.openings.length).toBeGreaterThan(0));
    expect(state.openings.at(-1)).toMatchObject({
      profileId: ROUTER.id,
      address: { current: "https://providers.1p.dev/v1", alsoMoves: { accounts: [], managementKey: true } },
    });
  });

  it("asks nothing when the router has one account and no linked key", async () => {
    await renderPage({ ...ROUTER, baseUrl: "https://providers.1p.dev/v1" });
    const dialog = await openWindow();
    fireEvent.click(within(dialog).getByRole("button", { name: "Change the router's address" }));
    await waitFor(() => expect(state.openings.length).toBeGreaterThan(0));
    const opening = state.openings.at(-1) as { address?: { alsoMoves?: unknown } };
    expect(opening.address?.alsoMoves).toBeUndefined();
  });

  it("gives a provider with no router address no Address fact", async () => {
    await renderPage({ id: "openai:work", provider: "openai", source: "profile", type: "api_key", routable: true });
    const dialog = await openWindow();
    expect(within(dialog).queryByText("Address")).not.toBeInTheDocument();
  });
});
