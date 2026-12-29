import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Inbox's badge on the corner's icon and the menu's Inbox row: red with the unread ones, the regular colour with
 * what waits once all of it is read, none with nothing waiting; and always the number of dots the list draws.
 */
const mocks = vi.hoisted(() => ({
  overdue: [] as unknown[],
  shares: [] as unknown[],
  gatewayRequest: vi.fn(async () => ({ ok: true, payload: { marked: 0 } })),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway", request: mocks.gatewayRequest }),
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
  useShareJoinRequests: () => ({ loaded: true, requests: mocks.shares }),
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
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { openPanel, openRow, resetFakeInboxList, section, setInboxEntries, setInboxNotRead, tray } from "./helpers/inbox-unified";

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
  const fill = tone === "unread" ? ["bg-destructive", "text-destructive-foreground"] : COUNT_CIRCLE_FILL.split(" ");
  for (const badge of [cornerBadge(), menuBadge()]) {
    expect(badge).toHaveTextContent(text);
    expect(badge?.textContent).toBe(text);
    expect(badge).toHaveClass(...fill);
    expect(badge).not.toHaveClass(tone === "unread" ? COUNT_CIRCLE_FILL.split(" ")[0] : "bg-destructive");
    if (tone === "waiting") expect(badge).not.toHaveClass("bg-primary");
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
  mocks.shares = [];
  mocks.gatewayRequest.mockReset();
  mocks.gatewayRequest.mockResolvedValue({ ok: true, payload: { marked: 0 } });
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

  it("uses the soft count circle for the menu's other counts as well", () => {
    setInboxEntries(questions(0, 10));
    renderBoth();
    const flows = document.querySelector<HTMLElement>('a[href="/dashboard"] .tabular-nums');
    expect(flows?.textContent).toBe("12");
    expect(flows).toHaveClass(...COUNT_CIRCLE_FILL.split(" "));
    expect(flows).not.toHaveClass("bg-primary", "text-primary-foreground");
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

  it("marks a Vault request, command approval, take-on card and join request read on click while keeping all four waiting in the regular-colour badge", async () => {
    mocks.overdue = [
      { id: "cmd-1", request: { command: "python3 report.py", programs: ["python3"], agentId: "main" }, createdAtMs: Date.now() - 180_000, expiresAtMs: Date.now() + 60_000 },
      { id: "takeon-1", request: { command: "Take on this task", openCommand: true, agentId: "main" }, createdAtMs: Date.now() - 120_000, expiresAtMs: Date.now() + 60_000 },
    ];
    mocks.shares = [{ requestId: "share-1", displayName: "Kim", shareName: "Lease", createdAt: Date.now() - 90_000 }];
    const vaultEntry = question("vault-1", true, {
      expectReply: false,
      vaultRequest: { kind: "access", id: "vreq-1" },
      action: { kind: "open_path", path: "/manage/vault?request=vreq-1", label: "Review in Vault" },
    });
    setInboxEntries([vaultEntry]);
    const view = renderBoth();

    expectBadge("4", "unread", "4 unread, 4 waiting for you");
    openPanel();
    expect(dots()).toBe(4);

    // 1. Vault request (goes to a page): calls markNoticesRead; server stamps readAt and clears unread.
    openRow("entry:vault-1");
    await waitFor(() => expect(mocks.gatewayRequest).toHaveBeenCalledWith("operator.markNoticesRead", { requestIds: ["vault-1"] }));
    act(() => setInboxEntries([{ ...vaultEntry, unread: false, readAt: new Date().toISOString() }]));
    expectBadge("3", "unread", "3 unread, 4 waiting for you");

    // 2. Command approval (opens detail in place): drops to 2 unread, 4 waiting.
    openRow("approval:cmd-1");
    expectBadge("2", "unread", "2 unread, 4 waiting for you");
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="Back to the Inbox"]')!);

    // 3. Take-on card (opens detail in place): drops to 1 unread, 4 waiting.
    openRow("approval:takeon-1");
    expectBadge("1", "unread", "1 unread, 4 waiting for you");
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="Back to the Inbox"]')!);

    // 4. Share join request (opens detail in place): all 4 read, badge switches to regular colour with 4 waiting.
    openRow("share:share-1");
    expectBadge("4", "waiting", "4 waiting for you");
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="Back to the Inbox"]')!);
    expect(dots()).toBe(0);

    // Reload (remount without clearing localStorage): all four stay read in the regular-colour badge.
    view.unmount();
    renderBoth();
    expectBadge("4", "waiting", "4 waiting for you");
    openPanel();
    expect(dots()).toBe(0);

    // Server "Mark unread" on the Vault request restores red badge.
    act(() => setInboxEntries([{ ...vaultEntry, unread: true, readAt: new Date().toISOString() }]));
    expectBadge("1", "unread", "1 unread, 4 waiting for you");
    expect(dots()).toBe(1);
  });

  it("shows a reused approval or share request id with a newer createdAt as unread again", () => {
    const t1 = Date.now() - 180_000;
    const t2 = t1 + 60_000;
    mocks.overdue = [
      { id: "cmd-reuse", request: { command: "python3 a.py", programs: ["python3"], agentId: "main" }, createdAtMs: t1, expiresAtMs: Date.now() + 60_000 },
    ];
    mocks.shares = [{ requestId: "share-reuse", displayName: "Kim", shareName: "Lease", createdAt: t1 }];
    const first = renderBoth();
    openPanel();
    expectBadge("2", "unread", "2 unread, 2 waiting for you");

    openRow("approval:cmd-reuse");
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="Back to the Inbox"]')!);
    openRow("share:share-reuse");
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="Back to the Inbox"]')!);
    expectBadge("2", "waiting", "2 waiting for you");
    expect(dots()).toBe(0);

    // Same ids arrive with newer timestamps -> both must show unread again.
    first.unmount();
    mocks.overdue = [
      { id: "cmd-reuse", request: { command: "python3 b.py", programs: ["python3"], agentId: "main" }, createdAtMs: t2, expiresAtMs: Date.now() + 120_000 },
    ];
    mocks.shares = [{ requestId: "share-reuse", displayName: "Kim", shareName: "Lease", createdAt: t2 }];
    renderBoth();
    openPanel();
    expectBadge("2", "unread", "2 unread, 2 waiting for you");
    expect(dots()).toBe(2);
  });
});
