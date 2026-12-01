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
        message: "Nothing was changed: cliproxy's billing changed since this was asked. Ask again.",
        details: { reason: "terms_changed" },
      },
    }));
    render(
      card({
        event: "requested",
        expiresAtMs: Date.now() + WINDOW_MS,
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
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Allow/ }));

    await waitFor(() =>
      expect(document.querySelector("[data-permission-request-stale]")?.textContent).toBe(
        "Billing changed since this was asked. Ask again.",
      ),
    );
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Not now/ })).toBeTruthy();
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
