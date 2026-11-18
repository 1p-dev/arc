import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";

// A request to delete chats for good from the Trash (the trash tool's purge): the runtime's question names the scope
// and the exact count, the card says Delete and No, and there is no Permissions link, since it is about the Trash,
// not an agent's rights. A Delete that takes longer than the browser waits says it is still working, not that it
// failed. Fixture names only.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const QUESTION =
  "Helper asks to permanently delete 12 chats in the Trash of the project Scratch, which cannot be undone";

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
            asked: "permanently delete 12 chats in the Trash of the project Scratch",
            change,
            reason: "You asked to empty the Scratch project's Trash",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${QUESTION}. The operator answers on the card.`}
      />
    </MemoryRouter>
  );
}

const purge = {
  kind: "trash-purge",
  scope: "project",
  projectId: "project-scratch",
  projectName: "Scratch",
  count: 12,
  digest: "a".repeat(64),
};

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

describe("the trash-purge request card", () => {
  it("names the scope and the count, says Delete and No, and has no Permissions link", () => {
    const { container } = render(card(purge));
    expect(screen.getByText(QUESTION)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "No" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
    expect(container.querySelector("[data-permission-request-trash-note]")?.textContent).toBe(
      "Nothing is deleted if the Trash changes before you answer.",
    );
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  it("approves on Delete, and says it is still working when the answer outlasts the browser's wait", async () => {
    mocks.request.mockImplementation(async () => {
      throw new GatewayRequestError("Request permission.request.resolve timed out", "timeout");
    });
    render(card(purge));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Still working on it. This card updates when it is done; answer again in a moment to see how it went."));
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("approve");
  });

  it("shows the runtime's refusal when the Trash changed since the card, and stays open", async () => {
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: { message: "Nothing was deleted: the Trash changed since this was asked. Ask again." },
    }));
    render(card(purge));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/^Nothing was deleted/));
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });
});
