import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// A permission request's card (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
// section 9): an agent asks for more access, for itself or another agent, and
// the operator answers Approve or No. Drawn like the approval card: small, the
// question, the change, two buttons and the link to the agent's Permissions
// tab; one line once answered.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown; error?: { message?: string } }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const WINDOW_MS = 30 * 60 * 1000;

// A use_for card for the router's account, as Mai raised it on mai (A-1201).
const PLACE_CARD = {
  event: "requested",
  expiresAtMs: Date.now() + 30 * 60 * 1000,
  question: "Nova asks to use cliproxy for Chat",
  change: {
    kind: "account-place",
    provider: "cliproxy",
    label: "cliproxy",
    routingKind: "chat",
    routingKinds: ["chat"],
    phrase: "pay_per_use",
    costs: [],
    stayOff: [],
  },
};

function card(data: Record<string, unknown>) {
  return (
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            requestId: "req-1",
            requesterId: "main",
            requesterName: "Nova",
            targetId: "helper",
            targetName: "Helper",
            question: "Nova asks to let Helper use Everything",
            asked: "let Helper use Everything",
            change: { kind: "mode", mode: "everything" },
            reason: "Helper builds the site and keeps being asked about npm",
            ...data,
          },
        }}
        text="Nova asks to let Helper use Everything. The operator answers on the card."
      />
    </MemoryRouter>
  );
}

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
  vi.useRealTimers();
});

describe("the permission request card", () => {
  it("sets what approving also switches on under the question, in ordinary weight", () => {
    const asks = "Nova asks to let Arc use GPT-6 by itself for chat, although it is used only when picked";
    const also = "This also switches the account on for chat. Arc may then use the account's other models for chat too";
    render(
      card({
        event: "requested",
        question: `${asks}. ${also}`,
        change: { kind: "model-allow", routingKind: "chat", provider: "openai", rowKey: "openai/gpt-6", label: "GPT-6" },
      }),
    );
    expect(screen.getByText(asks)).toHaveClass("font-medium");
    expect(screen.getByText(`${also}.`)).not.toHaveClass("font-medium");
  });

  it("asks the question, says why, shows the mode asked for and links to the Permissions tab", () => {
    render(card({ event: "requested", expiresAtMs: Date.now() + WINDOW_MS }));

    expect(screen.getByText("Nova asks to let Helper use Everything")).toBeTruthy();
    expect(screen.getByText("Helper builds the site and keeps being asked about npm")).toBeTruthy();
    expect(document.querySelector('[data-permission-mode="everything"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /No/ })).toBeTruthy();
    const link = screen.getByRole("link", { name: /Change what Helper can run/ });
    expect(link.getAttribute("href")).toBe("/agents/helper/settings/permissions");
  });

  it("lists the tools a tools request adds and takes away", () => {
    render(
      card({
        event: "requested",
        expiresAtMs: Date.now() + WINDOW_MS,
        question: "Nova asks to let Helper use web_fetch, and stop using browser",
        change: { kind: "tools", allow: ["web_fetch"], deny: ["browser"] },
      }),
    );

    expect(document.querySelector('[data-permission-request-allow="web_fetch"]')).not.toBeNull();
    expect(document.querySelector('[data-permission-request-deny="browser"]')).not.toBeNull();
  });

  it("says what an agent loses and keeps when its type would change", () => {
    render(
      card({
        event: "requested",
        expiresAtMs: Date.now() + WINDOW_MS,
        question: "Nova asks to make Helper a coding agent",
        change: { kind: "tools", profile: "coding", allow: [], deny: [] },
      }),
    );

    const detail = document.querySelector('[data-permission-request-agent-type="coding"]');
    expect(detail?.textContent).toContain("It loses: Cards, panels");
    expect(detail?.textContent).toContain("It keeps: Its role, memory, files and chats");
    expect(detail?.textContent).toContain("tools or skills you added or denied yourself");
    expect(detail?.textContent).not.toContain("give back a tool");
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
  });

  it("answers through the gateway and collapses to one line", async () => {
    render(card({ event: "requested", expiresAtMs: Date.now() + WINDOW_MS }));

    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));

    await waitFor(() => expect(screen.getByText(/Approved:/)).toBeTruthy());
    expect(mocks.request).toHaveBeenCalledWith("permission.request.resolve", { id: "req-1", decision: "approve" });
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("says why an approval could not be applied, and stays open", async () => {
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: { message: "Helper has a custom restricted tool policy. Change it on its Tools tab." },
    }));
    render(card({ event: "requested", expiresAtMs: Date.now() + WINDOW_MS }));

    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("custom restricted tool policy"));
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
  });

  // A-1201 (Frank on mai, 1 Dec 23:02): a use_for card raised before the account's billing changed. Allow was refused
  // as stale in an 11px line under a live-looking Allow, which read as a dead button. The card now drops Allow and
  // says why where the buttons are; Not now still closes it.
  it("says plainly that billing changed when Allow is refused as stale, and drops Allow", async () => {
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: {
        message: "Nothing was changed: cliproxy's billing changed since this was asked. Tell the agent to ask again.",
        details: { reason: "terms_changed", what: "billing" },
      },
    }));
    const view = render(card(PLACE_CARD));

    fireEvent.click(screen.getByRole("button", { name: /Allow/ }));

    await waitFor(() =>
      expect(document.querySelector("[data-permission-request-stale]")?.textContent).toBe(
        "Billing changed since this was asked. Tell the agent to ask again.",
      ),
    );
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Not now/ })).toBeTruthy();

    // Review-801 P3-2: drawn again with the same entry (a transcript refresh), the card stays stale.
    view.rerender(card(PLACE_CARD));
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
    expect(document.querySelector("[data-permission-request-stale]")).not.toBeNull();

    // Not now still answers the request, and the card closes to one line.
    mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
    fireEvent.click(screen.getByRole("button", { name: /Not now/ }));
    await waitFor(() => expect(screen.getByText(/No:/)).toBeTruthy());
    expect(mocks.request).toHaveBeenLastCalledWith("permission.request.resolve", { id: "req-1", decision: "deny" });
  });

  // Review-801 P3-1: a card refused because the account no longer serves a use it asked for says so in the runtime's
  // words, never "Billing changed".
  it("says what changed in the runtime's words when the refusal is not about billing", async () => {
    const said = "Nothing was changed: what cliproxy can be used for changed since this was asked. Tell the agent to ask again.";
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: { message: said, details: { reason: "terms_changed", what: "uses" } },
    }));
    render(card(PLACE_CARD));

    fireEvent.click(screen.getByRole("button", { name: /Allow/ }));

    await waitFor(() => expect(document.querySelector("[data-permission-request-stale]")?.textContent).toBe(said));
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
  });

  // Review-801 P2-1: an account-billing card whose setting changed since it was raised drops Allow the same way.
  it("drops Allow on a stale account-billing card too", async () => {
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: {
        message: "Nothing was changed: CLIProxyAPI's billing changed since this was asked. Ask again.",
        details: { reason: "terms_changed", what: "billing" },
      },
    }));
    render(
      card({
        event: "requested",
        expiresAtMs: Date.now() + WINDOW_MS,
        question: "Nova asks to set how CLIProxyAPI bills from Pay per use to Flat rate",
        change: {
          kind: "account-billing",
          profileId: "cliproxy:default",
          provider: "cliproxy",
          label: "CLIProxyAPI",
          mode: "flat_rate",
          before: "pay_per_use",
          digest: "c".repeat(64),
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Allow/ }));

    await waitFor(() =>
      expect(document.querySelector("[data-permission-request-stale]")?.textContent).toBe(
        "Billing changed since this was asked. Tell the agent to ask again.",
      ),
    );
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
  });

  it("reads the answer off the entry after a reload", () => {
    const { unmount } = render(card({ event: "approved" }));
    expect(screen.getByText(/Approved:/)).toBeTruthy();
    expect(screen.getByText(/let Helper use Everything/)).toBeTruthy();
    unmount();

    render(card({ event: "denied" }));
    expect(screen.getByText(/No:/)).toBeTruthy();
  });

  it("says nobody answered once the window has passed", () => {
    vi.useFakeTimers();
    render(card({ event: "requested", expiresAtMs: Date.now() + 1_000 }));
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1_001);
    });

    expect(screen.getByText(/Nobody answered:/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });
});
