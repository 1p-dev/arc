import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

// The share kind of the agent's approval card (planning/shared-documents D7)
// and the prompted-by line on every kind (finding 5): documents drawn by path
// and never by a title the agent chose (finding 13), no Permissions link, the
// link once in a copy box on an approved create, an ask's host as text only
// (finding 29), and what Always grants on an awake card (findings 5, 11).

const mocks = vi.hoisted(() => ({ request: vi.fn(async () => ({ ok: true, payload: { request: {} } })) }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: mocks.request }) }));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const LINK = "https://mai.example/__a2a__/join/AbCdEfGhIjKlMnOpQrSt"; // secret-scan-ok: a made-up token of the right shape

function card(data: Record<string, unknown>) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            event: "requested",
            requestId: "req-9",
            requesterId: "mai",
            targetId: "mai",
            targetName: "Mai",
            question: "Mai asks to share agreement.md by link",
            asked: "share agreement.md by link",
            expiresAtMs: Date.now() + 30 * 60_000,
            ...data,
          },
        }}
        text="ignored"
      />
    </MemoryRouter>,
  );
}

const CREATE = {
  kind: "share",
  action: "create",
  shareKind: "files",
  name: "Lease",
  documents: [{ workspaceId: "ws-1", path: "board/private-strategy.md", workspaceName: "Board", title: "agreement.md" }],
  expiresInDays: 7,
};

describe("the share kind of the approval card", () => {
  it("a create card draws each document's path, basename and directory, with the workspace name, and never a title", () => {
    const { container } = card({ change: CREATE });
    const pick = container.querySelector("[data-share-pick]");
    expect(pick?.textContent).toContain("board/private-strategy.md");
    expect(pick?.textContent).toContain("Board");
    expect(pick?.querySelector(".font-semibold")?.textContent).toBe("private-strategy.md");
    expect(container.querySelector("[data-share-pick]")?.textContent).not.toContain("agreement.md");
  });

  it("a share card has no Permissions link", () => {
    const { container } = card({ change: CREATE });
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  it("an approved create shows the link in a copy box once", () => {
    const { container } = card({ event: "approved", change: CREATE, copy: { kind: "share_link", value: LINK } });
    expect(container.querySelectorAll("[data-share-copy-box]")).toHaveLength(1);
    expect(container.querySelector("code")?.textContent).toBe(LINK);
  });

  it("a requested create shows no copy box even when the data carries one", () => {
    const { container } = card({ change: CREATE, copy: { kind: "share_link", value: LINK } });
    expect(container.querySelector("[data-share-copy-box]")).toBeNull();
  });

  it("an ask card shows linkHost as text and draws no link even when the data carries one", () => {
    const { container } = card({
      change: { kind: "share", action: "ask", linkHost: "legal.example", agentName: "Mai", link: LINK, from: "Jake" },
    });
    expect(container.textContent).toContain("legal.example");
    expect(container.textContent).not.toContain("/__a2a__/join/");
    expect(container.querySelector("a[href*='join']")).toBeNull();
    expect(container.querySelector("[data-share-claimed-sender]")?.textContent).toContain("(their claim)");
  });

  it("an awake card names the share and says what Always grants", () => {
    const { container } = card({
      change: { kind: "share", action: "awake", shareId: "s", shareName: "Lease", sender: { instanceKey: "k", name: "Jake" } },
    });
    expect(container.textContent).toContain("Jake's agent in Lease");
    expect(container.textContent).toContain("Jake's agent's words run your agent here with its tools.");
  });

  it("a wake-limit card says the chat's new daily limit", () => {
    const { container } = card({ change: { kind: "share", action: "wake-limit", dailyWakeLimit: 250 } });
    expect(container.textContent).toContain("Daily wakes: 250");
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  it.each([
    ["a share card", { change: CREATE }],
    ["a mode card", { change: { kind: "mode", mode: "everything" }, question: "Mai asks to let Mai use Everything" }],
  ])("%s with promptedBy names the member under the Foreign agent label above the reason", (_label, data) => {
    const { container } = card({ ...data, reason: "THE REASON", promptedBy: { shareId: "s", participantId: "p", name: "Jake" } });
    const line = container.querySelector("[data-permission-request-prompted-by]");
    expect(line?.textContent).toContain("Foreign agent");
    expect(line?.textContent).toContain("While taking in Jake's agent's words");
    const text = container.textContent ?? "";
    expect(text.indexOf("While taking in")).toBeLessThan(text.indexOf("THE REASON"));
  });

  it("a card without promptedBy draws no such line", () => {
    const { container } = card({ change: CREATE });
    expect(container.querySelector("[data-permission-request-prompted-by]")).toBeNull();
    expect(screen.queryByText("Foreign agent")).toBeNull();
  });
});
