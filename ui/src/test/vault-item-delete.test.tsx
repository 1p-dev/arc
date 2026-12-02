/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderSearchProvider } from "@/contexts/HeaderSearchContext";
import Vault from "@/pages/Vault";
import type { VaultGrant, VaultItem, VaultItemReference } from "@/gateway/vaultApi";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  items: vi.fn(),
  item: vi.fn(),
  grants: vi.fn(),
  bindings: vi.fn(),
  sessions: vi.fn(),
  references: vi.fn(),
  delete: vi.fn(),
  accessRequests: vi.fn(),
  capabilityRequests: vi.fn(),
  migrationStatus: vi.fn(),
  audit: vi.fn(),
  gateway: { request: vi.fn(), httpBaseUrl: "http://localhost", token: "test-token" },
  project: {
    projects: [{ id: "project-a", name: "Default Project" }],
    selectedProjectId: "project-a",
    loading: false,
  },
  gatewayStatus: { status: "connected" },
  agents: { data: { agents: [{ id: "scout", name: "Scout" }] }, loading: false, error: null },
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

vi.mock("@/gateway/memoryAccountsApi", () => ({
  useMemoryAccounts: () => ({ data: { accounts: [] } }),
}));

vi.mock("@/gateway/foldSourcesApi", () => ({
  useFoldSources: () => ({ data: { pages: [] } }),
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
      item: mocks.item,
      grants: mocks.grants,
      bindings: mocks.bindings,
      sessions: mocks.sessions,
      references: mocks.references,
      delete: mocks.delete,
      accessRequests: mocks.accessRequests,
      capabilityRequests: mocks.capabilityRequests,
      migrationStatus: mocks.migrationStatus,
      audit: mocks.audit,
    }),
  };
});

const ITEM: VaultItem = {
  ref: { source: "vault", provider: "player-one", id: "router-key-1" },
  projectId: "project-a",
  accessMode: "operator-managed",
  creator: { principalType: "operator" },
  status: "active",
  currentVersion: 1,
  policyEpoch: 1,
  createdAt: 1,
  updatedAt: 2,
  metadata: {
    kind: "api-key",
    title: "1p-provider management key",
    description: "CLIProxy router management key",
    tags: ["router"],
    aliases: [],
  },
};

const ACTIVE_GRANT: VaultGrant = {
  id: "grant-active-1",
  itemId: ITEM.ref.id,
  principalType: "agent",
  principalId: "scout",
  projectId: "project-a",
  effect: "allow",
  actions: ["discover", "use"],
  createdBy: { principalType: "operator" },
  createdAt: 1,
};

const EXPIRED_GRANT: VaultGrant = {
  id: "grant-expired-1",
  itemId: ITEM.ref.id,
  principalType: "trusted-agents",
  effect: "allow",
  actions: ["discover", "use"],
  createdBy: { principalType: "operator" },
  createdAt: 1,
  expiresAt: 1000,
};

const ROUTER_REF: VaultItemReference = {
  referenceId: "router-management-key:cliproxy-prod",
  kind: "integration-link",
  source: "router-management-key",
  location: "Router 1p-provider (cliproxy-prod) · management key",
  consumer: "provider:cliproxy-prod",
  purpose: "Authenticate the router management panel and account sync",
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-path">{location.pathname}</div>;
}

function renderVault(path = `/admin/vault/${ITEM.ref.id}`) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HeaderSearchProvider>
        <MemoryRouter initialEntries={[path]}>
          <LocationProbe />
          <Routes>
            <Route path="/admin/vault/*" element={<Vault />} />
          </Routes>
        </MemoryRouter>
      </HeaderSearchProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.status.mockReset().mockResolvedValue({ state: "unlocked", itemCount: 1, protection: "local_keyring", activeKeyId: "k-1" });
  mocks.items.mockReset().mockResolvedValue({ items: [], total: 0 });
  mocks.item.mockReset().mockResolvedValue(ITEM);
  mocks.grants.mockReset().mockResolvedValue([ACTIVE_GRANT, EXPIRED_GRANT]);
  mocks.bindings.mockReset().mockResolvedValue([]);
  mocks.sessions.mockReset().mockResolvedValue([]);
  mocks.references.mockReset().mockResolvedValue([]);
  mocks.delete.mockReset().mockResolvedValue({ ok: true, deleted: ITEM.ref });
  mocks.accessRequests.mockReset().mockResolvedValue([]);
  mocks.capabilityRequests.mockReset().mockResolvedValue({ capabilities: [], requests: [] });
  mocks.migrationStatus.mockReset().mockResolvedValue({ installation: { profile: "vault-native", source: "x", persisted: true, valid: true } });
  mocks.audit.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe("Vault item page delete", () => {
  it("shows active grants as info (not a block), deletes without force, and navigates back to the Vault list", async () => {
    renderVault();

    const deleteButton = await screen.findByRole("button", { name: "Delete" });
    fireEvent.click(deleteButton);

    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("Nothing is using this item.")).toBeVisible();
    expect(within(dialog).getByText("1 active grant will also be removed.")).toBeVisible();
    expect(within(dialog).getByText("Scout")).toBeVisible();
    expect(within(dialog).queryByText("All trusted agents")).toBeNull();

    const confirmButton = within(dialog).getByRole("button", { name: "Delete item" });
    expect(confirmButton).toBeEnabled();
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(mocks.delete).toHaveBeenCalledWith(ITEM.ref, { force: false });
      expect(screen.getByTestId("location-path")).toHaveTextContent("/admin/vault/items");
    });
  });

  it("names a linked router management key, keeps grants informational, requires force delete, and returns to the list", async () => {
    mocks.references.mockResolvedValue([ROUTER_REF]);
    renderVault();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText(/1 thing still uses this item and will break/)).toBeVisible();
    expect(within(dialog).getByText("Router 1p-provider (cliproxy-prod) · management key")).toBeVisible();
    expect(within(dialog).getByText("1 active grant will also be removed.")).toBeVisible();

    const forceButton = within(dialog).getByRole("button", { name: "Force delete item" });
    expect(forceButton).toBeEnabled();
    fireEvent.click(forceButton);

    await waitFor(() => {
      expect(mocks.delete).toHaveBeenCalledWith(ITEM.ref, { force: true });
      expect(screen.getByTestId("location-path")).toHaveTextContent("/admin/vault/items");
    });
  });

  it("blocks plain delete and offers Force delete item when the reference check fails", async () => {
    mocks.references.mockRejectedValue(new Error("reference_check_failed"));
    renderVault();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText(/We couldn't check everything that uses this item/)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Force delete item" })).toBeEnabled();
  });

  it("does not refetch the deleted item while navigating back to the Vault list", async () => {
    renderVault();

    const deleteButton = await screen.findByRole("button", { name: "Delete" });
    const itemCallsBeforeDelete = mocks.item.mock.calls.length;
    mocks.item.mockRejectedValue(new Error("vault_item_not_visible"));

    fireEvent.click(deleteButton);
    const dialog = await screen.findByRole("alertdialog");
    const confirmButton = await within(dialog).findByRole("button", { name: "Delete item" });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(screen.getByTestId("location-path")).toHaveTextContent("/admin/vault/items");
    });
    // Flush microtasks/ticks so any post-navigation cache removal cannot trigger a stray refetch.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.item).toHaveBeenCalledTimes(itemCallsBeforeDelete);
  });
});
