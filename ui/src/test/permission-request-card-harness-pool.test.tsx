import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// A request to put an account that bills in a coding harness's list (the harness_pools tool raises it): the card shows
// the provider's logo, the account with how it bills and who bills, then Allow and Not now, and no
// Permissions link: it is about the instance. It used to fall back to the generic question with Approve and No.
// Fixture names only.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const QUESTION =
  "Helper asks to add the account Work key, which bills per use, to Codex's accounts, so that Codex can use it by itself in chats paid by a pool that has it";

function card(change: Record<string, unknown>, event = "requested") {
  return (
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            event,
            requestId: "req-7",
            requesterId: "helper",
            requesterName: "Helper",
            targetId: "helper",
            targetName: "Helper",
            question: QUESTION,
            asked: "add the account Work key to Codex's accounts",
            change,
            reason: "You asked for Codex to use the work key",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${QUESTION}. The operator answers on the card.`}
      />
    </MemoryRouter>
  );
}

const pool = {
  kind: "harness-pool",
  harness: "codex",
  harnessLabel: "Codex",
  profileId: "openai:work-key",
  provider: "openai",
  label: "Work key",
  phrase: "pay_per_use",
};

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

describe("the harness-pool request card", () => {
  it("draws the account, how it bills and who bills, with Allow and Not now, not the generic Approve and No", () => {
    const { container } = render(card(pool));
    expect(screen.getByText(QUESTION)).toBeTruthy();
    expect(container.querySelector("[data-harness-pool-terms]")).toBeTruthy();
    expect(container.querySelector("[data-harness-pool-account]")?.textContent).toContain("Work key");
    expect(screen.getByText("Pay per use")).toHaveAttribute("data-billing", "pay_per_use");
    expect(container.querySelector("[data-harness-pool-place]")).toBeNull();
    expect(screen.getByText(/OpenAI bills for this, and each use is charged to you\./)).toBeTruthy();
    expect(screen.getByText(/You can ask an agent to take it out of Codex's accounts at any time\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^no$/i })).toBeNull();
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  it("approves the request when Allow is pressed", async () => {
    render(card(pool));
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("req-7");
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("approve");
  });

  it("says no when Not now is pressed, and changes nothing else", async () => {
    render(card(pool));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("req-7");
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("deny");
    expect(JSON.stringify(mocks.request.mock.calls[0])).not.toContain("approve");
  });

  it("falls back to the plain question when the change cannot be read, rather than drawing half a card", () => {
    const { container } = render(card({ ...pool, label: "" }));
    expect(screen.getByText(QUESTION)).toBeTruthy();
    expect(container.querySelector("[data-harness-pool-terms]")).toBeNull();
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("names <Service> via CLIProxyAPI as biller for a billable virtual via account", () => {
    const { container } = render(
      card({
        ...pool,
        profileId: "openai-codex:via:cliproxy:a6",
        provider: "openai-codex",
        label: "SENT",
        routerLabel: "CLIProxyAPI",
      }),
    );
    expect(container.querySelector("[data-harness-pool-billing]")?.textContent).toMatch(
      /ChatGPT via CLIProxyAPI bills for this, and each use is charged to you\./,
    );
  });

  it("still resolves <Service> via CLIProxyAPI for legacy transcript cards carrying provider cliproxy + routerType", () => {
    const { container } = render(
      card({
        ...pool,
        profileId: "cliproxy:a6",
        provider: "cliproxy",
        label: "SENT",
        routerType: "codex",
        routerLabel: "CLIProxyAPI",
      }),
    );
    expect(container.querySelector("[data-harness-pool-billing]")?.textContent).toMatch(
      /ChatGPT via CLIProxyAPI bills for this, and each use is charged to you\./,
    );
  });

  it("shows the beyond-plan billing line and agent-removal wording for a Plan, can cost extra account", () => {
    const { container } = render(
      card({
        ...pool,
        profileId: "anthropic:work-plan",
        provider: "anthropic",
        label: "Work Claude",
        phrase: "plan_can_cost_extra",
        accountForm: "account",
        position: 0,
      }),
    );
    expect(container.querySelector("[data-harness-pool-place]")).toBeNull();
    expect(container.querySelector("[data-harness-pool-billing]")?.textContent).toBe(
      "Claude can charge extra beyond your plan. " +
        "You can ask an agent to take it out of Codex's accounts at any time. " +
        "A chat paid by an account pool can still use it while it is in that pool. " +
        "To stop it everywhere in Arc, turn off Use in Arc for it in Accounts & Pools. " +
        "What is already charged stays charged.",
    );
  });
});
