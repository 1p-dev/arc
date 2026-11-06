import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, memberRow, OTHER_SHARE_ID, SAM_PID, SESSION, shareRow, SHARE_ID, type FakeGateway } from "./helpers/sharing-fixtures";

// The share members in the chat's faces row (private-repo/1p/plans/shared-documents/ D25,
// D26, findings 5 and 11): faces in the share colour, a popup and never a chat,
// and the one thing to press there, Always for that sender on that share.

const state = vi.hoisted(() => ({ gateway: null as unknown as FakeGateway }));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/hooks/useSessionTeam", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useSessionTeam")>()),
  useSessionTeam: () => ({ team: null, loading: false, invalidate: () => {} }),
}));

import { AgentSlider } from "@/components/chat/AgentSlider";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function setup(shares: Array<Record<string, unknown>>, alwaysFor: Array<{ shareId: string; senderKey: string }> = []) {
  state.gateway = fakeGateway((method) =>
    method === "shares.list"
      ? { ok: true, shares, wake: { cards: [], alwaysAnyone: [], alwaysFor, budget: { used: 0, limit: 100, resetsAt: null } } }
      : { ok: true },
  );
  render(
    <MemoryRouter initialEntries={["/chat/here"]}>
      <AgentSlider sessionKey={SESSION} />
      <Location />
    </MemoryRouter>,
  );
}

async function face(participantId = memberRow().participantId as string): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>(`[data-share-face="${participantId}"]`);
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
}

function popupShown(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>("[data-share-face-popup]");
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
}

beforeEach(() => {
  resetSharesStoreForTest();
  vi.stubGlobal("PointerEvent", MouseEvent);
});
afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
  vi.unstubAllGlobals();
});

describe("the roster faces", () => {
  it("a chat with a roster and no team still shows the row, with the share colour and the foreign-agent cue", async () => {
    setup([shareRow()]);
    const jake = await face();
    expect(jake.className).toContain("border-[hsl(var(--share))]");
    expect(jake.textContent).toContain("foreign agent, in a share");
    // This instance is not drawn as a face of its own.
    expect(document.querySelectorAll("[data-share-face]")).toHaveLength(1);
  });

  it("a running member wears the share-coloured ring and says working", async () => {
    setup([shareRow({ members: [memberRow({ presence: "running" })] })]);
    const jake = await face();
    expect(jake.querySelector(".avatar-activity-ring.avatar-activity-ring-share")).not.toBeNull();
    expect(jake.textContent).toContain("working");
  });

  it("a face's click opens its popup and never a chat", async () => {
    setup([shareRow()]);
    const jake = await face();
    fireEvent.click(jake.closest("button") as HTMLElement);
    const popup = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-share-face-popup]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(popup.textContent).toContain("Jake, on Jake's Player One");
    expect(popup.textContent).toContain("Foreign agent");
    expect(popup.textContent).toContain("When on, Jake's agent's words run your agent here with its tools.");
    expect(within(popup).getByRole("switch", { name: "Jake wakes this chat" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("location").textContent).toBe("/chat/here");
  });

  it("the Wakes this chat switch, turned off, clears Always for that sender on that share", async () => {
    setup([shareRow()], [{ shareId: SHARE_ID, senderKey: "key-jake" }]);
    fireEvent.click((await face()).closest("button") as HTMLElement);
    const popup = await popupShown();
    const wakes = within(popup).getByRole("switch", { name: "Jake wakes this chat" });
    expect(wakes).toHaveAttribute("aria-checked", "true");
    await act(async () => {
      fireEvent.click(wakes);
    });
    expect(state.gateway.calls("shares.roster.always")).toEqual([{ sessionKey: SESSION, shareId: SHARE_ID, senderKey: "key-jake", on: false }]);
  });

  it("the owner is marked from the field, never from a name", async () => {
    setup([
      shareRow({
        role: "member",
        members: [
          memberRow({ displayName: "Felix (owner)", isOwner: false }),
          memberRow({ participantId: SAM_PID, senderKey: "key-sam", displayName: "Sam", isOwner: true }),
        ],
      }),
    ]);
    fireEvent.click((await face()).closest("button") as HTMLElement);
    let popup = await popupShown();
    expect(within(popup).queryByText("Owner")).toBeNull();
    cleanup();
    setup([shareRow({ role: "member", members: [memberRow({ participantId: SAM_PID, displayName: "Sam", isOwner: true })] })]);
    fireEvent.click((await face(SAM_PID)).closest("button") as HTMLElement);
    popup = await popupShown();
    expect(within(popup).getByText("Owner")).toBeTruthy();
  });

  it("with two shares the popup names the share", async () => {
    setup([shareRow(), shareRow({ shareId: OTHER_SHARE_ID, name: "Board", members: [memberRow({ participantId: SAM_PID, displayName: "Sam" })] })]);
    fireEvent.click((await face(SAM_PID)).closest("button") as HTMLElement);
    const popup = await popupShown();
    expect(popup.textContent).toContain("In Board");
  });

  it.each([
    "https://attacker.example/x.png",
    "//evil/x",
    "javascript:alert(1)",
    "data:image/svg+xml,<svg/>",
    "/\\evil",
  ])("an avatar url %s never becomes an image source", async (avatarUrl) => {
    setup([shareRow({ members: [memberRow({ avatarUrl })] })]);
    const jake = await face();
    const src = jake.querySelector("img")?.getAttribute("src") ?? "";
    expect(src).not.toContain("attacker");
    expect(src).not.toContain("evil");
    expect(src.startsWith("javascript:")).toBe(false);
    expect(src.startsWith("data:image/svg+xml,<svg")).toBe(false);
  });

  it("a served avatar path is drawn", async () => {
    setup([shareRow({ members: [memberRow({ avatarUrl: "/__avatars__/share/jake.png" })] })]);
    const jake = await face();
    expect(jake.querySelector("img")?.getAttribute("src")).toContain("/__avatars__/share/jake.png");
  });
});
