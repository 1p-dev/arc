/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Back to the Inbox list from an open entry (Frank, 16 Dec 2026: "pressing the backspace or the back button should
 * move me back to the inbox list, and if i click the inbox tab it should put me back to the list"): the browser's
 * Back, the entry's back arrow, Backspace outside text, the tray icon and the sidebar's Inbox row, on the page and in
 * the panel. The list comes back with its scroll and the row last opened.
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
// The entry view stands in with the composer's own kind of field (a textarea), an editable card field and a plain
// button: what matters here is where focus is when Backspace is pressed, not the chat behind it.
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId }: { entryId: string }) => (
    <div data-testid="entry" data-entry-id={entryId}>
      <textarea aria-label="Message" defaultValue="" />
      <div aria-label="Card note" contentEditable suppressContentEditableWarning>
        <span>note</span>
      </div>
      <button type="button">Explain more</button>
    </div>
  ),
}));

import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { useInboxRowToList } from "@/components/inbox-unified/inbox-back";
import { inboxPathFor, INBOX_PATH } from "@/components/inbox-unified/inbox-entry-seam";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import InboxRoute from "@/pages/Inbox";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const created = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ask = (id: string, question: string, minutes: number) => ({
  id,
  token: `req-${id}`, // secret-scan-ok: synthetic test fixture token
  question,
  source: { kind: "agent", agentId: "main" },
  urgency: "normal",
  channels: ["in-app"],
  status: "pending",
  createdAt: created(minutes),
});
const ASKS = [ask("first", "First question", 1), ask("second", "Second question", 2), ask("third", "Third question", 3)];

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname}</p>;
}

/** The browser's Back button. */
function BrowserBack() {
  const navigate = useNavigate();
  return (
    <button type="button" data-testid="browser-back" onClick={() => navigate(-1)}>
      browser back
    </button>
  );
}

/** The sidebar's Inbox row, as Sidebar wires it: back to the list when an entry is open, else the page. */
function SidebarInboxRow() {
  const toList = useInboxRowToList();
  const navigate = useNavigate();
  return (
    <a
      href="/inbox"
      data-testid="sidebar-inbox"
      onClick={(event) => {
        event.preventDefault();
        if (!toList(event)) navigate("/inbox");
      }}
    >
      Inbox
    </a>
  );
}

function App({ path }: { path: string }) {
  return (
    // A page before the one under test, so the browser's Back has somewhere to go.
    <MemoryRouter initialEntries={["/before", path]} initialIndex={1}>
      <InboxSourcesProvider>
        <OperatorInbox />
        <SidebarInboxRow />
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
const row = (id: string) => document.querySelector<HTMLElement>(`[data-inbox-row="entry:${id}"] button`)!;
const panel = () => document.querySelector("[data-inbox-panel]");
const tray = () => document.querySelector<HTMLElement>("[data-inbox-tray]")!;
const press = (el: Element) => act(() => void fireEvent.click(el));
const browserBack = () => press(screen.getByTestId("browser-back"));
const backArrow = () => press(screen.getByRole("button", { name: "Back to the Inbox" }));
/** The element the list scrolls in: the page's frame, or the panel's own scroller. */
const scroller = () => row("first").closest<HTMLElement>(".overflow-auto, .overflow-y-auto")!;

async function openEntry(id: string) {
  press(row(id));
  await waitFor(() => expect(entry()).not.toBeNull());
  expect(entry()!.dataset.entryId).toBe(id);
}

function backspace(target: Element, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true, ...init });
  act(() => void target.dispatchEvent(event));
  return event;
}

// jsdom keeps no scroll offset: give every element one, so the list's scroll can be left and found again.
const scrollTops = new WeakMap<Element, number>();
const scrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");

beforeEach(() => {
  resetFakeInboxList();
  resetInboxPanelForTests();
  setInboxEntries(ASKS);
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      scrollTops.set(this, value);
    },
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  if (scrollDescriptor) Object.defineProperty(Element.prototype, "scrollTop", scrollDescriptor);
});

describe("Inbox page: an entry is its own history step", () => {
  it("Back from an entry returns to the list, its scroll and the row opened kept", async () => {
    render(<App path="/inbox" />);
    scroller().scrollTop = 240;
    await openEntry("second");
    expect(where()).toBe("/inbox/second");

    browserBack();

    expect(where()).toBe("/inbox");
    expect(entry()).toBeNull();
    expect(scroller().scrollTop).toBe(240);
    expect(row("second")).toHaveAttribute("aria-current", "true");
  });

  it("the entry's back arrow does what Back does: it pops the entry's step, it never pushes one", async () => {
    render(<App path="/inbox" />);
    scroller().scrollTop = 120;
    await openEntry("third");

    backArrow();
    expect(where()).toBe("/inbox");
    expect(scroller().scrollTop).toBe(120);
    expect(row("third")).toHaveAttribute("aria-current", "true");

    // Popped, not pushed: one more Back leaves the Inbox, never back into the entry.
    browserBack();
    expect(where()).toBe("/before");
    expect(entry()).toBeNull();
  });

  it("an entry opened from a link goes back to the list in its place, not to whatever came before", async () => {
    render(<App path={inboxPathFor({ entryId: "first" })} />);
    await waitFor(() => expect(entry()).not.toBeNull());

    backArrow();
    // The list's path comes from the Inbox's own route helper, never from where the link came from.
    expect(where()).toBe(inboxPathFor({ tab: "waiting" }));
    expect(entry()).toBeNull();
  });
});

describe("Inbox panel: an entry is its own history step", () => {
  it("Back from an entry returns to the panel's list, scroll and row kept; Back from the list closes the panel", async () => {
    render(<App path="/elsewhere" />);
    press(tray());
    expect(panel()).not.toBeNull();
    scroller().scrollTop = 300;
    await openEntry("second");
    // The page under the panel keeps its path: the entry's step is the same URL.
    expect(where()).toBe("/elsewhere");

    browserBack();
    expect(panel()).not.toBeNull();
    expect(entry()).toBeNull();
    expect(where()).toBe("/elsewhere");
    expect(scroller().scrollTop).toBe(300);
    expect(row("second")).toHaveAttribute("aria-current", "true");

    browserBack();
    expect(panel()).toBeNull();
    expect(where()).toBe("/before");
  });

  it("the entry's back arrow pops the entry's step as Back does", async () => {
    render(<App path="/elsewhere" />);
    press(tray());
    await openEntry("first");

    backArrow();
    expect(entry()).toBeNull();
    expect(panel()).not.toBeNull();

    // Popped, not pushed: the next Back closes the panel rather than reopening the entry.
    browserBack();
    expect(panel()).toBeNull();
    expect(where()).toBe("/before");
    expect(entry()).toBeNull();
  });
});

describe("Backspace from an open entry", () => {
  it("typing in the composer deletes there and never navigates", async () => {
    render(<App path="/inbox" />);
    await openEntry("first");
    const composer = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    act(() => {
      fireEvent.change(composer, { target: { value: "Hello" } });
      composer.focus();
    });

    const event = backspace(composer);

    expect(event.defaultPrevented).toBe(false);
    expect(where()).toBe("/inbox/first");
    expect(entry()).not.toBeNull();
  });

  it("an empty composer stays put (the last letter gone, one press more)", async () => {
    render(<App path="/inbox" />);
    await openEntry("first");
    const composer = screen.getByRole("textbox", { name: "Message" });
    act(() => composer.focus());

    const event = backspace(composer);

    expect(event.defaultPrevented).toBe(false);
    expect(where()).toBe("/inbox/first");
    expect(entry()).not.toBeNull();
  });

  it("an editable card field stays put too", async () => {
    render(<App path="/inbox" />);
    await openEntry("first");
    const note = screen.getByText("note");

    backspace(note);

    expect(where()).toBe("/inbox/first");
  });

  it("with a modifier held or mid-composition it does nothing", async () => {
    render(<App path="/inbox" />);
    await openEntry("first");
    const button = screen.getByRole("button", { name: "Explain more" });

    backspace(button, { altKey: true });
    backspace(button, { metaKey: true });
    backspace(button, { ctrlKey: true });
    backspace(button, { shiftKey: true });
    backspace(button, { isComposing: true });

    expect(where()).toBe("/inbox/first");
  });

  it("with focus outside any field it goes back to the page's list, as Back does", async () => {
    render(<App path="/inbox" />);
    scroller().scrollTop = 80;
    await openEntry("second");
    const button = screen.getByRole("button", { name: "Explain more" });
    act(() => button.focus());

    const event = backspace(button);

    expect(event.defaultPrevented).toBe(true);
    expect(where()).toBe("/inbox");
    expect(scroller().scrollTop).toBe(80);
    expect(row("second")).toHaveAttribute("aria-current", "true");
  });

  it("with focus outside any field it goes back to the panel's list, and the panel stays open", async () => {
    render(<App path="/elsewhere" />);
    press(tray());
    await openEntry("second");

    backspace(document.body);

    expect(entry()).toBeNull();
    expect(panel()).not.toBeNull();
    expect(where()).toBe("/elsewhere");
  });

  it("does nothing on the list", async () => {
    render(<App path="/inbox" />);
    const event = backspace(document.body);
    expect(event.defaultPrevented).toBe(false);
    expect(where()).toBe("/inbox");
  });
});

describe("Clicking Inbox with an entry open goes back to the list", () => {
  it("the sidebar's Inbox row, on the page", async () => {
    render(<App path="/inbox" />);
    scroller().scrollTop = 60;
    await openEntry("third");

    press(screen.getByTestId("sidebar-inbox"));

    expect(where()).toBe("/inbox");
    expect(entry()).toBeNull();
    expect(scroller().scrollTop).toBe(60);
    // Popped, as Back does: one more Back leaves the Inbox rather than reopening the entry.
    browserBack();
    expect(where()).toBe("/before");
    expect(entry()).toBeNull();
  });

  it("the sidebar's Inbox row, in the panel", async () => {
    render(<App path="/elsewhere" />);
    press(tray());
    await openEntry("third");

    press(screen.getByTestId("sidebar-inbox"));

    expect(entry()).toBeNull();
    expect(panel()).not.toBeNull();
    expect(where()).toBe("/elsewhere");
  });

  it("the tray icon, on the page", async () => {
    render(<App path="/inbox" />);
    await openEntry("first");

    press(tray());

    expect(where()).toBe("/inbox");
    expect(entry()).toBeNull();
    // The page's list, not the panel over it.
    expect(panel()).toBeNull();
  });

  it("the tray icon (or any openInbox()), in the panel", async () => {
    render(<App path="/elsewhere" />);
    press(tray());
    await openEntry("first");

    // The panel's dim covers the corner in a real window; openInbox() is what the icon and the pop-up's line call.
    press(tray());

    expect(entry()).toBeNull();
    expect(panel()).not.toBeNull();
    browserBack();
    expect(panel()).toBeNull();
    expect(where()).toBe("/before");
  });
});

describe("The way back names no route of its own", () => {
  // The runtime's entry links move (`INBOX_ENTRY_WEB_ROUTE`: `/dashboard?entry=` today, Live arc's page next), and the
  // Inbox's own routes live in one helper (inbox-entry-seam.ts). The way back builds every path from that helper, so it
  // holds whichever of them changes first.
  const SOURCES = ["components/inbox-unified/inbox-back.ts", "components/inbox-unified/InboxSurfaces.tsx", "components/inbox-unified/InboxView.tsx"];
  it.each(SOURCES)("%s holds no Inbox, Dashboard, Live arc or ?entry= path literal", (file) => {
    // Code only: the comments may describe the routes.
    const text = readFileSync(path.join(process.cwd(), "src", file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    expect(text).not.toMatch(/["'`]\/inbox/);
    expect(text).not.toMatch(/\/dashboard/);
    expect(text).not.toMatch(/\/apps\/arc/);
    expect(text).not.toMatch(/[?&]entry=/);
  });

  it("the helper still owns the Inbox's routes", () => {
    expect(inboxPathFor({ tab: "waiting" })).toBe(INBOX_PATH);
    expect(inboxPathFor({ entryId: "a b" })).toBe(`${INBOX_PATH}/a%20b`);
  });
});
