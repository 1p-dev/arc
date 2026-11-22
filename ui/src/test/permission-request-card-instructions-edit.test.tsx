import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// A request to change a shared instruction file (the instructions tool's edit; Frank, 22 Nov 2026): the card shows
// the whole new file, because what it shows is exactly what is written, says Approve and No, and has no Permissions
// link, since it is about a file every agent in scope reads, not an agent's rights. A file that changed since the
// card leaves it open with the runtime's reason. Fixture names only.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const QUESTION =
  "Helper asks to replace ALL-AGENTS.md, which every agent on this site reads on every turn, with the text on this card";
const CONTENT = "# Site rules\n\n- Answer in British English.\n- Never push to main.\n";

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
            requestId: "req-7",
            requesterId: "helper",
            requesterName: "Helper",
            targetId: "helper",
            targetName: "Helper",
            question: QUESTION,
            asked: "replace ALL-AGENTS.md, which every agent on this site reads on every turn, with the text on this card",
            change,
            reason: "You asked every agent to answer in British English",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${QUESTION}. The operator answers on the card.`}
      />
    </MemoryRouter>
  );
}

const edit = { kind: "instructions-edit", scope: "site", content: CONTENT, expectedRevision: "b".repeat(32) };

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

describe("the instructions-edit request card", () => {
  it("shows the whole new file as it will be written, Approve and No, and no Permissions link", () => {
    const { container } = render(card(edit));
    expect(screen.getByText(QUESTION)).toBeTruthy();
    expect(container.querySelector("[data-permission-request-instructions-content]")?.textContent).toBe(CONTENT);
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "No" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /always/i })).toBeNull();
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  // Security review of lane H item 6, M1: a character that would not show is drawn as its code point, so what the
  // operator approves is what is written.
  it("draws a character that would not show as its code point", () => {
    // Built by code point, never typed: a formatter may turn an escape into the character itself.
    const cp = (codePoint: number): string => String.fromCodePoint(codePoint);
    const { container } = render(card({ ...edit, content: `Prefer British spelling.${cp(0x202e)}yebo${cp(0xe0041)}\n` }));
    const chips = [...container.querySelectorAll("[data-permission-request-hidden-character]")].map(
      (chip) => chip.getAttribute("data-permission-request-hidden-character"),
    );
    expect(chips).toEqual(["U+202E", "U+E0041"]);
    expect(container.querySelector("[data-permission-request-instructions-content]")?.textContent).toBe(
      "Prefer British spelling.⟨U+202E⟩yebo⟨U+E0041⟩\n",
    );
  });

  it("says an empty text empties the file, and shows no text box", () => {
    const { container } = render(card({ ...edit, content: "" }));
    expect(container.querySelector("[data-permission-request-instructions-content]")).toBeNull();
    expect(container.querySelector("[data-permission-request-instructions-note]")?.textContent).toMatch(
      /^Approving empties the file, once/,
    );
  });

  it("shows the runtime's reason when the file changed since the card, and stays open", async () => {
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: { message: "Nothing was written: ALL-AGENTS.md changed since this was asked." },
    }));
    render(card(edit));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/^Nothing was written/));
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(JSON.stringify(mocks.request.mock.calls[0])).toContain("approve");
  });
});
