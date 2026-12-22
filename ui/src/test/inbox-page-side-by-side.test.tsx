/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Inbox page side by side (Frank, 17 Dec 2026, on the 12:58 mockups): on a wide page the list stays on the left
 * and the open entry is drawn beside it; with nothing open the right side counts what waits and offers Open the
 * oldest, and nothing opens by itself. A narrow page and a phone stay list-then-entry with Back, and the panel stays
 * one column.
 */
const view = vi.hoisted(() => ({ phone: false, width: 1440 }));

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
  useActiveContactMode: () => ({ active: null, modes: [], refresh: vi.fn(async () => undefined) }),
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
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import {
  INBOX_SPLIT_LIST_PX,
  INBOX_SPLIT_MIN_PX,
  InboxPanelHost,
} from "@/components/inbox-unified/InboxSurfaces";
import { oldestAsk, pickOneSummary } from "@/components/inbox-unified/inbox-items";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import InboxRoute from "@/pages/Inbox";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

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

const where = () => screen.getByTestId("where").textContent;
const entry = () => screen.queryByTestId("entry");
const row = (id: string, root: ParentNode = document) => root.querySelector<HTMLElement>(`[data-inbox-row="entry:${id}"] button`);
const press = (el: Element) => act(() => void fireEvent.click(el));
const pickOne = () => document.querySelector("[data-inbox-pick-one]");
const page = () => document.querySelector<HTMLElement>("[data-inbox-page]");

const rectDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");

beforeEach(() => {
  view.phone = false;
  view.width = 1440;
  resetFakeInboxList();
  resetInboxPanelForTests();
  setInboxEntries(ASKS);
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom lays nothing out: the page's own box is as wide as the test says.
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const width = this.hasAttribute("data-inbox-page") ? view.width : 0;
    return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
  };
});

afterEach(() => {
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

  it("uses the shared PageShell header band and padding in both side-by-side and single forms", () => {
    const splitRender = render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "split");
    const splitSticky = splitRender.container.querySelector("[data-page-shell-sticky-header]");
    const splitHeaderBox = screen.getByRole("heading", { name: "Inbox" }).closest(".py-10");
    expect(splitSticky).not.toBeNull();
    expect(splitHeaderBox).toHaveClass("px-[var(--page-gutter)]", "py-10", "pb-0");
    expect(splitHeaderBox).not.toHaveClass("pt-2");
    splitRender.unmount();

    view.width = 1000;
    const singleRender = render(<App path="/inbox" />);
    expect(page()).toHaveAttribute("data-inbox-page", "single");
    const singleSticky = singleRender.container.querySelector("[data-page-shell-sticky-header]");
    const singleHeaderBox = screen.getByRole("heading", { name: "Inbox" }).closest(".py-10");
    expect(singleSticky).not.toBeNull();
    expect(singleHeaderBox).toHaveClass("px-[var(--page-gutter)]", "py-10", "pb-0");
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

  it("clears the floating status corner on the single-column page entry bar, not in the panel", async () => {
    view.width = 1000;
    const singlePage = render(<App path="/inbox/newer" />);
    await waitFor(() => expect(entry()).not.toBeNull());
    const pageRow = document.querySelector("[data-inbox-top-bar-row]");
    expect(pageRow).toHaveAttribute("data-inbox-top-bar-row", "wrap");
    expect(pageRow).toHaveClass("sm:pr-[calc(var(--shell-corner-w,0px)+0.75rem)]");
    singlePage.unmount();

    view.width = 1440;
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
