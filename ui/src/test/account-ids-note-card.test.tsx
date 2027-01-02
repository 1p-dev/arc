import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

// A sandboxed agent's failure card shows accounts by an id. One line beside the id says why, and links to the page
// with the names.

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: [] }),
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({}),
  useChatModelSendRef: () => ({ current: vi.fn() }),
  useChatModelSessionKeyRef: () => ({ current: null }),
}));

const MESSAGE = "anthropic/claude-opus-5 hit its usage limit.";

const FACTS = {
  accounts: [{ name: "anthropic:acct-1a2b3c4d5e", provider: "Anthropic", product: "Claude", reason: "usage_limit" }],
  mayHaveActed: false,
  ownMessage: true,
};

function renderCard(accountIdsShown?: string, noAnswer?: unknown) {
  const { container } = render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "rate-limit",
          severity: "warn",
          data: {
            modelFailure: {
              reason: "rate_limit",
              provider: "anthropic",
              title: "Usage limit reached",
              message: MESSAGE,
              action: { label: "Review model routing", path: "/admin/models" },
              attempts: [
                { provider: "anthropic", model: "claude-opus-5", error: "Every account is resting.", reason: "rate_limit" },
              ],
              availableProviders: [],
              ...(accountIdsShown ? { accountIdsShown } : {}),
              ...(noAnswer ? { noAnswer } : {}),
            },
          },
        }}
        text={`⚠️ Usage limit reached. ${MESSAGE}`}
      />
    </MemoryRouter>,
  );
  return Array.from(container.querySelectorAll<HTMLElement>("[data-account-ids-note]"));
}

describe("the line that explains account ids on a failure card", () => {
  it("stands under the lines that name accounts by an id, once, and links to the accounts page", () => {
    const notes = renderCard("message", FACTS);

    expect(notes).toHaveLength(1);
    expect(notes[0].textContent).toBe(
      "This card shows account ids instead of names because this agent is sandboxed. Your accounts' names and status are in Accounts & Pools.",
    );
    expect(notes[0].previousElementSibling).toHaveTextContent("anthropic:acct-1a2b3c4d5e: usage limit reached.");
    expect(screen.getByRole("link", { name: "Accounts & Pools" })).toHaveAttribute("href", "/admin/accounts");
  });

  it.each(["message", "details"])("stands in Details on an older card, its link out of reach until it is open: %s", (place) => {
    const notes = renderCard(place);

    expect(notes).toHaveLength(1);
    expect(notes[0].closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
    const link = notes[0].querySelector("a");
    expect(link).toHaveAttribute("tabindex", "-1");

    fireEvent.click(screen.getByRole("button", { name: "Details" }));

    expect(link).not.toHaveAttribute("tabindex");
  });

  it("is absent when the failure shows no id, or names a place the card does not know", () => {
    expect(renderCard()).toHaveLength(0);
    expect(renderCard("elsewhere")).toHaveLength(0);
  });
});
