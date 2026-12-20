import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// An agent's ask to use an account pool outside its project's allowed pools (the assign_pool tool raises it): the card
// shows the same payer facts block the operator's own cross-payer dialog shows, then Approve and No, and no Permissions
// link: it is about whose accounts pay, not about what the agent may run. Fixture names only.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const QUESTION =
  "Helper asks to use account pool G1 (paid by G1 (g1)), which is outside project Example Org's allowed pools, covering this task and its children";

function card(change: Record<string, unknown>) {
  return (
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            event: "requested",
            requestId: "req-9",
            requesterId: "helper",
            requesterName: "Helper",
            targetId: "helper",
            targetName: "Helper",
            question: QUESTION,
            asked: "use account pool G1",
            change,
            reason: "The audit needs the G1 account",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${QUESTION}. The operator answers on the card.`}
      />
    </MemoryRouter>
  );
}

const session = {
  kind: "pool-assign",
  poolId: "g1",
  poolName: "G1",
  payerSummary: "G1 (g1)",
  targetKind: "session",
  targetId: "agent:helper:aa:1",
  coversChildren: true,
  projectId: "p1",
  projectName: "Example Org",
};

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

describe("the pool-assign request card", () => {
  it("draws the pool, who pays and what an approval covers in the shared facts block", () => {
    const { container } = render(card(session));
    expect(screen.getByText(QUESTION)).toBeTruthy();
    const facts = container.querySelector("[data-pool-payer-facts]")!;
    expect(facts.querySelector('[data-pool-fact="pool"]')?.textContent).toBe("G1");
    expect(facts.querySelector('[data-pool-fact="payer"]')?.textContent).toBe("G1 (g1)");
    // The same words the operator's own dialog uses for the same scope.
    expect(facts.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe("This chat and helpers it starts");
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "No" })).toBeTruthy();
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  it("names what a project's earlier allowed pools were, by the names the ask carried", () => {
    const { container } = render(
      card({
        ...session,
        targetKind: "project",
        targetId: "p1",
        coversChildren: false,
        previousAllowedPools: ["default"],
        allowedPoolNames: { default: "Default Pool" },
      }),
    );
    const facts = container.querySelector("[data-pool-payer-facts]")!;
    expect(facts.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    expect(facts.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe("Project Example Org");
  });

  it("an agent's scope reads as the agent and its tasks", () => {
    const { container } = render(card({ ...session, targetKind: "agent", targetId: "helper" }));
    expect(container.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe("Agent helper and its tasks");
  });

  it("renders a spawn pool-assign card saying it covers the new teammate and its children while this chat stays as it is", () => {
    const { container } = render(
      card({
        ...session,
        poolId: "codex-pool",
        poolName: "Codex Pool",
        payerSummary: "Codex Pool (codex-pool)",
        targetKind: "spawn",
        targetId: "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7",
        coversChildren: true,
      }),
    );
    expect(container.querySelector('[data-pool-fact="pool"]')?.textContent).toBe("Codex Pool");
    expect(container.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "The new teammate and its children (this chat stays as it is)",
    );

    const { container: singleContainer } = render(
      card({
        ...session,
        poolId: "codex-pool",
        poolName: "Codex Pool",
        payerSummary: "Codex Pool (codex-pool)",
        targetKind: "spawn",
        targetId: "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7",
        coversChildren: false,
      }),
    );
    expect(singleContainer.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "The new teammate only (this chat stays as it is)",
    );
  });

  it("renders a pool placement card with the pool name and target placement", () => {
    const { container } = render(
      card({
        ...session,
        targetKind: "placement",
        targetId: "g1",
        placement: "fill",
      }),
    );
    expect(container.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "Account placement for G1: Fill (use order first)",
    );
  });

  it("renders a placement-stop card in plain words: use accounts until N% is left (default 3%)", () => {
    const stop = {
      kind: "pool-assign",
      poolId: "default",
      poolName: "Every account pool",
      payerSummary: "each account's own payer, as now",
      targetKind: "placement-stop",
      targetId: "install",
      coversChildren: true,
    };
    const { container } = render(card({ ...stop, stopPercentLeft: 0 }));
    expect(container.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "Use accounts until 0% is left (default 3%)",
    );
    const cleared = render(card({ ...stop, stopPercentLeft: null }));
    expect(cleared.container.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "Use accounts until 3% is left (default 3%)",
    );
    // A value the runtime would never send draws the plain card, not a made-up stop.
    const bad = render(card({ ...stop, stopPercentLeft: 80 }));
    expect(bad.container.querySelector("[data-pool-payer-facts]")).toBeNull();
  });

  it("falls back to a plain unreadable card without Approve or a Permissions link when the ask is missing what the facts need", () => {
    const { container } = render(card({ kind: "pool-assign", poolId: "g1" }));
    expect(container.querySelector("[data-pool-payer-facts]")).toBeNull();
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
    expect(screen.getByText("Arc can't read this request.")).toBeTruthy();
    expect(screen.getByText(/Helper/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "No" })).toBeTruthy();
  });

  it("approves the request when Approve is pressed", async () => {
    render(card(session));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("req-9");
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("approve");
  });
});
