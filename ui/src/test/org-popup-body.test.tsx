/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrgPopupBody from "@/components/org-popup/OrgPopupBody";
import { InboxSourcesContext, type InboxSourcesValue } from "@/components/inbox-unified/inbox-sources-context";
import { inboxBadgeOf } from "@/components/inbox-unified/inbox-badge";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import type { OrgJournalEntry, OrgSession } from "@/components/org-popup/org-types";
import { GatewayContext } from "@/gateway/store";
import { ADA, DIVISIONS, ENTRIES, HAWK, LUMI, MAI, MIN, NOW, SESSIONS, WREN, journalEntry, session } from "./org-popup-fixtures";

const mocks = vi.hoisted(() => ({ openChat: vi.fn(), openFullMap: vi.fn(async () => "panel") }));
vi.mock("@/components/apps/useOpenFullMap", () => ({ useOpenFullMap: () => mocks.openFullMap }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => mocks.openChat }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Mai" },
    { id: "arc-ui-manager", name: "Lumi" },
    { id: "arc-runtime-manager", name: "Wren" },
    { id: "coder", name: "Ada" },
    { id: "reviewer", name: "Hawk" },
  ],
}));
vi.mock("@/gateway/hooks", async (original) => ({
  ...(await original<object>()),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("framer-motion", async (original) => ({
  ...(await original<typeof import("framer-motion")>()),
  useReducedMotion: () => true,
}));

type World = { sessions: OrgSession[]; entries: OrgJournalEntry[]; failTree?: boolean };

function createWorld(initial: World) {
  let current = initial;
  const listeners = new Set<(payload: unknown) => void>();
  const gw = {
    status: "connected",
    request: vi.fn(async (method: string) => {
      if (method === "arc.tree") {
        if (current.failTree) return { ok: false, error: { message: "unavailable" } };
        return { ok: true, payload: { ok: true, rootKey: MAI, sessions: current.sessions, divisions: DIVISIONS, truncated: false } };
      }
      if (method === "journal.query") {
        return { ok: true, payload: { ok: true, entries: current.entries, nextCursor: null } };
      }
      return { ok: false, error: { message: "unknown" } };
    }),
    on: (_event: string, handler: (payload: unknown) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  return {
    gw,
    change: (next: World) => {
      current = next;
      for (const listener of listeners) listener({ what: "journal", rootKey: MAI, sessionKey: ADA });
    },
  };
}

function mount(initial: World = { sessions: SESSIONS, entries: ENTRIES }, onClose = vi.fn()) {
  const w = createWorld(initial);
  const view = render(
    <MemoryRouter>
      <GatewayContext.Provider value={w.gw as unknown as React.ContextType<typeof GatewayContext>}>
        <OrgPopupBody sessionKey={LUMI} onClose={onClose} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return { ...w, onClose, view };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  mocks.openChat.mockClear();
  mocks.openFullMap.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the organisation pop-up (What's happening)", () => {
  it("renders working now grouped by lead, a long wait shown plainly, last three just finished, and Open Live arc without removed sections", async () => {
    mount();
    expect(await screen.findByText("What’s happening")).toBeTruthy();
    expect(screen.getByText("Arc UI lead")).toBeTruthy();
    expect(screen.getByText("Arc Runtime lead")).toBeTruthy();

    const workingRows = screen.getAllByTestId("org-working-row");
    expect(workingRows).toHaveLength(2);
    expect(workingRows[0].textContent).toContain("Inbox reply bar");
    expect(workingRows[0].textContent).toContain("Wiring quick reply buttons into thread");
    expect(workingRows[0].textContent).toContain("8m");
    expect(workingRows[0].getAttribute("data-stuck")).toBeNull();

    expect(workingRows[1].textContent).toContain("Session compaction checks");
    expect(workingRows[1].textContent).toContain("Waiting on test runner lock");
    expect(workingRows[1].textContent).toContain("42m");
    // Its journal wait passed long ago: the row shows its status line plainly, with no amber flag or count.
    expect(workingRows[1].getAttribute("data-stuck")).toBeNull();
    expect([...workingRows[1].querySelectorAll("span")].some((el) => el.textContent === "Waiting")).toBe(false);
    expect(screen.queryByText(/too long/)).toBeNull();

    const finishedRows = screen.getAllByTestId("org-finished-row");
    expect(finishedRows).toHaveLength(3);
    expect(finishedRows[0].textContent).toContain("Sidebar shows four helpers before More");
    expect(finishedRows[1].textContent).toContain("Activity feed grouped by day");
    expect(finishedRows[2].textContent).toContain("Unified inbox ready for review");
    expect(finishedRows[2].textContent).toContain("Milestone");

    expect(screen.getByTestId("open-live-arc-button").textContent).toContain("Open Live arc");

    // Removed legacy sections: no needs you, no search box, no recent chats, no footer summary.
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByText(/Needs you/i)).toBeNull();
    expect(screen.queryByText(/Recent chats/i)).toBeNull();
    expect(screen.queryByTestId("org-popup-summary")).toBeNull();
  });

  it("opens the clicked working chat, lead chat, finished chat, or Live arc and closes the pop-up", async () => {
    const { onClose } = mount();
    const workingRows = await screen.findAllByTestId("org-working-row");
    fireEvent.click(workingRows[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.openChat).toHaveBeenCalledWith(ADA);

    fireEvent.click(screen.getByText("Arc Runtime lead"));
    expect(mocks.openChat).toHaveBeenCalledWith(WREN);

    const finishedRows = screen.getAllByTestId("org-finished-row");
    fireEvent.click(finishedRows[2]);
    expect(mocks.openChat).toHaveBeenCalledWith(WREN);

    fireEvent.click(screen.getByTestId("open-live-arc-button"));
    expect(mocks.openFullMap).toHaveBeenCalledTimes(1);
  });

  it("holds live updates while the pointer is over the list and applies them on leave", async () => {
    const { change } = mount();
    await screen.findByText("Inbox reply bar");

    const body = screen.getByTestId("org-popup-body");
    fireEvent.pointerEnter(body);

    const extra = session("agent:coder:subagent:new-worker", {
      parentKey: LUMI,
      depth: 2,
      agentId: "coder",
      title: "Fresh worker",
      role: "worker",
      divisionId: "arc-ui",
      divisionName: "Arc UI",
      state: "running",
      statusLine: "Starting checks",
    });
    change({
      sessions: [...SESSIONS, extra],
      entries: [journalEntry({ id: 200, at: NOW - MIN, sessionKey: extra.key, status: "active", runtime: true }), ...ENTRIES],
    });
    vi.advanceTimersByTime(2_000);
    await waitFor(() => expect(screen.getByText("Paused")).toBeTruthy());
    expect(screen.queryByText("Fresh worker")).toBeNull();

    fireEvent.pointerLeave(body);
    expect(await screen.findByText("Fresh worker")).toBeTruthy();
  });

  it("shows a retry state when the initial snapshot read fails", async () => {
    const { change } = mount({ sessions: [], entries: [], failTree: true });
    expect(await screen.findByText(/Could not read active work/)).toBeTruthy();

    change({ sessions: SESSIONS, entries: ENTRIES, failTree: false });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Inbox reply bar")).toBeTruthy();
  });

  it("caps desktop height to the popover's available viewport room while the body scrolls", async () => {
    mount();
    const popup = await screen.findByTestId("org-popup");
    const body = screen.getByTestId("org-popup-body");
    expect(popup.className).toContain("--radix-popover-content-available-height");
    expect(popup.className).toContain("overflow-hidden");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("min-h-0");
    expect(body.className).toContain("flex-1");
  });

  it("colours the waiting-on-you pill red only while something is unread, and soft regular once all are read", async () => {
    const w = createWorld({ sessions: SESSIONS, entries: ENTRIES });
    const unreadSources = { needsYouCount: 3, badge: inboxBadgeOf([{ unread: true }, { unread: false }, { unread: false }]) } as InboxSourcesValue;
    const { rerender } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={w.gw as unknown as React.ContextType<typeof GatewayContext>}>
          <InboxSourcesContext.Provider value={unreadSources}>
            <OrgPopupBody sessionKey={LUMI} onClose={vi.fn()} />
          </InboxSourcesContext.Provider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const pill = await screen.findByTestId("org-popup-waiting-badge");
    expect(pill).toHaveTextContent("3");
    expect(pill).toHaveClass("bg-destructive", "text-destructive-foreground");

    const allReadSources = { needsYouCount: 3, badge: inboxBadgeOf([{ unread: false }, { unread: false }, { unread: false }]) } as InboxSourcesValue;
    rerender(
      <MemoryRouter>
        <GatewayContext.Provider value={w.gw as unknown as React.ContextType<typeof GatewayContext>}>
          <InboxSourcesContext.Provider value={allReadSources}>
            <OrgPopupBody sessionKey={LUMI} onClose={vi.fn()} />
          </InboxSourcesContext.Provider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    expect(pill).toHaveTextContent("3");
    expect(pill).toHaveClass(...COUNT_CIRCLE_FILL.split(" "));
    expect(pill).not.toHaveClass("bg-destructive");
  });
});
