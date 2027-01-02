/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Inbox page side by side: on a wide page the list stays on the left, in
 * the page frame's list place where there is a frame, and the open entry is drawn beside it; with nothing open the right side counts what waits and offers Open the
 * oldest, and nothing opens by itself. A narrow page and a phone stay list-then-entry with Back, and the panel stays
 * one column.
 */
const view = vi.hoisted(() => ({ phone: false, width: 1440, modes: [] as { id: string; name: string }[] }));
const DESK_ACTIVE = vi.hoisted(() => ({ modeId: "desk", modeName: "Desk" }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway", request: vi.fn(async () => ({ ok: true })) }),
}));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [{ id: "main", name: "Mai" }] }, loading: false, error: null }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: vi.fn() }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
}));
vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => ({ active: view.modes.length > 0 ? DESK_ACTIVE : null, modes: view.modes, refresh: vi.fn(async () => undefined) }),
}));
vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ loaded: true, requests: [] }),
  useRefreshShares: () => vi.fn(),
}));
vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null }),
}));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: false, scopeProjectId: undefined, lastProjectId: undefined }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => view.phone }));
vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));
// The entry view itself is covered by inbox-entry-view.test.tsx: here only where it is drawn matters.
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId }: { entryId: string }) => (
    <div data-testid="entry" data-entry-id={entryId}>
      <button type="button">Explain more</button>
    </div>
  ),
}));

import OperatorInbox from "@/components/OperatorInbox";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { ShellListProvider } from "@/components/shell/shell-list";
import { SidebarFrame } from "@/components/sidebar/SidebarFrame";
import { SIDEBAR_HIDDEN_STORAGE_KEY, SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import {
  INBOX_FRAME_LIST_PX,
  INBOX_SPLIT_LIST_PX,
  INBOX_SPLIT_MIN_PX,
  InboxPanelHost,
} from "@/components/inbox-unified/InboxSurfaces";
import { oldestAsk, pickOneSummary } from "@/components/inbox-unified/inbox-items";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { showSidebarLayout } from "@/lib/sidebar-layout";
import InboxRoute from "@/pages/Inbox";
import { resetFakeInboxList, setInboxEntries, setInboxOthers } from "./helpers/inbox-fake-list";

const created = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
// As `operator.inboxList` sends a waiting entry (`toRequest` plus the list's `conversationState`).
const ask = (id: string, question: string, minutes: number, extra: Record<string, unknown> = {}) => ({
  id,
  token: `req-${id}`, // secret-scan-ok: synthetic test fixture token
  question,
  source: { kind: "agent", agentId: "main", displayName: "Mai" },
  urgency: "normal",
  channels: ["in-app"],
  status: "pending",
  expectReply: true,
  tags: ["source:agent", "kind:question", "recipient:operator"],
  createdAt: created(minutes),
  updatedAt: created(minutes),
  revision: 1,
  ...extra,
});
const ASKS = [
  ask("newer", "Send the partner a word?", 30),
  // The oldest of all, but its answer is in: Mai is on it, so it is not the oldest that needs him.
  ask("working", "Send the brief to the designer?", 600, { replyTurnAt: created(2), conversationState: "answering" }),
  ask("older", "Set the check-up's warning lines?", 180),
];

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname}</p>;
}

function BrowserBack() {
  const navigate = useNavigate();
  return (
    <button type="button" data-testid="browser-back" onClick={() => navigate(-1)}>
      browser back
    </button>
  );
}

function App({ path }: { path: string }) {
  return (
    <MemoryRouter initialEntries={["/before", path]} initialIndex={1}>
      <InboxSourcesProvider>
        <OperatorInbox />
        <BrowserBack />
        <Where />
        <InboxPanelHost />
        <Routes>
          <Route path="/inbox" element={<InboxRoute />} />
          <Route path="/inbox/:segment" element={<InboxRoute />} />
          <Route path="*" element={<p>Another page</p>} />
        </Routes>
      </InboxSourcesProvider>
    </MemoryRouter>
  );
}

/** The page frame as the app has it on the desktop: the app rail, the chat list in its place, and the page beside them. */
function Frame({ compact = false }: { compact?: boolean }) {
  const { hidden, overrideHidden, setPeeking, requestHide, requestShow } = useSidebarCollapse();
  return (
    <>
      <SidebarFrame rail={compact ? undefined : { width: RAIL_STRIP_PX.desktop, content: null }} hidden={hidden || overrideHidden} onClickCapture={() => {}}>
        <p data-testid="chat-list">chats</p>
      </SidebarFrame>
      <button type="button" onClick={() => setPeeking(true)}>float it</button>
      {/* What the side chat does to the frame (SiteAssistSidebarFloat). */}
      <button type="button" onClick={() => requestHide()}>open the side chat</button>
      <button type="button" onClick={() => requestShow()}>close the side chat</button>
    </>
  );
}

function FramedApp({ path, compact = false }: { path: string; compact?: boolean }) {
  return (
    <MemoryRouter initialEntries={["/before", path]} initialIndex={1}>
      <SidebarCollapseProvider>
        <ShellListProvider>
          <InboxSourcesProvider>
            <Frame compact={compact} />
            <Where />
            <Routes>
              <Route path="/inbox" element={<InboxRoute />} />
              <Route path="/inbox/:segment" element={<InboxRoute />} />
              <Route path="*" element={<p>Another page</p>} />
            </Routes>
          </InboxSourcesProvider>
        </ShellListProvider>
      </SidebarCollapseProvider>
    </MemoryRouter>
  );
}

const where = () => screen.getByTestId("where").textContent;
const aside = () => document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
const listPane = () => document.querySelector<HTMLElement>("[data-inbox-list-pane]");
const LIST_PX = 500;
const entry = () => screen.queryByTestId("entry");
const row = (id: string, root: ParentNode = document) => root.querySelector<HTMLElement>(`[data-inbox-row="entry:${id}"] button`);
const press = (el: Element) => act(() => void fireEvent.click(el));
const pickOne = () => document.querySelector("[data-inbox-pick-one]");
const page = () => document.querySelector<HTMLElement>("[data-inbox-page]");

const rectDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");

beforeEach(() => {
  showSidebarLayout("ribbon");
  view.phone = false;
  view.width = 1440;
  view.modes = [];
  localStorage.clear();
  resetFakeInboxList();
  resetInboxPanelForTests();
  setInboxEntries(ASKS);
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom lays nothing out: the page and the list beside it are together as wide as the test says.
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const list = document.querySelector("aside[data-sidebar-state='pinned'] [data-shell-page-list]") ? LIST_PX : 0;
    const width = this.hasAttribute("data-inbox-page") ? view.width - list : this === aside() ? list : 0;
    return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
  };
});

afterEach(() => {
  showSidebarLayout("ribbon");
  if (rectDescriptor) Object.defineProperty(Element.prototype, "getBoundingClientRect", rectDescriptor);
});

describe("the Inbox page side by side", () => {
  it("with nothing open: the list, the counts and Open the oldest, and nothing opens by itself", async () => {
    render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    expect(row("newer")).not.toBeNull();
    expect(pickOne()?.textContent).toContain("2 need your answer · 1 waiting on Mai");
    expect(entry()).toBeNull();
    expect(where()).toBe("/inbox");
  });

  it("has the tabs and the controls at the head of its list, and no title row over the two", () => {
    const { container } = render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    expect(within(listPane()!).getByRole("button", { name: "History" })).toBeInTheDocument();
    expect(within(listPane()!).getByRole("switch", { name: "Sound" })).toBeInTheDocument();
    expect(container.querySelector("[data-page-shell-sticky-header]")).toBeNull();
    expect(screen.queryByText("What needs you, and what happened.")).toBeNull();
    // The page still has its name for a screen reader.
    expect(screen.getByRole("heading", { level: 1, name: "Inbox" })).toHaveClass("sr-only");
  });

  it("shows Desk, Away and Sleep with both Inbox and History tabs and moves Sound into the mode menu when Away exists", async () => {
    view.modes = [
      { id: "desk", name: "Desk" },
      { id: "away", name: "Away" },
      { id: "sleep", name: "Sleep" },
    ];
    render(<App path="/inbox" />);
    const pane = listPane()!;
    const always = pane.querySelector<HTMLElement>("[data-tab-header-persistent-actions]")!;
    expect(within(always).getAllByRole("radio").map((el) => el.textContent?.trim())).toEqual(["Desk", "Away", "Sleep"]);
    expect(within(pane).getByRole("button", { name: "Inbox" })).toBeInTheDocument();
    expect(within(pane).getByRole("button", { name: "History" })).toBeInTheDocument();
    expect(within(pane).queryByRole("switch", { name: "Sound" })).toBeNull();

    const openMenu = () => act(() => void fireEvent.keyDown(screen.getByRole("button", { name: "Sound and more modes" }), { key: "Enter" }));
    openMenu();
    const initial = (await screen.findByRole("menuitemcheckbox", { name: "Sound" })).getAttribute("aria-checked");
    press(screen.getByRole("menuitemcheckbox", { name: "Sound" }));
    openMenu();
    const toggled = (await screen.findByRole("menuitemcheckbox", { name: "Sound" })).getAttribute("aria-checked");
    expect(toggled).not.toBe(initial);
    press(screen.getByRole("menuitemcheckbox", { name: "Sound" }));
    openMenu();
    expect((await screen.findByRole("menuitemcheckbox", { name: "Sound" })).getAttribute("aria-checked")).toBe(initial);
  });

  it("always shows Desk and Sleep at the head of its list; with a third tab the sound goes into the menu beside them", async () => {
    view.modes = [{ id: "desk", name: "Desk" }, { id: "sleep", name: "Sleep" }];
    const always = () => listPane()!.querySelector<HTMLElement>("[data-tab-header-persistent-actions]")!;
    const two = render(<App path="/inbox" />);
    expect(within(always()).getByRole("radio", { name: "Desk" })).toBeInTheDocument();
    expect(within(always()).getByRole("radio", { name: "Sleep" })).toBeInTheDocument();
    expect(within(listPane()!).getByRole("switch", { name: "Sound" })).toBeInTheDocument();
    two.unmount();

    setInboxOthers([ask("theirs", "Can the stall be ready by nine?", 60)]);
    render(<App path="/inbox" />);
    expect(within(always()).getByRole("radio", { name: "Sleep" })).toBeInTheDocument();
    expect(within(listPane()!).queryByRole("switch", { name: "Sound" })).toBeNull();
    const openMenu = () => act(() => void fireEvent.keyDown(screen.getByRole("button", { name: "Sound and more modes" }), { key: "Enter" }));
    openMenu();
    const before = (await screen.findByRole("menuitemcheckbox", { name: "Sound" })).getAttribute("aria-checked");
    press(screen.getByRole("menuitemcheckbox", { name: "Sound" }));
    openMenu();
    expect((await screen.findByRole("menuitemcheckbox", { name: "Sound" })).getAttribute("aria-checked")).not.toBe(before);
  });

  it("keeps the pages' shared header band and title row as a single column", () => {
    view.width = 1000;
    const { container } = render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    expect(container.querySelector("[data-page-shell-sticky-header]")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Inbox" }).closest(".py-10")).toHaveClass("px-[var(--page-gutter)]", "py-10", "pb-0");
  });

  it("counts an entry the agent revised in place, as Needs you does (Roll 159: \"1 new reply\" beside Needs you 2)", async () => {
    setInboxEntries([
      ask("replied", "The partner's brief", 600, { replyTurnAt: created(40), agentRepliedAt: created(20), conversationState: "replied" }),
      // As `toRequest` sends an entry revised in place and not yet read: `updated: true`, never `updatedMark`.
      ask("revised", "Laptop install check", 300, { revision: 2, updated: true, updatedAt: created(15) }),
    ]);
    render(<App path="/inbox" />);
    expect(row("revised")).not.toBeNull();
    expect(pickOne()?.textContent).toContain("1 new reply · 1 updated");
  });

  it("Open the oldest opens the oldest that needs his answer, beside the list, its row marked", async () => {
    render(<App path="/inbox" />);
    press(screen.getByRole("button", { name: "Open the oldest" }));
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(entry()!.dataset.entryId).toBe("older");
    expect(where()).toBe("/inbox/older");
    // The list stays, the entry has no Back of its own, and the open row is the marked one.
    expect(row("newer")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Back to the Inbox" })).toBeNull();
    expect(row("older")).toHaveAttribute("aria-current", "true");
    expect(document.querySelector("[data-inbox-entry-pane] [data-testid=entry]")).not.toBeNull();
  });

  it("picking another row replaces the open one, so Back leaves the entries instead of walking them", async () => {
    render(<App path="/inbox" />);
    press(row("newer")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("newer"));
    press(row("working")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("working"));
    expect(where()).toBe("/inbox/working");

    press(screen.getByTestId("browser-back"));
    expect(where()).toBe("/inbox");
    expect(entry()).toBeNull();
    expect(pickOne()).not.toBeNull();
  });

  it("Backspace outside text stays the page's while the list is beside the entry", async () => {
    render(<App path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
    act(() => void document.body.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(where()).toBe("/inbox/newer");
  });

  it("a narrow page stays the list, then the entry with Back", async () => {
    view.width = 1000;
    render(<App path="/inbox/newer" />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(row("older")).toBeNull();
    expect(pickOne()).toBeNull();
    expect(screen.getByRole("button", { name: "Back to the Inbox" })).toBeTruthy();
  });

  it("a phone stays the list, then the entry with Back, however wide it reports", async () => {
    view.phone = true;
    render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    expect(pickOne()).toBeNull();
    press(row("newer")!);
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(row("older")).toBeNull();
  });

  it("uses the wider list column clamp(400px, 36%, 560px) and splits from 1160px so the entry keeps its 720px column", () => {
    expect(INBOX_SPLIT_LIST_PX).toBe("clamp(400px, 36%, 560px)");
    expect(INBOX_SPLIT_MIN_PX).toBe(1160);

    view.width = 1100;
    const narrow = render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    narrow.unmount();

    view.width = 1160;
    render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    expect(document.querySelector("[data-inbox-list-pane]")).not.toBeNull();
  });

  it("wraps Sound and Desk/Sleep under the title on the phone page header, not in the panel", async () => {
    view.phone = true;
    const phonePage = render(<App path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    const rowEl = document.querySelector("[data-inbox-top-bar-row]");
    expect(rowEl).toHaveAttribute("data-inbox-top-bar-row", "wrap");
    expect(rowEl).toHaveClass("flex-wrap");
    expect(document.querySelector("[data-inbox-top-bar-controls]")).toHaveClass("w-full");
    phonePage.unmount();

    view.phone = false;
    render(<App path="/somewhere" />);
    press(document.querySelector<HTMLElement>("[data-inbox-tray]")!);
    const panel = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-inbox-panel]");
      expect(el).not.toBeNull();
      return el!;
    });
    press(row("newer", panel)!);
    await waitFor(() => expect(entry()).not.toBeNull());
    const panelRow = panel.querySelector("[data-inbox-top-bar-row]");
    expect(panelRow).toHaveAttribute("data-inbox-top-bar-row", "single");
    expect(panelRow).not.toHaveClass("flex-wrap");
  });

  it("starts the single-column Inbox page under the status corner row (md:pt-14) so its bar keeps no right corner clearance, and starts the framed split entry at pt-6", async () => {
    view.width = 1000;
    const singlePage = render(<App path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(page()).toHaveClass("md:pt-14");
    const pageRow = document.querySelector("[data-inbox-top-bar-row]");
    expect(pageRow).toHaveAttribute("data-inbox-top-bar-row", "wrap");
    expect(pageRow).not.toHaveClass("sm:pr-[calc(var(--shell-corner-w,0px)+0.75rem)]");
    singlePage.unmount();

    view.width = 1440;
    const splitPage = render(<App path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(page()).not.toHaveClass("md:pt-14");
    const entryPane = document.querySelector<HTMLElement>("[data-inbox-entry-pane]")!;
    expect(entryPane.querySelector(".pt-6")).not.toBeNull();
    splitPage.unmount();

    render(<App path="/somewhere" />);
    press(document.querySelector<HTMLElement>("[data-inbox-tray]")!);
    const panel = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-inbox-panel]");
      expect(el).not.toBeNull();
      return el!;
    });
    press(row("newer", panel)!);
    await waitFor(() => expect(entry()).not.toBeNull());
    const panelRow = panel.querySelector("[data-inbox-top-bar-row]");
    expect(panelRow).toHaveAttribute("data-inbox-top-bar-row", "single");
    expect(panelRow).not.toHaveClass("sm:pr-[calc(var(--shell-corner-w,0px)+0.75rem)]");
  });

  it("the panel stays one column on a wide page", async () => {
    render(<App path="/somewhere" />);
    press(document.querySelector<HTMLElement>("[data-inbox-tray]")!);
    const panel = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-inbox-panel]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(panel.querySelector("[data-inbox-pick-one]")).toBeNull();
    press(row("newer", panel)!);
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(row("older", panel)).toBeNull();
    expect(screen.getByRole("button", { name: "Back to the Inbox" })).toBeTruthy();
  });
});

describe("the pick-one counts", () => {
  const item = (id: string, stateMark: "ask" | "working" | "new" | "updated" | undefined, atMs: number, from = "Mai") => ({ id, stateMark, atMs, from });

  it("names the agent when one has them all, else says agents", () => {
    expect(pickOneSummary([item("a", "ask", 1), item("b", "working", 2), item("c", "new", 3)])).toBe(
      "1 needs your answer · 1 new reply · 1 waiting on Mai",
    );
    expect(pickOneSummary([item("a", "working", 1), item("b", "working", 2, "Lumi")])).toBe("2 waiting on agents");
    expect(pickOneSummary([])).toBe("");
  });

  it("counts updated rows, and rows with no state of their own as more, so the parts add up to Needs you", () => {
    expect(pickOneSummary([item("a", "new", 1), item("b", "updated", 2)])).toBe("1 new reply · 1 updated");
    expect(pickOneSummary([item("a", "ask", 1), item("b", undefined, 2), item("c", undefined, 3)])).toBe("1 needs your answer · 2 more");
  });

  it("opens the oldest ask that needs him, else the oldest of all", () => {
    expect(oldestAsk([item("w", "working", 1), item("a2", "ask", 5), item("a1", "ask", 3)])?.id).toBe("a1");
    expect(oldestAsk([item("w2", "working", 4), item("w1", "working", 2)])?.id).toBe("w1");
    expect(oldestAsk([])).toBeNull();
  });
});

describe("the Inbox page in the page frame", () => {
  it("puts its list in the frame's list place and leaves the page to the entry", async () => {
    render(<FramedApp path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    expect(aside().contains(listPane())).toBe(true);
    expect(page()!.contains(listPane())).toBe(false);
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    // The share is of the room right of the rail, though the place counts from under it.
    expect(INBOX_FRAME_LIST_PX).toBe(`clamp(400px, calc((100% - ${RAIL_STRIP_PX.desktop}px) * 0.36), 560px)`);
    expect(screen.getByTestId("chat-list").closest("[data-shell-chat-list]")).toHaveClass("hidden");

    press(row("newer", aside())!);
    await waitFor(() => expect(entry()).not.toBeNull());
    expect(page()!.contains(entry())).toBe(true);
    expect(row("newer", aside())).toHaveAttribute("aria-current", "true");
  });

  it("stays side by side though the page alone is narrower than the limit once the list stands beside it", () => {
    view.width = INBOX_SPLIT_MIN_PX;
    render(<FramedApp path="/inbox" />);
    expect(page()!.getBoundingClientRect().width).toBeLessThan(INBOX_SPLIT_MIN_PX);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
  });

  it("hides the list from the one icon, and the entry stays as it is while clearing the icon", async () => {
    render(<FramedApp path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    const shown = entry();
    expect(listPane()!.querySelector("[data-inbox-top-bar-row]")).toHaveAttribute("data-clears-sidebar-icon");
    press(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    expect(page()!.querySelector("[data-inbox-entry-pane]")).toHaveAttribute("data-clears-sidebar-icon");
    expect(entry()).toBe(shown);
    expect(screen.queryByRole("button", { name: "Back to the Inbox" })).toBeNull();
  });

  it("pins a floating list with a press on a row, which opens as well", async () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<FramedApp path="/inbox" />);
    press(screen.getByRole("button", { name: "float it" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "peek");
    press(row("older", aside())!);
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("older"));
    expect(where()).toBe("/inbox/older");
  });

  it("keeps its list beside the entry while the side chat is open, in the page, at the row it was left at", async () => {
    render(<FramedApp path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    const shown = entry();
    const scroller = () => document.querySelector<HTMLElement>("[data-inbox-list-scroller]")!;
    scroller().scrollTop = 120;
    fireEvent.scroll(scroller());

    press(screen.getByRole("button", { name: "open the side chat" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    expect(page()!.contains(listPane())).toBe(true);
    expect(within(listPane()!).getByRole("button", { name: "History" })).toBeInTheDocument();
    expect(row("older", page()!)).not.toBeNull();
    expect(scroller().scrollTop).toBe(120);
    expect(entry()).toBe(shown);

    press(screen.getByRole("button", { name: "close the side chat" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(aside().contains(listPane())).toBe(true);
    expect(document.querySelectorAll("[data-inbox-list-pane]")).toHaveLength(1);
    expect(scroller().scrollTop).toBe(120);
    expect(entry()).toBe(shown);
  });

  it("leaves a list the person hid hidden while the side chat is open", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<FramedApp path="/inbox" />);
    press(screen.getByRole("button", { name: "open the side chat" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(aside().contains(listPane())).toBe(true);
    expect(page()!.contains(listPane())).toBe(false);
  });

  it("asks for no list when it is too narrow for the two: the page is the list, as it was", () => {
    view.width = INBOX_SPLIT_MIN_PX - 1;
    render(<FramedApp path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(page()!.contains(row("newer"))).toBe(true);
    expect(document.querySelector("[data-sidebar-toggle]")).toBeNull();
  });
});

describe("the Inbox page beside Compact Sidebar", () => {
  beforeEach(() => {
    showSidebarLayout("compact");
  });

  it("keeps Compact Sidebar intact, skips useShellList, and renders PageHeader plus an in-page split on wide screens", async () => {
    view.width = 1280;
    view.modes = [{ id: "desk", name: "Desk" }, { id: "away", name: "Away" }, { id: "sleep", name: "Sleep" }];
    const { container } = render(<FramedApp path="/inbox" compact />);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    // Sidebar keeps the chat list mounted and visible; Inbox does not claim the frame's list slot.
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(screen.getByTestId("chat-list").closest("[data-shell-chat-list]")).toHaveClass("contents");
    expect(aside().contains(listPane())).toBe(false);
    expect(page()!.contains(listPane())).toBe(true);
    expect(page()!.querySelector("[data-inbox-entry-pane]")).not.toBeNull();
    // Visible page header, sticky tab strip, and Desk / Away / Sleep controls stay in the page.
    expect(container.querySelector("[data-page-shell-sticky-header]")).not.toBeNull();
    const heading = screen.getByRole("heading", { level: 1, name: "Inbox" });
    expect(heading).not.toHaveClass("sr-only");
    expect(screen.getByText("What needs you, and what happened.")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Desk" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Away" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Sleep" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Sound" })).toBeInTheDocument();
    // Scroll fade uses the page background tone, not the sidebar tone.
    expect(listPane()!.querySelector(".from-background")).not.toBeNull();
    expect(listPane()!.querySelector(".from-sidebar")).toBeNull();

    press(row("newer", page()!)!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("newer"));
    expect(page()!.contains(entry())).toBe(true);
  });

  it("stacks single-column when the page area beside Compact Sidebar is below 1160px while keeping Compact Sidebar pinned", () => {
    view.width = 960;
    render(<FramedApp path="/inbox" compact />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(document.querySelector("[data-sidebar-toggle]")).toBeEnabled();
    expect(page()!.contains(row("newer"))).toBe(true);
    expect(listPane()).toBeNull();
  });
});
