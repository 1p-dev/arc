/** @vitest-environment jsdom */

// The Vault's Items tab as redesigned on 2026-11-15: the search is the
// header's shared filter (a `?query=` link from an item's tag seeds it), the
// header leaves Add secure item to an empty vault's own empty state, and a
// vault that does not answer or cannot open says so with Try again rather
// than spinning for ever.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderSearchProvider } from "@/contexts/HeaderSearchContext";
import Vault from "@/pages/Vault";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  items: vi.fn(),
  migrationStatus: vi.fn(),
  audit: vi.fn(),
  accessRequests: vi.fn(),
  reloadKeys: vi.fn(),
  // Stable across renders, as the app's are: a fresh object per render would
  // rebuild the page's vault client and re-run its first read for ever.
  gateway: { request: () => undefined },
  project: { projects: [{ id: "project-a", name: "Alpha" }], selectedProjectId: "project-a", loading: false },
  gatewayStatus: { status: "connected" },
  agents: { data: { agents: [] }, loading: false, error: null },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => mocks.gatewayStatus,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mocks.project,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => mocks.agents,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinitions: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

vi.mock("@/gateway/vaultApi", async () => {
  const actual = await vi.importActual<typeof import("@/gateway/vaultApi")>("@/gateway/vaultApi");
  return {
    ...actual,
    createVaultApi: () => ({
      status: mocks.status,
      items: mocks.items,
      migrationStatus: mocks.migrationStatus,
      audit: mocks.audit,
      accessRequests: mocks.accessRequests,
      reloadKeys: mocks.reloadKeys,
    }),
  };
});

const UNLOCKED = { state: "unlocked", itemCount: 1, protection: "local_keyring", activeKeyId: "k-1" };
const ITEM = {
  ref: { source: "vault", provider: "player-one", id: "item-1" },
  projectId: "project-a",
  accessMode: "owner-managed",
  creator: { principalType: "operator" },
  status: "active",
  currentVersion: 1,
  policyEpoch: 1,
  createdAt: 1,
  updatedAt: 2,
  metadata: { kind: "api-key", title: "OpenAI production key", tags: ["openai"], aliases: [] },
};

function renderItems(path = "/admin/vault/items") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HeaderSearchProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/admin/vault/*" element={<Vault />} />
          </Routes>
        </MemoryRouter>
      </HeaderSearchProvider>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  if (!("IntersectionObserver" in window)) {
    class NoIntersections {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", NoIntersections);
  }
});

beforeEach(() => {
  mocks.status.mockReset().mockResolvedValue(UNLOCKED);
  mocks.items.mockReset().mockResolvedValue({ items: [ITEM], total: 1 });
  mocks.migrationStatus.mockReset().mockResolvedValue({ installation: { profile: "vault-native", source: "x", persisted: true, valid: true } });
  mocks.audit.mockReset().mockResolvedValue([]);
  mocks.accessRequests.mockReset().mockResolvedValue([]);
  mocks.reloadKeys.mockReset().mockResolvedValue(UNLOCKED);
});

afterEach(() => {
  cleanup();
});

describe("Vault items", () => {
  it("searches from the header's filter, seeded once by a ?query= link", async () => {
    renderItems("/admin/vault/items?query=openai");
    expect(await screen.findByText("OpenAI production key")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Search Vault..." })).toHaveValue("openai");
    expect(mocks.items).toHaveBeenCalledWith(expect.objectContaining({ query: "openai" }));
    // Every read asked for the link's words; none went out unfiltered first.
    expect(mocks.items.mock.calls.every(([request]) => request.query === "openai")).toBe(true);
  });

  it("offers Add secure item once, in the empty state, while the vault holds nothing", async () => {
    mocks.status.mockResolvedValue({ ...UNLOCKED, itemCount: 0 });
    mocks.items.mockResolvedValue({ items: [], total: 0 });
    renderItems();
    const section = await screen.findByRole("region", { name: "Secure items" });
    expect(await within(section).findByText("Nothing stored yet")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Add secure item" })).toHaveLength(1);
    expect(within(section).getByRole("button", { name: "Add secure item" })).toBeVisible();
  });

  it("puts Add secure item in the header once the vault holds something", async () => {
    renderItems();
    const section = await screen.findByRole("region", { name: "Secure items" });
    await within(section).findByText("OpenAI production key");
    expect(screen.getAllByRole("button", { name: "Add secure item" })).toHaveLength(1);
    expect(within(section).queryByRole("button", { name: "Add secure item" })).toBeNull();
  });

  it("says the vault could not open, with Try again, when its status read fails", async () => {
    mocks.status.mockRejectedValueOnce(new Error("The vault service did not answer."));
    renderItems();
    expect(await screen.findByText("Couldn't open the vault")).toBeVisible();
    expect(screen.getByText("The vault service did not answer.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("OpenAI production key")).toBeVisible();
    expect(mocks.status).toHaveBeenCalledTimes(2);
  });

  it("names a locked vault and reloads its key from Try again", async () => {
    mocks.status.mockResolvedValue({ state: "locked", itemCount: 3, reason: "key_provider_unavailable" });
    renderItems();
    expect(await screen.findByText("Vault locked")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mocks.reloadKeys).toHaveBeenCalledTimes(1));
  });

  it("lists a value that is both a tag and an alias once on the item's row", async () => {
    mocks.items.mockResolvedValue({
      items: [{ ...ITEM, metadata: { ...ITEM.metadata, tags: ["provider", "1p-provider"], aliases: ["1p-provider", "1p-provider:default"] } }],
      total: 1,
    });
    renderItems();
    const section = await screen.findByRole("region", { name: "Secure items" });
    await within(section).findByText("OpenAI production key");
    expect(within(section).getAllByText("1p-provider")).toHaveLength(1);
    expect(within(section).getByText("1p-provider:default")).toBeVisible();
  });
});
