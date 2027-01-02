/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccessRequestsPanel,
  GrantHistoryPanel,
} from "@/components/settings/VaultAccessPanels";
import type { VaultAccessEvent, VaultAccessRequest } from "@/gateway/vaultApi";

const mocks = vi.hoisted(() => ({
  item: vi.fn(),
  accessHistory: vi.fn(),
  agents: [
    { id: "requester-a", name: "Ada" },
    { id: "recipient-b", name: "Bob" },
  ],
  projects: [{ id: "project-a", name: "Alpha" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: vi.fn() }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: mocks.projects,
    selectedProjectId: "project-a",
    loading: false,
  }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({
    data: { agents: mocks.agents },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/gateway/vaultApi", async () => {
  const actual = await vi.importActual<typeof import("@/gateway/vaultApi")>("@/gateway/vaultApi");
  return {
    ...actual,
    createVaultApi: () => ({
      item: mocks.item,
      accessHistory: mocks.accessHistory,
    }),
  };
});

const request: VaultAccessRequest = {
  id: "request-1",
  itemId: "item-1",
  requester: { principalType: "agent", principalId: "requester-a", projectId: "project-a" },
  target: { principalType: "agent", principalId: "recipient-b", projectId: "project-a" },
  effect: "allow",
  actions: ["discover", "use"],
  reason: "Support automation",
  status: "pending",
  createdAt: 100,
  expiresAt: 10_000,
};

function renderWithProviders(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.item.mockReset().mockResolvedValue({
    ref: { source: "vault", provider: "player-one", id: "item-1" },
    metadata: { title: "Production API key" },
  });
  mocks.accessHistory.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe("Vault access review", () => {
  it("requires a review dialog with exact identities, scope, item and rights before approval", async () => {
    const onDecide = vi.fn().mockResolvedValue(true);
    renderWithProviders(
      <AccessRequestsPanel
        requests={[request]}
        isPending={false}
        busyId={null}
        onDecide={onDecide}
        showItemLink
      />,
    );

    expect(screen.getByText("agent:recipient-b")).toBeVisible();
    expect(screen.getByText(/Project Alpha/)).toBeVisible();
    expect(onDecide).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Review approval" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("Production API key")).toBeVisible();
    expect(within(dialog).getByText("vault:item-1")).toBeVisible();
    expect(within(dialog).getByText("agent:requester-a")).toBeVisible();
    expect(within(dialog).getByText("agent:recipient-b")).toBeVisible();
    expect(within(dialog).getByText("Use this item through approved tools")).toBeVisible();
    expect(within(dialog).getByText("Support automation")).toBeVisible();
    expect(within(dialog).getByText(/stays active until an operator removes it/i)).toBeVisible();

    const approve = within(dialog).getByRole("button", { name: "Approve access" });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("request-1", "approve"));
  });

  it("keeps denial available but disables approval for an unknown recipient", async () => {
    const onDecide = vi.fn().mockResolvedValue(true);
    const unknownRequest = {
      ...request,
      id: "request-lookalike",
      target: { ...request.target, principalId: "recip1ent-b" },
    };
    renderWithProviders(
      <AccessRequestsPanel
        requests={[unknownRequest]}
        isPending={false}
        busyId={null}
        onDecide={onDecide}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Review approval" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getAllByText("No current agent matches this ID.").length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("button", { name: "Approve access" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Deny request" })).toBeEnabled();
  });

  it("recognizes a flow connected-account recipient, shows plain-language permissions and note, and enables Approve access", async () => {
    const onDecide = vi.fn().mockResolvedValue(true);
    mocks.item.mockResolvedValue({
      ref: { source: "vault", provider: "player-one", id: "item-1" },
      metadata: { title: "Google Workspace (ops@example.com)" },
    });
    const flowRequest: VaultAccessRequest = {
      ...request,
      id: "request-flow-1",
      itemTitle: "Google Workspace (ops@example.com)",
      target: { principalType: "agent", principalId: "flow:ws-1:weekly-digest", projectId: "project-a" },
      flowConnection: { flow: "weekly-digest", access: "readwrite" },
    };
    renderWithProviders(
      <AccessRequestsPanel
        requests={[flowRequest]}
        isPending={false}
        busyId={null}
        onDecide={onDecide}
        showItemLink
      />,
    );

    expect(screen.getByText(/Flow · weekly-digest/)).toBeVisible();
    expect(screen.getByText(/Can view and change/)).toBeVisible();
    expect(screen.queryByText("No current agent matches this ID.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Review approval" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("Google Workspace (ops@example.com)")).toBeVisible();
    expect(within(dialog).getByText("Can view and change")).toBeVisible();
    expect(
      within(dialog).getByText(
        "The flow can use this connected account whenever it runs, including after it is changed. Agents that can change the flow can change what it does with the account. Access stays until you revoke it in Vault.",
      ),
    ).toBeVisible();
    expect(within(dialog).queryByText("No current agent matches this ID.")).toBeNull();

    const approve = within(dialog).getByRole("button", { name: "Approve access" });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("request-flow-1", "approve"));
  });

  it("shows a cross-project warning naming both projects on a cross-project flow request", async () => {
    const onDecide = vi.fn().mockResolvedValue(true);
    mocks.projects = [
      { id: "project-a", name: "Alpha" },
      { id: "project-b", name: "Beta" },
    ];
    mocks.item.mockResolvedValue({
      ref: { source: "vault", provider: "player-one", id: "item-1" },
      projectId: "project-a",
      metadata: { title: "Google Workspace (ops@example.com)" },
    });
    const crossProjectFlowRequest: VaultAccessRequest = {
      ...request,
      id: "request-flow-cross",
      itemTitle: "Google Workspace (ops@example.com)",
      itemProjectId: "project-a",
      requester: { principalType: "agent", principalId: "requester-a", projectId: "project-b" },
      target: { principalType: "agent", principalId: "flow:ws-1:weekly-digest", projectId: "project-b" },
      flowConnection: { flow: "weekly-digest", access: "readwrite" },
    };
    try {
      renderWithProviders(
        <AccessRequestsPanel
          requests={[crossProjectFlowRequest]}
          isPending={false}
          busyId={null}
          onDecide={onDecide}
          showItemLink
        />,
      );

      const rowWarning = document.querySelector("[data-vault-request-cross-project]")?.textContent ?? "";
      expect(rowWarning).toContain("Alpha");
      expect(rowWarning).toContain("Beta");

      fireEvent.click(screen.getByRole("button", { name: "Review approval" }));
      const dialog = await screen.findByRole("alertdialog");
      const dialogWarning = dialog.querySelector("[data-vault-review-cross-project]")?.textContent ?? "";
      expect(dialogWarning).toContain("Alpha");
      expect(dialogWarning).toContain("Beta");
    } finally {
      mocks.projects = [{ id: "project-a", name: "Alpha" }];
    }
  });

  it("shows grant state, the item's deep link and, behind Details, the exact identity in Activity", async () => {
    const events: VaultAccessEvent[] = [
      {
        id: "event-revoked",
        itemId: "item-1",
        type: "grant-revoked",
        actor: { principalType: "operator", principalId: "operator-ui", projectId: "project-a" },
        target: { principalType: "agent", principalId: "recipient-b", projectId: "project-a" },
        effect: "allow",
        actions: ["discover", "use"],
        grantId: "grant-1",
        timestamp: 200,
      },
      {
        id: "event-created",
        itemId: "item-1",
        type: "grant-created",
        actor: { principalType: "operator", principalId: "operator-ui", projectId: "project-a" },
        target: { principalType: "agent", principalId: "recipient-b", projectId: "project-a" },
        effect: "allow",
        actions: ["discover", "use"],
        grantId: "grant-1",
        timestamp: 100,
      },
    ];
    mocks.accessHistory.mockResolvedValue(events);
    renderWithProviders(<GrantHistoryPanel />);

    expect(await screen.findByText("Access granted")).toBeVisible();
    expect(screen.getAllByText("Revoked").length).toBeGreaterThan(0);
    // The row names the recipient and its rights; the exact identity waits behind Details.
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Can find and use").length).toBeGreaterThan(0);
    expect(screen.queryByText("agent:recipient-b")).not.toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: "Item item-1" });
    expect(links[0]).toHaveAttribute("href", "/admin/vault/item-1?grant=grant-1");
    fireEvent.click(screen.getAllByRole("button", { name: "Details" })[0]);
    expect(screen.getByText("agent:recipient-b")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review access" })).toHaveAttribute("href", "/admin/vault/item-1?grant=grant-1");
  });

  // An item's Activity tab passed the item as `ref`, which React keeps for
  // itself, so the tab showed every item's history (found 2026-11-15).
  it("reads only the item's history on an item's Activity tab", async () => {
    const itemRef = { source: "vault", provider: "player-one", id: "item-1" } as const;
    renderWithProviders(<GrantHistoryPanel itemRef={itemRef} limit={100} />);
    await waitFor(() => expect(mocks.accessHistory).toHaveBeenCalledWith(itemRef, 100));
  });
});
