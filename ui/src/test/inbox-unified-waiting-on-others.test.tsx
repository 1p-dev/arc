import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Waiting on others in the unified Inbox (N-13, moved from the bell): asks the agents sent to someone else are a tab of
 * their own, shown only when there are any. The Inbox tab and the tray's count stay the operator's own.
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

import { openPanel, renderInboxApp, resetFakeInboxList, section, setInboxEntries, setInboxOthers, tray } from "./helpers/inbox-unified";

const created = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function request(id: string, question: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    token: `req-${id}`, // secret-scan-ok: synthetic test fixture token
    question,
    source: { kind: "flow", runId: "run-1", dispatchId: "disp-1", stepName: "confirm_order" },
    sender: { kind: "flow", id: "run-1", label: "confirm_order", runId: "run-1", stepName: "confirm_order" },
    urgency: "normal",
    channels: ["email"],
    status: "pending",
    createdAt: created(12),
    ...extra,
  };
}

const OWNER = request("owner-q1", "Owner question still first", { source: { kind: "agent", agentId: "main" }, sender: undefined, channels: ["in-app"] });

const OTHERS = [
  request("other-pending", "Approve final quote?", { recipientContactId: "contact_alice", recipientDisplayName: "Alice Customer", urgency: "urgent", createdAt: created(15) }),
  request("other-answered", "Confirm delivery address?", { recipientContactId: "contact_bob", recipientDisplayName: "Bob Teammate", status: "answered", createdAt: created(120) }),
];

const othersTab = () => screen.queryByRole("tab", { name: /Waiting on others/ }) ?? screen.queryByRole("button", { name: /Waiting on others/ });

beforeEach(() => {
  resetFakeInboxList();
});

describe("Inbox Waiting on others (N-13)", () => {
  it("shows no Waiting on others tab when nothing waits on anyone else", () => {
    setInboxEntries([OWNER]);
    renderInboxApp();
    openPanel();

    expect(othersTab()).toBeNull();
    expect(within(section("Needs you")).getByText("Owner question still first")).toBeInTheDocument();
  });

  it("keeps the Inbox and the tray's count the operator's own, and lists others' asks in their own tab", () => {
    setInboxEntries([OWNER]);
    setInboxOthers(OTHERS);
    renderInboxApp();
    // The tray counts only the owner's question, not Alice's pending ask.
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    openPanel();

    expect(within(section("Needs you")).getByText("Owner question still first")).toBeInTheDocument();
    expect(screen.queryByText("Approve final quote?")).toBeNull();

    const tab = othersTab();
    expect(tab).not.toBeNull();
    fireEvent.click(tab!);

    const list = screen.getByRole("region", { name: "Waiting on others" });
    expect(within(list).getByText("Approve final quote?")).toBeInTheDocument();
    expect(within(list).getByText("Confirm delivery address?")).toBeInTheDocument();
    expect(within(list).queryByText("Owner question still first")).toBeNull();
  });
});
