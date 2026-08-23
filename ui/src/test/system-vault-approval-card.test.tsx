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

/** The title is split across bold/plain spans, so read it as one string. */
const headline = (): string =>
  document.querySelector("[data-vault-approval-headline]")?.textContent ?? "";

/** The bold segments a person scans for: status word, agent, item. */
const boldParts = (): string[] =>
  [...document.querySelectorAll("[data-vault-approval-headline] .font-semibold")].map(
    (n) => n.textContent ?? "",
  );

/** The shape written by gateways before structured ids existed. */
const legacyPending = (overrides: Record<string, unknown> = {}) => ({
  source: "vault-approval",
  event: "requested",
  requestId: "req-9",
  itemName: "Billing API key",
  itemKind: "api-key",
  requesterLabel: "worker-a in 8d8dba04-3d86-4c85-82cd-c29f776b8f51",
  recipientLabel: "worker-a in 8d8dba04-3d86-4c85-82cd-c29f776b8f51",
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
  it("asks the question in one line and keeps the rest in Details", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-headline" }));

    expect(headline()).toBe("worker-a needs approval for call the billing API");
    // Only the name is emphasised; the prose around it is not.
    expect(boldParts()).toEqual(["worker-a"]);
    expect(screen.getByText("Requests discover, use on Billing API key")).toBeInTheDocument();
    // A raw project id never belongs in the headline of a permission prompt.
    expect(headline()).not.toContain("8d8dba04");
    // Model-facing entry text never reaches the card.
    expect(screen.queryByText("Model-facing approval instructions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Details/ }));
    expect(screen.getByText("Billing API key (api-key)")).toBeInTheDocument();
    expect(screen.getByText("8d8dba04-3d86-4c85-82cd-c29f776b8f51")).toBeInTheDocument();
  });

  it("falls back to the item when a request carries no reason", () => {
    renderCard(legacyPending({ requestId: "req-noreason", reason: undefined }));
    expect(headline()).toBe("worker-a needs approval to use Billing API key");
  });

  it("reads structured ids when the gateway sends them", () => {
    renderCard(
      legacyPending({
        requestId: "req-structured",
        requesterId: "packer",
        requesterProjectId: "proj-1",
        recipientId: "packer",
        recipientProjectId: "proj-1",
        requesterLabel: undefined,
        recipientLabel: undefined,
      }),
    );
    expect(headline()).toBe("packer needs approval for call the billing API");
  });

  it("approves inline", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-approve" }));

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(mocks.decide).toHaveBeenCalledWith("req-approve", "approve");
    });
    expect(headline()).toBe("Approved: worker-a can discover, use Billing API key");
    expect(boldParts()).toEqual(["Approved:", "worker-a", "Billing API key"]);
    expect(screen.getByText("The agent was resumed.")).toBeInTheDocument();
  });

  it("denies inline", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-deny" }));

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(mocks.decide).toHaveBeenCalledWith("req-deny", "deny");
    });
    expect(headline()).toBe("Denied: worker-a cannot use Billing API key");
  });

  it("keeps a block request in the full Vault surface", () => {
    // Revocation is not a compact-button decision.
    renderCard(legacyPending({ requestId: "req-block", effect: "deny" }));

    expect(headline()).toBe("worker-a wants worker-a blocked from Billing API key");
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review in Vault" })).toHaveAttribute(
      "href",
      "/manage/vault?request=req-9",
    );
  });

  it("keeps a browser-site request in the full Vault surface", () => {
    // Its scope is a wildcard pattern list, which does not fit in a card.
    renderCard(legacyPending({ requestId: "req-site", itemKind: "browser-site" }));

    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review in Vault" })).toBeInTheDocument();
  });

  it("renders a decision that arrived from the Vault page", () => {
    renderCard(
      legacyPending({
        requestId: "req-remote",
        event: "resolved",
        decision: "approve",
        expiresAtMs: undefined,
      }),
      "info",
    );

    expect(headline()).toBe("Approved: worker-a can discover, use Billing API key");
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });
});
