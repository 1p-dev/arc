/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  refresh: vi.fn(),
  accounts: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/memoryAccountsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/memoryAccountsApi")>();
  return {
    ...actual,
    useMemoryAccounts: () => ({
      data: { accounts: state.accounts, providers: PROVIDERS, memories: [] },
      isLoading: false,
      error: null,
      refresh: state.refresh,
    }),
    useRefreshMemoryAccounts: () => state.refresh,
  };
});

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersHeaderActions: () => null,
  ProvidersSection: () => <div data-testid="ai-providers-section">AI providers</div>,
}));

vi.mock("@/components/settings/ProviderStatusBar", () => ({
  ProviderStatusBar: () => null,
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));

import AdminAccounts from "@/pages/admin/AdminAccounts";
import AdminMemoryAccounts from "@/pages/admin/AdminMemoryAccounts";

const PROVIDERS = [
  {
    id: "fold-community",
    name: "Fold Community",
    description: "The open-source Fold.",
    runs: "outside",
    bills: "free",
    takesSaves: false,
    savesFromAgents: false,
    connect: "address-and-key",
  },
  {
    id: "fold-cloud",
    name: "Fold",
    description: "1p's cloud memory.",
    runs: "outside",
    bills: "pay_per_use",
    takesSaves: true,
    savesFromAgents: false,
    connect: "token",
  },
];

const BUILT_IN = {
  id: "instance:fold-community",
  provider: "fold-community",
  providerName: "Fold Community",
  name: "Fold Community on this instance",
  own: true,
  runs: "instance",
  bills: "included",
  takesSaves: true,
  savesFromAgents: true,
  place: "automatic",
  stepOpen: false,
  connected: 0,
  connectsSpaces: false,
  declares: { serves: ["notes"], hitOpens: "file-lines", dateFilter: true, sleep: "engram", sharesWith: [], copiesOut: true, copiesIn: false, meters: [] },
};

beforeEach(() => {
  state.accounts = [BUILT_IN];
  state.refresh.mockReset();
  state.request.mockReset();
  state.request.mockImplementation(async (method: string) => {
    if (method === "memory_accounts.list") {
      return { ok: true, payload: { accounts: state.accounts, providers: PROVIDERS, memories: [] } };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Admin → Memory → Memory Accounts (/admin/memory/accounts)", () => {
  it("renders the dedicated Memory Accounts page with its own + Add account button opening Fold & Fold Community", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/memory/accounts"]}>
        <AdminMemoryAccounts />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Memory Accounts" })).toBeInTheDocument();
    expect(screen.getByText("Fold Community on this instance")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add account" }));
    expect(await screen.findByRole("dialog", { name: "Add a memory account" })).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('[data-provider-card="memory:fold-cloud"]')).not.toBeNull());
    expect(document.querySelector('[data-provider-card="memory:fold-community"]')).not.toBeNull();
    expect(document.querySelector('[data-provider-group="all"]')).toBeNull();
  });

  it("keeps MemoryAccountsSection off /admin/accounts so AI Accounts is AI-only", () => {
    render(
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        <AdminAccounts />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("ai-providers-section")).toBeInTheDocument();
    expect(document.querySelector("[data-memory-accounts]")).toBeNull();
  });
});
