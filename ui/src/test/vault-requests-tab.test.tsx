/** @vitest-environment jsdom */

// The Vault Requests tab as a request link lands on it (#753): a link to a
// request that is no longer pending says so, item requests name their item,
// and a capability approval sits in its own section behind its own review.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAccessRequests, VaultRequestsPanels } from "@/components/settings/VaultAccessPanels";
import type { VaultAccessRequest, VaultCapabilityRequest } from "@/gateway/vaultApi";

const mocks = vi.hoisted(() => ({
  accessRequests: vi.fn(),
  capabilityRequests: vi.fn(),
  capabilityGrants: vi.fn(),
  decideCapabilityRequest: vi.fn(),
  decideAccessRequest: vi.fn(),
  item: vi.fn(),
  agents: [
    { id: "ze-coach", name: "Ze" },
    { id: "worker-1", name: "Wren" },
  ],
  projects: [{ id: "project-voice", name: "Voice line" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: vi.fn() }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: mocks.projects,
    selectedProjectId: "project-voice",
    loading: false,
  }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: mocks.agents }, loading: false, error: null }),
}));

vi.mock("@/gateway/vaultApi", async () => {
  const actual = await vi.importActual<typeof import("@/gateway/vaultApi")>("@/gateway/vaultApi");
  return {
    ...actual,
    createVaultApi: () => ({
      accessRequests: mocks.accessRequests,
      capabilityRequests: mocks.capabilityRequests,
      capabilityGrants: mocks.capabilityGrants,
      decideCapabilityRequest: mocks.decideCapabilityRequest,
      decideAccessRequest: mocks.decideAccessRequest,
      item: mocks.item,
    }),
  };
});

const itemRequest: VaultAccessRequest = {
  id: "item-request-1",
  itemId: "item-voice-key",
  itemTitle: "Managed voice key",
  requester: { principalType: "agent", principalId: "ze-coach", projectId: "project-voice" },
  target: { principalType: "agent", principalId: "ze-coach", projectId: "project-voice" },
  effect: "allow",
  actions: ["discover", "use"],
  reason: "Answer calls on the support line",
  status: "pending",
  createdAt: 100,
  expiresAt: 10_000,
};

const capabilityRequest: VaultCapabilityRequest = {
  id: "capability-request-1",
  capabilityId: "capability:process-inspection",
  requester: { principalType: "agent", principalId: "worker-1", projectId: "project-voice" },
  target: { principalType: "agent", principalId: "worker-1", projectId: "project-voice" },
  effect: "allow",
  reason: "Reads another process's /proc entry (environment, memory, maps or descriptors)",
  status: "pending",
  createdAt: 200,
  expiresAt: 10_000,
};

const CAPABILITIES = [{ id: "capability:process-inspection", label: "Process inspection" }];

function Harness({ highlightId }: { highlightId: string | null }) {
  const access = useAccessRequests({ allProjects: true, highlightId });
  return <VaultRequestsPanels access={access} highlightId={highlightId} allProjects />;
}

function renderTab(highlightId: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <Harness highlightId={highlightId} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.accessRequests.mockReset().mockResolvedValue([itemRequest]);
  mocks.capabilityRequests.mockReset().mockResolvedValue({ capabilities: CAPABILITIES, requests: [capabilityRequest] });
  mocks.capabilityGrants.mockReset().mockResolvedValue({ capabilities: CAPABILITIES, grants: [] });
  mocks.decideCapabilityRequest.mockReset().mockResolvedValue({ ...capabilityRequest, status: "approved" });
  mocks.decideAccessRequest.mockReset();
  mocks.item.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("a link to a request that is no longer pending (#753 B)", () => {
  it("says it was already approved, denied or expired", async () => {
    renderTab("request-settled");

    const notice = await screen.findByRole("status", { name: /no longer pending/i });
    expect(notice).toHaveTextContent("already approved, denied or expired");
    expect(within(notice).getByRole("link", { name: "Activity" })).toHaveAttribute("href", "/admin/vault/activity");
  });

  it("says nothing of the kind when the linked request is still pending, in either section", async () => {
    // The pair of the case above: same page, a link that does resolve.
    for (const id of [itemRequest.id, capabilityRequest.id]) {
      const view = renderTab(id);
      await screen.findByText("Managed voice key");
      await screen.findAllByText("Process inspection");
      expect(screen.queryByText(/no longer pending/i)).toBeNull();
      view.unmount();
    }
  });

  it("claims nothing while a queue has not answered", async () => {
    mocks.capabilityRequests.mockReset().mockReturnValue(new Promise(() => {}));
    renderTab("request-settled");

    await screen.findByText("Managed voice key");
    expect(screen.queryByText(/no longer pending/i)).toBeNull();
  });
});

describe("item and capability requests on one tab (#753 C)", () => {
  it("names the item on its request row", async () => {
    renderTab(null);

    const items = await screen.findByRole("region", { name: "Item access" });
    expect(await within(items).findByText("Managed voice key")).toBeVisible();
  });

  it("puts a capability request in its own section, apart from the item requests", async () => {
    renderTab(null);

    const items = await screen.findByRole("region", { name: "Item access" });
    const capabilities = await screen.findByRole("region", { name: "Capabilities" });
    expect(await within(capabilities).findByText("Process inspection")).toBeVisible();
    expect(within(items).queryByText("Process inspection")).toBeNull();
    expect(within(capabilities).queryByText("Managed voice key")).toBeNull();
  });

  it("approves a capability only through a review that names what it grants and to whom", async () => {
    renderTab(null);

    const capabilities = await screen.findByRole("region", { name: "Capabilities" });
    await within(capabilities).findByText("Process inspection");
    expect(within(capabilities).queryByRole("button", { name: "Approve" })).toBeNull();

    fireEvent.click(within(capabilities).getByRole("button", { name: "Review approval" }));
    expect(mocks.decideCapabilityRequest).not.toHaveBeenCalled();

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Process inspection")).toBeVisible();
    expect(within(dialog).getByText("agent:worker-1")).toBeVisible();
    expect(within(dialog).getByText(/Reads another process's \/proc entry/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve capability" }));
    await waitFor(() =>
      expect(mocks.decideCapabilityRequest).toHaveBeenCalledWith("capability-request-1", "approve"),
    );
  });
});

describe("the can-bill line on a request to use a provider key", () => {
  const BILLS = "This key can bill: commands that use it spend on the provider account.";
  const billingRequest: VaultAccessRequest = {
    ...itemRequest,
    id: "item-request-billing",
    itemId: "item-openai-key",
    itemTitle: "openai API key",
    canBill: true,
  };
  const row = (id: string): HTMLElement => {
    const found = document.querySelector<HTMLElement>(`[data-vault-request="${id}"]`);
    if (!found) throw new Error(`no row for ${id}`);
    return found;
  };

  it("shows the line on the row that can bill and on no other row", async () => {
    mocks.accessRequests.mockReset().mockResolvedValue([billingRequest, itemRequest]);
    renderTab(null);

    await screen.findByText("openai API key");
    expect(row(billingRequest.id)).toHaveTextContent(BILLS);
    expect(row(itemRequest.id)).not.toHaveTextContent("can bill");
  });

  it("repeats the line in the review where the approval is made", async () => {
    mocks.accessRequests.mockReset().mockResolvedValue([billingRequest]);
    mocks.item.mockReset().mockResolvedValue({
      ref: { source: "vault", provider: "player-one", id: billingRequest.itemId },
      metadata: { title: "openai API key" },
    });
    renderTab(null);

    await screen.findByText("openai API key");
    fireEvent.click(within(row(billingRequest.id)).getByRole("button", { name: "Review approval" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(BILLS);
  });
});

describe("a request for a file for a coding harness", () => {
  const fileRequest: VaultAccessRequest = {
    ...itemRequest,
    id: "item-request-file",
    itemId: "item-deploy-token",
    itemTitle: "Deploy token",
    requester: { principalType: "agent", principalId: "ze-coach", projectId: "project-voice" },
    target: { principalType: "harness", principalId: "claude", projectId: "project-voice" },
    reason: "the release publishes with it",
  };
  const NOTE =
    "Claude Code can read the file, and so can anything it runs. The file stays for as long as the harness's session lasts, and the agent that asked never gets the key.";
  const row = (id: string): HTMLElement => {
    const found = document.querySelector<HTMLElement>(`[data-vault-request="${id}"]`);
    if (!found) throw new Error(`no row for ${id}`);
    return found;
  };

  it("says what is asked for and who can read it, not a list of rights", async () => {
    mocks.accessRequests.mockReset().mockResolvedValue([fileRequest]);
    renderTab(null);

    await screen.findByText("Deploy token");
    const found = row(fileRequest.id);
    expect(found).toHaveTextContent("Asks for a file for Claude Code in project Voice line · the release publishes with it");
    expect(found).toHaveTextContent(NOTE);
    expect(found).toHaveTextContent("Coding harness");
    expect(found).not.toHaveTextContent("Asks to find, use");
  });

  it("repeats the line in the review where the approval is made", async () => {
    mocks.accessRequests.mockReset().mockResolvedValue([fileRequest]);
    mocks.item.mockReset().mockResolvedValue({
      ref: { source: "vault", provider: "player-one", id: fileRequest.itemId },
      metadata: { title: "Deploy token" },
    });
    renderTab(null);

    await screen.findByText("Deploy token");
    fireEvent.click(within(row(fileRequest.id)).getByRole("button", { name: "Review approval" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.querySelector("[data-vault-review-file]")).toHaveTextContent(NOTE);
    expect(dialog).not.toHaveTextContent("Use this item through approved tools");
  });
});
