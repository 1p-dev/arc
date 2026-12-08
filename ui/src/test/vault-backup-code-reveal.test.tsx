/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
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
  agents: { data: { agents: [{ id: "main", name: "Main" }] }, loading: false, error: null },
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

function baseItem(overrides: Partial<VaultItem> & { metadata: VaultItem["metadata"] }): VaultItem {
  return {
    ref: { source: "vault", provider: "player-one", id: "item-1" },
    projectId: "project-a",
    accessMode: "operator-managed",
    creator: { principalType: "operator" },
    status: "active",
    currentVersion: 1,
    policyEpoch: 1,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function renderVaultItem(itemId: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <HeaderSearchProvider>
        <MemoryRouter initialEntries={[`/admin/vault/${itemId}`]}>
          <Routes>
            <Route path="/admin/vault/*" element={<Vault />} />
          </Routes>
        </MemoryRouter>
      </HeaderSearchProvider>
    </QueryClientProvider>,
  );
}

describe("VaultItemDetails backup code reveal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.status.mockResolvedValue({
      state: "unlocked",
      itemCount: 1,
      protection: "local_keyring",
      activeKeyId: "k-1",
    });
    mocks.grants.mockResolvedValue([] as VaultGrant[]);
    mocks.bindings.mockResolvedValue([]);
    mocks.sessions.mockResolvedValue([]);
    mocks.references.mockResolvedValue([] as VaultItemReference[]);
    mocks.accessRequests.mockResolvedValue([]);
    mocks.capabilityRequests.mockResolvedValue([]);
    mocks.audit.mockResolvedValue([]);
    mocks.items.mockResolvedValue({ items: [], total: 0 });
  });

  afterEach(() => {
    cleanup();
  });

  it("never shows a reveal button for ordinary Vault items", async () => {
    mocks.item.mockResolvedValue(
      baseItem({
        ref: { source: "vault", provider: "player-one", id: "ordinary-1" },
        metadata: {
          kind: "password",
          title: "Ordinary database password",
          tags: ["backup-unlock-code"],
          aliases: [],
        },
      }),
    );

    renderVaultItem("ordinary-1");
    await screen.findByText("Ordinary database password");
    expect(screen.getByText(/The stored value is never shown/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show backup code/i })).toBeNull();
  });

  it("reveals, copies, hides, and clears a minted backup unlock code on the Vault item page", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const canary = "UNLOCK_CODE_UI_CANARY_42";
    mocks.item.mockResolvedValue(
      baseItem({
        ref: { source: "vault", provider: "player-one", id: "unlock-1" },
        metadata: {
          kind: "password",
          exposure: "secure-only",
          title: "host.example.com backup unlock code (2026-12-08)",
          tags: ["backup-unlock-code"],
          aliases: [],
          provenance: { sourceType: "backup-export", sourceId: "exp-1" },
        },
      }),
    );
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: { value: canary } });

    const view = renderVaultItem("unlock-1");
    await screen.findByText("host.example.com backup unlock code (2026-12-08)");
    expect(screen.getByText(/Other Vault items are never shown/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Show backup code/i }));
    const input = (await screen.findByLabelText("host.example.com backup unlock code (2026-12-08)")) as HTMLInputElement;
    expect(input.value).toBe(canary);
    expect(input.readOnly).toBe(true);
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(mocks.gateway.request).toHaveBeenCalledWith("backup.export.revealCode", { itemId: "unlock-1" });

    fireEvent.click(screen.getByRole("button", { name: /^Copy$/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(canary));

    fireEvent.click(screen.getByRole("button", { name: /^Hide$/i }));
    expect(screen.queryByDisplayValue(canary)).toBeNull();
    view.unmount();
  });

  it("shows the plain refusal message when the Arc has no sign-in", async () => {
    const noSignIn =
      "This Arc has no sign-in, so backup codes can't be shown here; paste them from where you saved them, or set up sign-in.";
    mocks.item.mockResolvedValue(
      baseItem({
        ref: { source: "vault", provider: "player-one", id: "unlock-2" },
        metadata: {
          kind: "password",
          exposure: "secure-only",
          title: "host.example.com backup unlock code (2026-12-08)",
          tags: ["backup-unlock-code"],
          aliases: [],
          provenance: { sourceType: "backup-export", sourceId: "exp-2" },
        },
      }),
    );
    mocks.gateway.request.mockResolvedValue({
      ok: false,
      error: { code: "sign_in_required", message: noSignIn },
    });

    renderVaultItem("unlock-2");
    await screen.findByText("host.example.com backup unlock code (2026-12-08)");
    fireEvent.click(screen.getByRole("button", { name: /Show backup code/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(noSignIn);
  });

  it("shows the expired notice instead of the Show button for an expired move code", async () => {
    mocks.item.mockResolvedValue(
      baseItem({
        ref: { source: "vault", provider: "player-one", id: "move-expired" },
        expiresAt: Date.now() - 60_000,
        metadata: {
          kind: "secret-text",
          exposure: "secure-only",
          title: "host.example.com move code (2026-12-08)",
          tags: ["backup-move-code"],
          aliases: [],
          provenance: { sourceType: "backup-move", sourceId: "exp-3" },
        },
      }),
    );

    renderVaultItem("move-expired");
    await screen.findByText("host.example.com move code (2026-12-08)");
    expect(screen.getByText(/has expired and can no longer be shown/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show backup code/i })).toBeNull();
  });
});
