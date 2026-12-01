import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownerBillingModelSetter, ownerBillingStatusLine, parseOwnerBillingView } from "@/lib/ownerBilling";

// An agent asks for Flat rate or Free on a router or custom connection (review-693 fix (a)): the operator's yes, on a
// card with Allow and Not now, saying what it clears and that nothing is written if the billing changes before the
// answer. Accounts then names the agent, and the operator's Allow, on the connection and on each model. Fixture names.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const QUESTION = "Nova asks to set how Fixture Router bills from Pay per use to Flat rate";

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
            requesterId: "main",
            requesterName: "Nova",
            targetId: "main",
            targetName: "Nova",
            question: QUESTION,
            asked: "set how Fixture Router bills from Pay per use to Flat rate",
            change,
            reason: "The router runs on the owner's subscriptions",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${QUESTION}. The operator answers on the card.`}
      />
    </MemoryRouter>
  );
}

const flat = {
  kind: "account-billing",
  profileId: "fixture-router:default",
  provider: "fixture-router",
  label: "Fixture Router",
  mode: "flat_rate",
  before: "pay_per_use",
  digest: "c".repeat(64),
};

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

describe("the account-billing request card", () => {
  it("asks with Allow and Not now, and says what Flat rate clears", () => {
    const { container } = render(card(flat));
    expect(screen.getByText(QUESTION)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
    const note = container.querySelector("[data-permission-request-billing-note]")?.textContent ?? "";
    expect(note).toContain("no approval cards or billing holds");
    expect(note).toContain("Nothing is written if its billing changes before you answer.");
  });

  it("shows the runtime's reason when the billing changed since the card, and stays open", async () => {
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: { message: "Nothing was changed: Fixture Router's billing changed since this was asked. Ask again." },
    }));
    render(card(flat));
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/^Nothing was changed/));
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
  });
});

describe("Accounts names who set it", () => {
  const AT = "2026-11-30T20:00:00.000Z";
  it("on the connection: by you, by an agent confirmed, allowed by you, or cleared by an agent", () => {
    const view = (raw: Record<string, unknown>) =>
      parseOwnerBillingView({ configurable: true, models: {}, ...raw }) as NonNullable<ReturnType<typeof parseOwnerBillingView>>;
    const now = Date.parse(AT) + 60_000;
    expect(ownerBillingStatusLine(view({ default: { mode: "flat_rate", by: "agent", at: AT, session: "s", allowedBy: "operator" } }), now)).toMatch(
      /^Set to Flat rate by an agent, allowed by you/,
    );
    expect(ownerBillingStatusLine(view({ default: { mode: "pay_per_use", by: "agent", at: AT, session: "s" } }), now)).toMatch(
      /^Set to Pay per use by an agent, confirmed/,
    );
    expect(ownerBillingStatusLine(view({ cleared: { by: "agent", at: AT, session: "s" } }), now)).toBe(
      "Not set (treated as Pay per use) · cleared by an agent, confirmed",
    );
  });

  it("on each model, with the agent's why on hover", () => {
    expect(ownerBillingModelSetter({ mode: "free", by: "operator", at: AT })).toEqual({ text: "Set by you" });
    expect(
      ownerBillingModelSetter({ mode: "free", by: "agent", at: AT, session: "s", reason: "free tier", allowedBy: "operator" }),
    ).toEqual({ text: "Set by an agent, allowed by you", title: "free tier" });
  });
});
