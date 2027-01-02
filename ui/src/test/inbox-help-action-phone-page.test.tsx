/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A Help (`site_assist`) notice on the phone Inbox page, wired through the real `InboxPage`, `InboxView`,
 * `InboxEntryView`, `useInboxEntry`, `useJobsApi`, and `useOperatorActionRunner`:
 * - tapping the row opens `/inbox/<id>` without sending Help's prompt;
 * - pressing the entry's button sends Help's prompt once and does not go back in history (which would pop Help's
 *   mobile drawer back-layer and close Help immediately);
 * - settling the entry after finalisation leaves `/inbox/<id>` on screen under Help without navigating back or
 *   advancing to the next waiting entry.
 */
const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  calls: [] as Array<{ method: string; params: Record<string, unknown> | undefined }>,
  currentRequest: null as Record<string, unknown> | null,
  onFinalised: null as (() => void) | null,
  openWithPrompt: vi.fn(),
  toastError: vi.fn(),
}));

const gateway = vi.hoisted(() => ({
  id: "gateway",
  status: "connected",
  request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
    mocks.calls.push({ method, params });
    if (method === "chat.queue.held") return { ok: true, payload: { items: [] } };
    if (method === "operator.markNoticesRead") return { ok: true, payload: { marked: 1 } };
    if (method === "operator.inboxThread" || method === "operator.inboxThreadAll") {
      return {
        ok: true,
        payload: {
          id: typeof mocks.currentRequest?.id === "string" ? mocks.currentRequest.id : "help-1",
          revision: 1,
          unread: false,
          body: null,
          messages: [],
          request: mocks.currentRequest,
        },
      };
    }
    if (method === "operator.claimAction") {
      return {
        ok: true,
        payload: {
          claim: {
            requestId: typeof params?.requestId === "string" ? params.requestId : "help-1",
            claimToken: "claim-token-help-1", // secret-scan-ok -- fake action lease
            claimedAt: "2026-12-29T06:00:00.000Z",
            leaseExpiresAt: "2026-12-29T06:02:00.000Z",
          },
        },
      };
    }
    if (method === "operator.finaliseAction") {
      mocks.currentRequest = {
        ...mocks.currentRequest,
        status: "cancelled",
        cancelReason: "action_opened",
        cancelledAt: "2026-12-29T06:01:00.000Z",
      };
      mocks.onFinalised?.();
      for (const handler of mocks.listeners.get("arc.changed") ?? []) {
        handler({ what: "session", reason: "question" });
      }
      return { ok: true, payload: {} };
    }
    return { ok: true, payload: {} };
  }),
  on: (event: string, handler: (payload: unknown) => void) => {
    const existing = mocks.listeners.get(event);
    const set = existing ?? new Set<(payload: unknown) => void>();
    if (!existing) mocks.listeners.set(event, set);
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  },
  onStatus: () => () => {},
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
}));
vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => ({ active: null, modes: [], refresh: vi.fn(async () => undefined) }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false, error: null }),
  useAgentList: () => [],
}));
vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ loaded: true, requests: [] }),
  useRefreshShares: () => vi.fn(),
}));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: false, scopeProjectId: undefined, lastProjectId: undefined }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: mocks.openWithPrompt }),
}));
vi.mock("@/contexts/ChatModelContext", () => ({
  ChatModelProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/assistant-ui/thread", () => ({
  default: (props: { emptyNotice?: ReactNode; leading?: ReactNode; readOnly?: boolean; readOnlyNotice?: ReactNode }) => (
    <div data-testid="thread" data-read-only={String(Boolean(props.readOnly))}>
      {props.emptyNotice ?? props.leading}
      {props.readOnly ? <div role="note">{props.readOnlyNotice}</div> : null}
    </div>
  ),
}));
vi.mock("@/components/ui-cards/chat/UiCardEntry", () => ({ UiCardEntry: () => null }));
vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));
vi.mock("@/lib/inbox/useInboxList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/inbox/useInboxList")>()),
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: mocks.toastError, success: vi.fn() }) }));

import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
// InboxView loads InboxEntryView through lazyWithRetry; import it at collection so the cold transform of its module
// graph runs outside Testing Library's 1 s findByRole budget while InboxView still goes through lazyWithRetry and
// Suspense against the cached module.
import "@/components/inbox-unified/InboxEntryView";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import InboxRoute from "@/pages/Inbox";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const HELP_PROMPT = "Fix passthrough model routing now.";
const HELP_NOTICE = {
  id: "help-1",
  token: "token-help-1", // secret-scan-ok -- synthetic test fixture
  question: "Passthrough has no valid model. Fix its model routing now.",
  source: { kind: "agent", agentId: "passthrough" },
  urgency: "urgent",
  reason: "Background services model is unavailable.",
  channels: ["in-app"],
  status: "pending",
  expectReply: false,
  inboxKind: "notice",
  createdAt: "2026-12-29T06:00:00.000Z",
  action: { kind: "site_assist", prompt: HELP_PROMPT, label: "Fix with Arc" },
};

const OTHER_WAITING = {
  id: "other-q",
  token: "token-other-q", // secret-scan-ok -- synthetic test fixture
  question: "Approve the release?",
  source: { kind: "agent", agentId: "main" },
  urgency: "normal",
  channels: ["in-app"],
  status: "pending",
  expectReply: true,
  tags: ["source:agent", "kind:question", "recipient:operator"],
  createdAt: "2026-12-29T05:55:00.000Z",
  updatedAt: "2026-12-29T05:55:00.000Z",
  revision: 1,
};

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

function PhoneInboxApp() {
  return (
    <MemoryRouter initialEntries={["/before", "/inbox"]} initialIndex={1}>
      <InboxSourcesProvider>
        <Where />
        <BrowserBack />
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
const rowButton = (id: string) => document.querySelector<HTMLButtonElement>(`[data-inbox-row="entry:${id}"] button`)!;

beforeEach(() => {
  resetFakeInboxList();
  resetInboxPanelForTests();
  mocks.listeners.clear();
  mocks.calls = [];
  mocks.currentRequest = { ...HELP_NOTICE };
  mocks.onFinalised = null;
  mocks.openWithPrompt.mockClear();
  mocks.toastError.mockClear();
  gateway.request.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => cleanup());

describe("Help (site_assist) notice on the phone Inbox page through the real action runner", () => {
  it("opens the entry on row tap, sends Help's prompt once on button press without going back in history, and stays put when the entry settles", async () => {
    setInboxEntries([HELP_NOTICE]);
    mocks.onFinalised = () => setInboxEntries([]);
    render(<PhoneInboxApp />);

    expect(where()).toBe("/inbox");
    fireEvent.click(rowButton("help-1"));

    const helpBtn = await screen.findByRole("button", { name: "Fix with Arc" }, { timeout: 5000 });
    expect(where()).toBe("/inbox/help-1");
    expect(mocks.openWithPrompt).not.toHaveBeenCalled();
    expect(mocks.calls.filter((c) => c.method === "operator.claimAction")).toHaveLength(0);

    fireEvent.click(helpBtn);

    await waitFor(() => expect(mocks.openWithPrompt).toHaveBeenCalledTimes(1));
    expect(mocks.openWithPrompt).toHaveBeenCalledWith(HELP_PROMPT, { forceSend: true });
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.calls.filter((c) => c.method === "operator.claimAction")).toHaveLength(1);
    expect(mocks.calls.filter((c) => c.method === "operator.finaliseAction")).toHaveLength(1);
    expect(mocks.calls.filter((c) => c.method === "operator.releaseAction")).toHaveLength(0);
    expect(where()).toBe("/inbox/help-1");

    // Once the finalised entry re-reads as settled, it stays under Help instead of popping back to /inbox.
    const outcome = await screen.findByTestId("inbox-entry-outcome", {}, { timeout: 3000 });
    expect(outcome.textContent).toContain("Opened");
    expect(screen.queryByRole("button", { name: "Fix with Arc" })).toBeNull();
    expect(where()).toBe("/inbox/help-1");
    expect(mocks.openWithPrompt).toHaveBeenCalledTimes(1);

    // One Back still returns to /inbox, proving nothing popped /inbox/help-1 off history earlier.
    fireEvent.click(screen.getByTestId("browser-back"));
    expect(where()).toBe("/inbox");
  });

  it("does not auto-advance to another waiting entry when a Help notice settles on the phone page", async () => {
    setInboxEntries([HELP_NOTICE, OTHER_WAITING]);
    mocks.onFinalised = () => setInboxEntries([OTHER_WAITING]);
    render(<PhoneInboxApp />);

    fireEvent.click(rowButton("help-1"));
    const helpBtn = await screen.findByRole("button", { name: "Fix with Arc" }, { timeout: 5000 });
    expect(where()).toBe("/inbox/help-1");

    fireEvent.click(helpBtn);

    await waitFor(() => expect(mocks.openWithPrompt).toHaveBeenCalledTimes(1));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.calls.filter((c) => c.method === "operator.releaseAction")).toHaveLength(0);
    const outcome = await screen.findByTestId("inbox-entry-outcome", {}, { timeout: 3000 });
    expect(outcome.textContent).toContain("Opened");
    expect(where()).toBe("/inbox/help-1");
    expect(mocks.openWithPrompt).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("browser-back"));
    expect(where()).toBe("/inbox");
  });
});
