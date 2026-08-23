import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decide: vi.fn(async () => ({})),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({}),
}));

vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({ decideAccessRequest: mocks.decide }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const pendingData = (overrides: Record<string, unknown> = {}) => ({
  source: "vault-approval",
  event: "requested",
  requestId: "req-9",
  itemName: "Billing API key",
  itemKind: "api-key",
  requesterLabel: "worker-a in project-a",
  recipientLabel: "worker-a in project-a",
  actions: ["discover", "use"],
  effect: "allow",
  reason: "call the billing API",
  reviewPath: "/manage/vault?request=req-9",
  expiresAtMs: Date.now() + 60_000,
  ...overrides,
});

const renderCard = (data: Record<string, unknown>, severity: "info" | "warn" = "warn") =>
  render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{ type: "vault-approval", severity, data }}
        text="Model-facing approval instructions"
      />
    </MemoryRouter>,
  );

describe("SystemNoticeCard vault approval", () => {
  it("approves inline and shows the scope it is approving", async () => {
    mocks.decide.mockClear();
    renderCard(pendingData());

    expect(screen.getByText("Vault access needs approval")).toBeInTheDocument();
    // The scope sits above the buttons on purpose: the operator approves what
    // they can see, which is what earned the inline decision in the first place.
    expect(screen.getByText("Billing API key")).toBeInTheDocument();
    expect(screen.getByText("discover, use")).toBeInTheDocument();
    expect(screen.getByText("call the billing API")).toBeInTheDocument();
    // Model-facing entry text never reaches the card.
    expect(screen.queryByText("Model-facing approval instructions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(mocks.decide).toHaveBeenCalledWith("req-9", "approve");
    });
    expect(screen.getByText("Vault access approved")).toBeInTheDocument();
  });

  it("denies inline", async () => {
    mocks.decide.mockClear();
    renderCard(pendingData());

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(mocks.decide).toHaveBeenCalledWith("req-9", "deny");
    });
    expect(screen.getByText("Vault access not approved")).toBeInTheDocument();
  });

  it("keeps a block request in the full Vault surface", () => {
    // Revocation is not a compact-button decision.
    renderCard(pendingData({ effect: "deny" }));

    expect(screen.getByText("Vault block needs review")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review in Vault" })).toHaveAttribute(
      "href",
      "/manage/vault?request=req-9",
    );
  });

  it("keeps a browser-site request in the full Vault surface", () => {
    // Its scope is a wildcard pattern list, which does not fit in a card.
    renderCard(pendingData({ itemKind: "browser-site" }));

    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review in Vault" })).toBeInTheDocument();
  });

  it("renders a decision that arrived from the Vault page", () => {
    renderCard(
      pendingData({ event: "resolved", decision: "approve", expiresAtMs: undefined }),
      "info",
    );

    expect(screen.getByText("Vault access approved")).toBeInTheDocument();
    expect(screen.getByText("The agent was resumed.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });
});
