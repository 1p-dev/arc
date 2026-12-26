import { act, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Inbox's badge on the corner's icon and the menu's Inbox row: red with the unread ones, the regular colour with
 * what waits once all of it is read, none with nothing waiting; and always the number of dots the list draws.
 */
const mocks = vi.hoisted(() => ({ overdue: [] as unknown[] }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway", request: vi.fn(async () => ({ ok: true })) }),
}));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: mocks.overdue, expired: [], resolvingId: null, resolve: vi.fn() }),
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
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import NavMenu from "@/components/nav/NavMenu";
import { MAIN_NAV } from "@/components/nav/nav-tree";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { openPanel, resetFakeInboxList, section, setInboxEntries, setInboxNotRead, tray } from "./helpers/inbox-unified";

const created = new Date(Date.now() - 60_000).toISOString();

function question(id: string, unread: boolean, extra: Record<string, unknown> = {}) {
  return {
    id,
    question: `Ship release ${id}?`,
    source: { kind: "agent", agentId: "main" },
    urgency: "normal",
    status: "pending",
    expectReply: true,
    unread,
    createdAt: created,
    ...extra,
  };
}

const questions = (unread: number, read: number) => [
  ...Array.from({ length: unread }, (_, i) => question(`u-${i}`, true)),
  ...Array.from({ length: read }, (_, i) => question(`r-${i}`, false)),
];

function renderBoth() {
  resetInboxPanelForTests();
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <InboxSourcesProvider>
        <NavMenu tree={MAIN_NAV} pathname="/dashboard" onToggle={() => undefined} onNavigate={() => undefined} badgeCounts={{ activeFlowRuns: 12 }} shape="row" />
        <OperatorInbox />
        <InboxPanelHost />
      </InboxSourcesProvider>
    </MemoryRouter>,
  );
}

const menuRow = () => document.querySelector<HTMLElement>('a[href="/inbox"]')!;
const cornerBadge = () => tray().querySelector<HTMLElement>("[data-inbox-badge]");
const menuBadge = () => menuRow().querySelector<HTMLElement>(".tabular-nums");
const dots = () => section("Needs you").querySelectorAll('[data-inbox-row] button[aria-label^="Unread: "]').length;

function expectBadge(text: string, tone: "unread" | "waiting", words: string) {
  const fill = tone === "unread" ? ["bg-destructive", "text-destructive-foreground"] : ["bg-primary", "text-primary-foreground"];
  for (const badge of [cornerBadge(), menuBadge()]) {
    expect(badge).toHaveTextContent(text);
    expect(badge?.textContent).toBe(text);
    expect(badge).toHaveClass(...fill);
    expect(badge).not.toHaveClass(tone === "unread" ? "bg-primary" : "bg-destructive");
  }
  expect(tray()).toHaveAccessibleName(`Inbox, ${words}`);
  expect(menuRow()).toHaveAccessibleName(`Inbox, ${words}`);
}

function expectNoBadge() {
  expect(cornerBadge()).toBeNull();
  expect(menuBadge()).toBeNull();
  expect(tray()).toHaveAccessibleName("Inbox");
  expect(menuRow()).toHaveAccessibleName("Inbox");
}

beforeEach(() => {
  mocks.overdue = [];
  resetFakeInboxList();
});

describe("The Inbox's badge, on the corner's icon and the menu's row", () => {
  it("2 unread with 5 waiting: a red 2", () => {
    setInboxEntries(questions(2, 3));
    renderBoth();
    expectBadge("2", "unread", "2 unread, 5 waiting for you");
  });

  it("10 waiting, all read: 9+ in the regular colour", () => {
    setInboxEntries(questions(0, 10));
    renderBoth();
    expectBadge("9+", "waiting", "10 waiting for you");
  });

  it("nothing waiting: no badge, whatever is unread under Updates", () => {
    setInboxEntries([
      question("notice", true, { status: "cancelled", cancelReason: "notify_only", expectReply: false }),
      question("prompt", true, { expectReply: false, action: { kind: "open_chat", agentId: "main", prompt: "Hello", label: "Open" } }),
    ]);
    renderBoth();
    expectNoBadge();
  });

  it("leaves the menu's other counts as they were", () => {
    setInboxEntries(questions(0, 10));
    renderBoth();
    const flows = document.querySelector<HTMLElement>('a[href="/dashboard"] .tabular-nums');
    expect(flows?.textContent).toBe("12");
    expect(flows).toHaveClass("bg-primary", "text-primary-foreground");
  });

  it("claims nothing before the list is read, nor when it could not be read", () => {
    setInboxNotRead();
    renderBoth();
    expectNoBadge();
    act(() => setInboxNotRead("The inbox could not be read."));
    expectNoBadge();
  });

  it("counts a command approval as unread, beside questions that are read", () => {
    mocks.overdue = [{ id: "a1", request: { command: "python3 report.py", programs: ["python3"], agentId: "main" }, createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000 }];
    setInboxEntries(questions(0, 2));
    renderBoth();
    expectBadge("1", "unread", "1 unread, 3 waiting for you");
    openPanel();
    expect(dots()).toBe(1);
  });
});

describe("The number and the list's dots", () => {
  it("agree in a full list, and as entries are read and marked unread", () => {
    // As many entries as the page reads (INBOX_PAGE_LIMIT).
    setInboxEntries(questions(3, 21));
    renderBoth();
    openPanel();
    expect(dots()).toBe(3);
    expectBadge("3", "unread", "3 unread, 24 waiting for you");

    act(() => setInboxEntries(questions(0, 24)));
    expect(dots()).toBe(0);
    expectBadge("9+", "waiting", "24 waiting for you");

    // "Mark unread" sets the server's flag again.
    act(() => setInboxEntries(questions(1, 23)));
    expect(dots()).toBe(1);
    expectBadge("1", "unread", "1 unread, 24 waiting for you");
  });

  it("agree when the agent replies: both follow the server's read state, never the state word", () => {
    const replied = { replyTurnAt: created, agentRepliedAt: new Date().toISOString(), conversationState: "replied" };
    setInboxEntries([question("q", false, replied)]);
    renderBoth();
    openPanel();
    expect(dots()).toBe(0);
    expectBadge("1", "waiting", "1 waiting for you");

    act(() => setInboxEntries([question("q", true, replied)]));
    expect(dots()).toBe(1);
    expectBadge("1", "unread", "1 unread, 1 waiting for you");
  });
});
