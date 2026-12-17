/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Settling an entry opens the next one that waits for him (Frank, 17 Dec 2026: "when an inbox item is clicked,
 * finished or whatever, it should automatically move to the next inbox entry"): in the list's order, on the page and
 * in the panel, taking the settled entry's place in history; after the last, back to the list. Only the entry that
 * came in this way arrives with motion. The entry view's own settle detection is in inbox-entry-view.test.tsx.
 */
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway", request: vi.fn(async () => ({ ok: true })) }),
}));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false, error: null }),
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
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));
// The entry view stands in with one button that settles it, as a choice, Dismiss or a close elsewhere does.
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId, onSettled }: { entryId: string; onSettled?: () => void }) => (
    <div data-testid="entry" data-entry-id={entryId} data-can-settle={onSettled ? "yes" : "no"}>
      <button type="button" onClick={() => onSettled?.()}>
        Settle it
      </button>
    </div>
  ),
}));

import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import InboxRoute from "@/pages/Inbox";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const created = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
// As `operator.inboxList` sends a waiting entry.
const ask = (id: string, question: string, minutes: number, extra: Record<string, unknown> = {}) => ({
  id,
  token: `req-${id}`, // secret-scan-ok: synthetic test fixture token
  question,
  source: { kind: "agent", agentId: "main" },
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
const FIRST = ask("first", "First question", 1);
const SECOND = ask("second", "Second question", 2);
// Answered by him already, Mai on it: not waiting for him, so never opened next.
const WORKING = ask("working", "Being worked on", 3, { replyTurnAt: created(1), conversationState: "answering" });
const THIRD = ask("third", "Third question", 4);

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
const row = (id: string) => document.querySelector<HTMLElement>(`[data-inbox-row="entry:${id}"] button`);
const press = (el: Element) => act(() => void fireEvent.click(el));
const settle = () => press(screen.getByRole("button", { name: "Settle it" }));
/** The list re-reads as the entry settles: the settled one is gone from it. */
const without = (...ids: string[]) => setInboxEntries([FIRST, SECOND, WORKING, THIRD].filter((r) => !ids.includes(r.id)));

beforeEach(() => {
  resetFakeInboxList();
  resetInboxPanelForTests();
  setInboxEntries([FIRST, SECOND, WORKING, THIRD]);
  Element.prototype.scrollIntoView = vi.fn();
});

describe("the page: settling an entry opens the next that waits for him", () => {
  it("opens the next in the list's order, skipping one he has already answered, in the settled one's place", async () => {
    render(<App path="/inbox" />);
    press(row("second")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("second"));
    expect(document.querySelector("[data-inbox-entry-arrived]")).toBeNull();

    act(() => without("second"));
    settle();
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("third"));
    expect(where()).toBe("/inbox/third");
    // It came in from the settled one: the arrival motion is on it.
    expect(document.querySelector("[data-inbox-entry-arrived]")).not.toBeNull();

    // In the settled entry's place: Back returns to the list, not to the settled entry.
    press(screen.getByTestId("browser-back"));
    expect(where()).toBe("/inbox");
  });

  it("goes round to the top when the settled one was the last, and back to the list after the last of all", async () => {
    render(<App path="/inbox" />);
    press(row("third")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("third"));

    act(() => without("third"));
    settle();
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("first"));

    act(() => without("third", "first"));
    settle();
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("second"));

    act(() => without("third", "first", "second"));
    settle();
    // Only the one being worked on is left: nothing waits for him, so the list.
    await waitFor(() => expect(entry()).toBeNull());
    expect(where()).toBe("/inbox");
    expect(row("working")).not.toBeNull();
  });
});

describe("what counts as waiting for him", () => {
  it("a reply he hasn't read is next; one he answered that the agent is on is not", async () => {
    // As the list sends one with the agent's reply in and unread.
    const REPLIED = ask("replied", "Agent replied", 5, { replyTurnAt: created(30), agentRepliedAt: created(20), conversationState: "replied" });
    setInboxEntries([FIRST, WORKING, REPLIED]);
    render(<App path="/inbox" />);
    press(row("first")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("first"));
    act(() => setInboxEntries([WORKING, REPLIED]));
    settle();
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("replied"));
  });
});

describe("the panel: the same, inside the panel", () => {
  it("opens the next entry in the panel, and the list after the last", async () => {
    render(<App path="/somewhere" />);
    press(document.querySelector<HTMLElement>("[data-inbox-tray]")!);
    await waitFor(() => expect(row("first")).not.toBeNull());
    press(row("first")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("first"));

    act(() => without("first"));
    settle();
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("second"));
    expect(where()).toBe("/somewhere");
    expect(document.querySelector("[data-inbox-panel] [data-inbox-entry-arrived]")).not.toBeNull();

    act(() => without("first", "second", "third"));
    settle();
    await waitFor(() => expect(entry()).toBeNull());
    expect(document.querySelector("[data-inbox-panel]")).not.toBeNull();
  });
});

describe("the side-by-side page: the next entry comes in on the right, beside the list", () => {
  const rectDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");
  afterEach(() => {
    if (rectDescriptor) Object.defineProperty(Element.prototype, "getBoundingClientRect", rectDescriptor);
  });

  it("opens the next in the right pane, the list still there, and the pick-one state after the last", async () => {
    // jsdom lays nothing out: the page's own box is 1440px wide.
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const width = this.hasAttribute("data-inbox-page") ? 1440 : 0;
      return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
    };
    render(<App path="/inbox" />);
    expect(document.querySelector("[data-inbox-page]")).toHaveAttribute("data-inbox-page", "split");
    press(row("first")!);
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("first"));

    act(() => without("first"));
    settle();
    await waitFor(() => expect(entry()?.dataset.entryId).toBe("second"));
    expect(document.querySelector("[data-inbox-entry-pane] [data-inbox-entry-arrived] [data-testid=entry]")).not.toBeNull();
    expect(row("third")).not.toBeNull();
    expect(row("second")).toHaveAttribute("aria-current", "true");

    act(() => without("first", "second", "third"));
    settle();
    await waitFor(() => expect(entry()).toBeNull());
    expect(where()).toBe("/inbox");
    expect(document.querySelector("[data-inbox-pick-one]")).not.toBeNull();
  });
});
