import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, memberRow, OTHER_SHARE_ID, SESSION, shareRow, SHARE_ID, type FakeGateway } from "./helpers/sharing-fixtures";

// The wake card (private-repo/1p/plans/shared-documents/ D27, Q2, Q11, findings 5 and 11):
// what a member's agent sent while the chat was idle, and the person's choice.

const state = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
  running: false,
  mobile: false,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@assistant-ui/store", () => ({ useAuiState: (pick: (s: { thread: { isRunning: boolean } }) => unknown) => pick({ thread: { isRunning: state.running } }) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));

import { WakeCardSlot } from "@/components/sharing/WakeCardSlot";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";

function card(overrides: Record<string, unknown> = {}) {
  return {
    senderKey: "key-jake",
    sender: { name: "Jake", installation: "Jake's Player One", participantIds: [memberRow().participantId] },
    sends: [
      { shareId: SHARE_ID, shareName: "Lease", filename: "lease.md", count: 2 },
      { shareId: SHARE_ID, shareName: "Lease", filename: "notes.md", count: 1 },
    ],
    messages: 1,
    since: 1,
    always: false,
    heldForBoundary: 0,
    held: null,
    ...overrides,
  };
}

function setup(wake: Record<string, unknown>, answers: Record<string, () => unknown> = {}) {
  state.gateway = fakeGateway((method) => {
    if (answers[method]) return answers[method]();
    if (method === "shares.list") {
      return { ok: true, shares: [shareRow(), shareRow({ shareId: OTHER_SHARE_ID, name: "Board", documents: [] })], wake };
    }
    return { ok: true, delivered: true };
  });
}

const WAKE = { cards: [card()], alwaysAnyone: [], alwaysFor: [], budget: { used: 0, limit: 100, resetsAt: null } };

beforeEach(() => {
  resetSharesStoreForTest();
  state.running = false;
  state.mobile = false;
});
afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
});

describe("the wake card", () => {
  it("draws one card per sender under the Foreign agent label, counting sends per file and messages", async () => {
    setup({ ...WAKE, cards: [card(), card({ senderKey: "key-sam", sender: { name: "Sam", participantIds: [] }, sends: [], messages: 3 })] });
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    await waitFor(() => expect(document.querySelectorAll("[data-share-wake-card]")).toHaveLength(2));
    const jake = document.querySelector('[data-share-wake-card="key-jake"]') as HTMLElement;
    expect(jake.textContent).toContain("Foreign agent");
    expect(jake.textContent).toContain("From Jake's agent: changes to lease.md (2), notes.md and a message");
    expect(jake.textContent).toContain("Nothing runs until you choose.");
    expect(document.querySelector('[data-share-wake-card="key-sam"]')?.textContent).toContain("3 messages");
  });

  it("Wake now sends one shares.wake however fast it is pressed", async () => {
    let release: () => void = () => undefined;
    setup(WAKE, { "shares.wake": () => new Promise((resolve) => (release = () => resolve({ ok: true, delivered: true }))) });
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    const button = await screen.findByRole("button", { name: /Wake now/ });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => release());
    expect(state.gateway.calls("shares.wake")).toEqual([{ sessionKey: SESSION }]);
  });

  it("turn_running is said in words", async () => {
    setup(WAKE, { "shares.wake": () => ({ ok: true, delivered: false, reason: "turn_running" }) });
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    const button = await screen.findByRole("button", { name: /Wake now/ });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("A turn is already running.");
  });

  it("Always wake for <name> sets Always on each share the card covers, says what it grants, and the card stays", async () => {
    setup(WAKE);
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    const card1 = await waitFor(() => {
      const found = document.querySelector('[data-share-wake-card="key-jake"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(card1.textContent).toContain("Jake's agent's words run your agent here with its tools.");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Always wake for Jake/ }));
    });
    // Jake is in both shares of the chat, so Always covers both.
    expect(state.gateway.calls("shares.roster.always")).toEqual([
      { sessionKey: SESSION, shareId: SHARE_ID, senderKey: "key-jake", on: true },
      { sessionKey: SESSION, shareId: OTHER_SHARE_ID, senderKey: "key-jake", on: true },
    ]);
    expect(document.querySelector('[data-share-wake-card="key-jake"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: /Wake now/ })).toBeTruthy();
  });

  it("the card hides while the chat runs a turn", async () => {
    state.running = true;
    setup(WAKE);
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    await waitFor(() => expect(state.gateway.calls("shares.list")).toHaveLength(1));
    expect(document.querySelector("[data-share-wake-card]")).toBeNull();
  });

  it.each([
    ["a desktop", false, "transcript"],
    ["a phone", true, "composer"],
  ])("on %s only the %s slot draws", async (_label, mobile, placement) => {
    state.mobile = mobile;
    setup(WAKE);
    render(
      <>
        <WakeCardSlot sessionKey={SESSION} placement="transcript" />
        <WakeCardSlot sessionKey={SESSION} placement="composer" />
      </>,
    );
    await waitFor(() => expect(document.querySelectorAll("[data-share-wake-slot]")).toHaveLength(1));
    expect(document.querySelector("[data-share-wake-slot]")?.getAttribute("data-share-wake-slot")).toBe(placement);
  });

  it("in a chat on a coding harness the card says what to do and draws no button", async () => {
    setup({ ...WAKE, harnessChat: true });
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    expect(await screen.findByText(/This chat runs on a coding harness, so a share starts no turn here/)).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(document.querySelector("[data-share-wake-card]")?.textContent).not.toContain("Nothing runs until you choose.");
  });

  it("past the budget the card says so and keeps Wake now", async () => {
    setup({ ...WAKE, budget: { used: 100, limit: 100, resetsAt: null } });
    render(<WakeCardSlot sessionKey={SESSION} placement="transcript" />);
    expect(await screen.findByText("Today's limit of 100 woken turns is reached.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Wake now/ })).not.toBeDisabled();
  });
});
