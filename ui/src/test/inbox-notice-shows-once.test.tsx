/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  phone: false,
  width: 1440,
  expiredApprovals: [] as Array<Record<string, unknown>>,
  messages: [] as Array<Record<string, unknown>>,
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    id: "gateway",
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: {} })),
    on: (event: string, handler: (payload: unknown) => void) => {
      let set = state.listeners.get(event);
      if (!set) {
        set = new Set();
        state.listeners.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  }),
}));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({
    approvals: [],
    overdue: [],
    expired: state.expiredApprovals,
    resolvingId: null,
    resolve: vi.fn(),
  }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [{ id: "main", name: "Assistant" }] }, loading: false, error: null }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: vi.fn(async () => null) }),
  useOperatorInbox: () => ({ messages: state.messages, markRead: vi.fn(async () => true) }),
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
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.phone }));
vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId, onBack }: { entryId: string; onBack: () => void }) => (
    <div data-testid="entry" data-entry-id={entryId}>
      <button type="button" onClick={onBack}>
        Close entry
      </button>
    </div>
  ),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { toast } from "sonner";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import InboxRoute from "@/pages/Inbox";
import { fakeDismiss, fakeUndoDismiss, resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function notice(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    token: `tok-${id}`, // secret-scan-ok: synthetic test fixture token
    question: title,
    source: { kind: "system", id: "arc-update", label: "Arc" },
    urgency: "normal",
    channels: ["web_ui"],
    status: "pending",
    expectReply: false,
    unread: true,
    tags: ["source:system", "kind:notice", "recipient:operator"],
    createdAt: ago(10),
    updatedAt: ago(10),
    revision: 1,
    ...extra,
  };
}

function question(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    token: `tok-${id}`, // secret-scan-ok: synthetic test fixture token
    question: title,
    source: { kind: "agent", agentId: "main", displayName: "Assistant" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    unread: true,
    tags: ["source:agent", "kind:question", "recipient:operator"],
    createdAt: ago(20),
    updatedAt: ago(20),
    revision: 1,
    ...extra,
  };
}

function App({ path = "/inbox" }: { path?: string } = {}) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <InboxSourcesProvider>
        <Routes>
          <Route path="/inbox" element={<InboxRoute />} />
          <Route path="/inbox/:segment" element={<InboxRoute />} />
        </Routes>
      </InboxSourcesProvider>
    </MemoryRouter>
  );
}

const rowEl = (itemId: string) => document.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(itemId)}"]`);
const rowMainBtn = (itemId: string) => rowEl(itemId)?.querySelector<HTMLButtonElement>("button") ?? null;
const section = (name: "Needs you" | "Updates") => screen.getByRole("region", { name });

const rectDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");

beforeEach(() => {
  state.phone = false;
  state.width = 1440;
  state.expiredApprovals = [];
  state.messages = [];
  state.listeners.clear();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  resetFakeInboxList();
  resetInboxPanelForTests();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const width = this.hasAttribute("data-inbox-page") ? state.width : 0;
    return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
  };
});

afterEach(() => {
  if (rectDescriptor) Object.defineProperty(Element.prototype, "getBoundingClientRect", rectDescriptor);
});

describe("a notice shows once in the Inbox list", () => {
  it("keeps an open notice row in Updates as read across refreshes and drops it when moving on, while a question stays", async () => {
    const q1 = question("q-1", "Merge the fix?");
    const n1 = notice("n-1", "Arc 4.1.2 is out");
    setInboxEntries([q1, n1]);
    render(<App />);

    expect(rowEl("entry:n-1")).not.toBeNull();
    expect(rowMainBtn("entry:n-1")?.getAttribute("aria-label")).toMatch(/^Unread:/);

    // Open the notice.
    act(() => void fireEvent.click(rowMainBtn("entry:n-1")!));
    await waitFor(() => expect(screen.getByTestId("entry")).toHaveAttribute("data-entry-id", "n-1"));

    // Server refresh drops the settled read notice from Waiting: the row stays pinned in Updates and turns read.
    act(() => setInboxEntries([q1]));
    expect(rowEl("entry:n-1")).not.toBeNull();
    expect(rowMainBtn("entry:n-1")).not.toHaveAttribute("aria-label");

    // Another refresh while still on the notice still keeps its row in place.
    act(() => setInboxEntries([q1]));
    expect(rowEl("entry:n-1")).not.toBeNull();

    // Move on to the question: the read notice leaves the list immediately, while the question stays.
    act(() => void fireEvent.click(rowMainBtn("entry:q-1")!));
    await waitFor(() => expect(screen.getByTestId("entry")).toHaveAttribute("data-entry-id", "q-1"));
    expect(rowEl("entry:n-1")).toBeNull();
    expect(rowEl("entry:q-1")).not.toBeNull();
  });

  it("lets Mark unread win while still on the notice so it stays in Updates when moving on", async () => {
    const q1 = question("q-1", "Merge the fix?");
    const n1 = notice("n-1", "Arc 4.1.2 is out");
    setInboxEntries([q1, n1]);
    render(<App />);

    act(() => void fireEvent.click(rowMainBtn("entry:n-1")!));
    await waitFor(() => expect(screen.getByTestId("entry")).toHaveAttribute("data-entry-id", "n-1"));
    act(() => setInboxEntries([q1]));
    expect(rowMainBtn("entry:n-1")).not.toHaveAttribute("aria-label");

    // Mark unread puts it back in the server list with unread: true.
    act(() => setInboxEntries([q1, { ...n1, status: "cancelled", cancelReason: "notice_read", unread: true }]));
    expect(rowMainBtn("entry:n-1")?.getAttribute("aria-label")).toMatch(/^Unread:/);

    // Move on to the question: the marked-unread notice stays in Updates.
    act(() => void fireEvent.click(rowMainBtn("entry:q-1")!));
    await waitFor(() => expect(screen.getByTestId("entry")).toHaveAttribute("data-entry-id", "q-1"));
    expect(rowEl("entry:n-1")).not.toBeNull();
    expect(rowMainBtn("entry:n-1")?.getAttribute("aria-label")).toMatch(/^Unread:/);
  });

  it("shows the row Dismiss cross only on Updates notices, never on Needs you, staying asks, approvals or mail", () => {
    state.expiredApprovals = [
      {
        id: "appr-exp",
        createdAtMs: Date.now() - 120_000,
        expiresAtMs: Date.now() - 60_000,
        request: { command: "ls -la", agentId: "main" },
      },
    ];
    state.messages = [
      {
        id: "mail-1",
        jobId: "job-1",
        fromAgentId: "main",
        toAgentId: "operator",
        subject: "Job summary",
        bodyPreview: "Done",
        sentAt: ago(5),
        readBy: [],
      },
    ];
    setInboxEntries([
      question("q-1", "Needs answer?"),
      notice("n-1", "Arc 4.1.2 is out"),
      notice("n-restore", "Your model was switched", {
        action: { kind: "restore_settings", label: "Restore my settings" },
      }),
      notice("n-job", "Review job output", {
        source: { kind: "job", jobId: "j-1", displayName: "Nightly" },
        action: { kind: "open_path", label: "Open job", path: "/jobs/j-1" },
      }),
      notice("n-vault", "Vault access", {
        vaultRequest: { kind: "access", id: "va-1" },
        status: "cancelled",
        cancelReason: "access_request_expired",
      }),
    ]);
    render(<App />);

    // Plain Updates notice and pending job ask get the Dismiss cross (hidden until hover/focus on desktop).
    const noticeCross = within(rowEl("entry:n-1")!).getByRole("button", { name: "Dismiss Arc 4.1.2 is out" });
    expect(noticeCross.className).toContain("opacity-0");
    expect(noticeCross.className).toContain("group-hover:opacity-100");
    expect(noticeCross.className).toContain("group-focus-within:opacity-100");
    expect(within(rowEl("entry:n-job")!).getByRole("button", { name: "Dismiss Review job output" })).toBeTruthy();

    // Excluded kinds never get a Dismiss cross.
    expect(within(rowEl("entry:q-1")!).queryByRole("button", { name: /^Dismiss / })).toBeNull();
    expect(within(rowEl("entry:n-restore")!).queryByRole("button", { name: /^Dismiss / })).toBeNull();
    expect(within(rowEl("entry:n-vault")!).queryByRole("button", { name: /^Dismiss / })).toBeNull();
    expect(within(rowEl("approval:appr-exp")!).queryByRole("button", { name: /^Dismiss / })).toBeNull();
    expect(within(rowEl("mail:mail-1")!).queryByRole("button", { name: /^Dismiss / })).toBeNull();
    expect(within(section("Needs you")).queryByRole("button", { name: /^Dismiss / })).toBeNull();
  });

  it("gives the row Dismiss cross a visible 44px touch target on /inbox as a page at phone width", () => {
    state.phone = true;
    state.width = 390;
    setInboxEntries([notice("n-1", "Arc 4.1.2 is out")]);
    render(<App path="/inbox" />);

    const cross = within(rowEl("entry:n-1")!).getByRole("button", { name: "Dismiss Arc 4.1.2 is out" });
    expect(cross.className).toContain("h-11");
    expect(cross.className).toContain("w-11");
    expect(cross.className).toContain("opacity-100");
    expect(rowMainBtn("entry:n-1")?.className).toContain("pr-11");
  });

  it("dismisses an unopened notice from the row cross without opening it, passes its id to Undo, and only says an agent will be told when it has a chat", async () => {
    setInboxEntries([
      notice("n-sys", "Suggested chat from Arc", {
        source: { kind: "agent", agentId: "system" },
        action: { kind: "open_chat", agentId: "main", prompt: "Try it.", label: "Open chat" },
      }),
      notice("n-agent", "Build finished", {
        source: { kind: "agent", agentId: "main", displayName: "Assistant", sessionKey: "agent:main:aa:chat-1" },
      }),
    ]);
    render(<App />);

    // Arc's suggested chat (agentId: "system", no chat): plain "Dismissed", never "will be told".
    await act(async () => {
      fireEvent.click(within(rowEl("entry:n-sys")!).getByRole("button", { name: "Dismiss Suggested chat from Arc" }));
    });
    expect(screen.queryByTestId("entry")).toBeNull();
    expect(fakeDismiss).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      "Dismissed",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
    );
    const [, opts] = vi.mocked(toast).mock.calls[0] as unknown as [string, { action: { onClick: () => void } }];
    await act(async () => {
      opts.action.onClick();
    });
    expect(fakeUndoDismiss).toHaveBeenCalledWith("n-sys");

    // Agent notice with a chat: says "<name> will be told in 10s".
    vi.mocked(toast).mockClear();
    await act(async () => {
      fireEvent.click(within(rowEl("entry:n-agent")!).getByRole("button", { name: "Dismiss Build finished" }));
    });
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      "Dismissed · Assistant will be told in 10s",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
    );
  });

  it("moves on without calling dismiss when the row cross is clicked on an already-open read notice", async () => {
    const q1 = question("q-1", "Merge the fix?");
    const n1 = notice("n-1", "Arc 4.1.2 is out");
    setInboxEntries([q1, n1]);
    render(<App />);

    act(() => void fireEvent.click(rowMainBtn("entry:n-1")!));
    await waitFor(() => expect(screen.getByTestId("entry")).toHaveAttribute("data-entry-id", "n-1"));
    act(() => setInboxEntries([q1]));

    const cross = within(rowEl("entry:n-1")!).getByRole("button", { name: "Dismiss Arc 4.1.2 is out" });
    await act(async () => {
      fireEvent.click(cross);
    });
    expect(fakeDismiss).not.toHaveBeenCalled();
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
    expect(screen.queryByTestId("entry")).toBeNull();
    expect(rowEl("entry:n-1")).toBeNull();
  });
});
