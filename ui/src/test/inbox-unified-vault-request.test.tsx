/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requests: [] as Array<Record<string, unknown>>,
  itemKind: "secret" as string | null,
  itemProjectId: null as string | null,
  itemThrows: false,
  decide: vi.fn(async (_id: string, _d: string): Promise<Record<string, unknown>> => ({})),
  gatewayRequest: vi.fn(),
}));

const stableGateway = vi.hoisted(() => ({ request: (...args: unknown[]) => mocks.gatewayRequest(...args) }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => stableGateway }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Assistant" },
    { id: "planner", name: "Planner" },
  ],
}));
vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({
    accessRequests: vi.fn(async () => mocks.requests),
    item: vi.fn(async () => {
      if (mocks.itemThrows) throw new Error("item unreadable");
      return {
        metadata: { kind: mocks.itemKind },
        ...(mocks.itemProjectId ? { projectId: mocks.itemProjectId } : {}),
      };
    }),
    decideAccessRequest: mocks.decide,
  }),
}));

import { VaultRequestDetail } from "@/components/inbox-unified/VaultRequestDetail";

const NOW = Date.now();
const req = (over: Record<string, unknown> = {}) => ({
  id: "req-a",
  itemId: "item-a",
  itemTitle: "Stripe key",
  requester: { principalType: "agent", principalId: "planner" },
  target: { principalType: "agent", principalId: "planner" },
  effect: "allow",
  actions: ["use"],
  reason: "Needed for the run.",
  status: "pending",
  createdAt: NOW - 60_000,
  expiresAt: NOW + 3_600_000,
  ...over,
});

function mount(requestId = "req-a") {
  const onDecided = vi.fn();
  const onOpenVault = vi.fn();
  render(<VaultRequestDetail requestId={requestId} onDecided={onDecided} onOpenVault={onOpenVault} />);
  return { onDecided, onOpenVault };
}

beforeEach(() => {
  mocks.requests = [];
  mocks.itemKind = "secret";
  mocks.itemProjectId = null;
  mocks.itemThrows = false;
  mocks.decide.mockReset();
  mocks.decide.mockImplementation(async (id: string, d: string) => ({ ...req({ id }), status: d === "approve" ? "approved" : "denied" }));
  mocks.gatewayRequest.mockReset();
});
afterEach(() => cleanup());

describe("the Inbox's Vault request detail", () => {
  it("shows only the request its id names, with others in the list", async () => {
    mocks.requests = [req({ id: "req-b", itemTitle: "Other key", reason: "other" }), req()];
    mount("req-a");
    await screen.findByText(/Stripe key/);
    expect(screen.queryByText(/Other key/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith("req-a", "approve"));
    expect(mocks.gatewayRequest).not.toHaveBeenCalled();
  });

  it("draws the agent's reason as text only", async () => {
    const reason = "<img src=x onerror=alert(1)> [click](javascript:alert(1)) /\\evil.example **bold** <a href=\"https://x\">x</a>";
    mocks.requests = [req({ reason })];
    mount();
    const node = await waitFor(() => {
      const el = document.querySelector("[data-inbox-vault-reason]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(node.textContent).toBe(reason);
    expect(node.querySelector("img, a, strong")).toBeNull();
  });

  it.each(["approved", "denied", "expired"])("a %s request offers no decision", async (status) => {
    mocks.requests = [req({ status })];
    mount();
    await screen.findByText(/Stripe key/);
    expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
  });

  it("shows plain-language copy, requester display name, and preserves flow copy after approval", async () => {
    mocks.itemKind = "oauth-bundle";
    mocks.requests = [
      req({
        id: "req-flow-inbox",
        itemTitle: "Google Workspace (ops@example.com)",
        requester: { principalType: "agent", principalId: "main" },
        target: { principalType: "agent", principalId: "flow:ws-1:weekly-digest", projectId: "proj-1" },
        actions: ["discover", "use"],
        flowConnection: { flow: "weekly-digest", access: "readwrite" },
      }),
    ];
    // Simulate decideAccessRequest returning an unenriched VaultAccessRequest without flowConnection/itemTitle.
    mocks.decide.mockResolvedValueOnce({
      id: "req-flow-inbox",
      itemId: "item-a",
      requester: { principalType: "agent", principalId: "main" },
      target: { principalType: "agent", principalId: "flow:ws-1:weekly-digest", projectId: "proj-1" },
      effect: "allow",
      actions: ["discover", "use"],
      status: "approved",
      createdAt: NOW - 60_000,
      expiresAt: NOW + 3_600_000,
    });
    const { onOpenVault } = mount("req-flow-inbox");
    // The flow is named twice: in the sentence, and in the details beside "Access for".
    expect(await screen.findAllByText("weekly-digest")).toHaveLength(2);
    expect(screen.getAllByText("Assistant").length).toBeGreaterThan(0);
    expect(document.querySelector("[data-inbox-vault-flow-note]")?.textContent).toBe(
      "The flow can use this connected account whenever it runs, including after it is changed. Agents that can change the flow can change what it does with the account. Access stays until you revoke it in Vault.",
    );
    expect(document.querySelector("[data-inbox-vault-permissions]")?.textContent).toBe("Can view and change");
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith("req-flow-inbox", "approve"));
    await screen.findByText(/can use/);
    expect(screen.getAllByText(/Google Workspace \(ops@example\.com\)/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Review in Vault/ }));
    expect(onOpenVault).toHaveBeenCalledWith("/admin/vault?request=req-flow-inbox");
  });

  it("keeps cross-project flow connection requests in the Vault and warns with both projects", async () => {
    mocks.itemKind = "oauth-bundle";
    mocks.itemProjectId = "project-source";
    mocks.requests = [
      req({
        id: "req-flow-cross",
        itemTitle: "Google Workspace (ops@example.com)",
        itemProjectId: "project-source",
        requester: { principalType: "agent", principalId: "main", projectId: "project-target" },
        target: { principalType: "agent", principalId: "flow:ws-1:weekly-digest", projectId: "project-target" },
        actions: ["discover", "use"],
        flowConnection: { flow: "weekly-digest", access: "readwrite" },
      }),
    ];
    const { onOpenVault } = mount("req-flow-cross");
    expect(await screen.findAllByText("weekly-digest")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
    const warning = document.querySelector("[data-inbox-vault-cross-project]")?.textContent ?? "";
    expect(warning).toContain("project-source");
    expect(warning).toContain("project-target");
    fireEvent.click(screen.getByRole("button", { name: /Review in Vault/ }));
    expect(onOpenVault).toHaveBeenCalledWith("/admin/vault?request=req-flow-cross");
  });

  it.each(["approved", "denied", "expired"])("a %s request says so and points to the Vault", async (status) => {
    mocks.requests = [req({ status })];
    mount();
    await screen.findByText(/Stripe key/);
    expect(screen.queryByRole("button", { name: /Review in Vault/ })).not.toBeNull();
  });

  it("a browser site, or an unreadable item kind, goes to the Vault", async () => {
    mocks.requests = [req()];
    mocks.itemKind = "browser-site";
    mount();
    await screen.findByRole("button", { name: /Review in Vault/ });
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("leaves a request whose item can't be read to the Vault", async () => {
    mocks.requests = [req()];
    mocks.itemThrows = true;
    mount();
    await screen.findByRole("button", { name: /Review in Vault/ });
    expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
  });

  it("leaves a request that billing can reach to the Vault page, where its spend warning is", async () => {
    mocks.requests = [req({ canBill: true })];
    mount();
    await screen.findByRole("button", { name: /Review in Vault/ });
    expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
  });

  it.each([
    ["a harness", { principalType: "harness", principalId: "planner" }],
    ["another agent", { principalType: "agent", principalId: "someone-else" }],
    ["nobody named", undefined],
  ])("leaves a grant to %s, not the agent that asked, to the Vault", async (_label, target) => {
    mocks.itemProjectId = "project-source";
    mocks.requests = [req({ target })];
    mount();
    await screen.findByRole("button", { name: /Review in Vault/ });
    expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
  });

  it("drops its buttons when it expires while open, and says it expired", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.requests = [req({ expiresAt: Date.now() + 5_000 })];
      mount();
      await screen.findByRole("button", { name: /Approve/ });
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
      expect(screen.getByText(/expired/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Review in Vault/ })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows what the Vault answered after Approve", async () => {
    mocks.requests = [req()];
    const { onDecided } = mount();
    fireEvent.click(await screen.findByRole("button", { name: /Approve/ }));
    await screen.findByText("Approved.");
    expect(onDecided).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
  });

  it("a request that expired while open is not reported as approved", async () => {
    mocks.requests = [req()];
    // The server expires it on decide and returns it unchanged (service.decideAccessRequest: status !== pending).
    mocks.decide.mockImplementation(async (id: string) => ({ ...req({ id }), status: "expired" }));
    const { onDecided } = mount();
    fireEvent.click(await screen.findByRole("button", { name: /Approve/ }));
    await act(async () => {});
    await waitFor(() => expect(mocks.decide).toHaveBeenCalled());
    expect(screen.queryByText("Approved.")).toBeNull();
    await screen.findByText(/expired/);
    expect(onDecided).toHaveBeenCalled();
  });
});
