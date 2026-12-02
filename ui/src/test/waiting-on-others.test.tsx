import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorRequest } from "@/gateway/jobsApi";

const mocks = vi.hoisted(() => {
  const gatewayRequest = vi.fn();
  const listOperatorRequests = vi.fn();
  const cancelRequest = vi.fn(async () => true);
  const jobsApi = {
    getJob: vi.fn(),
    startRun: vi.fn(),
    listOperatorRequests,
  };
  return {
    gatewayRequest,
    gateway: { request: gatewayRequest },
    jobsApi,
    listOperatorRequests,
    cancelRequest,
    tabRoute: { tab: "modes" as "modes" | "channels" | "history" | "others", setTab: vi.fn() },
    ownerRequests: [] as OperatorRequest[],
    ownerNotices: [] as OperatorRequest[],
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/gateway/execApprovals", () => ({
  useExecApprovals: () => ({
    approvals: [],
    overdue: [],
    expired: [],
    resolvingId: null,
    resolve: vi.fn(async () => true),
  }),
  approvalProgramsOf: () => [],
  describeAlwaysAllow: () => ({ offered: false }),
  expiredApprovalMessage: () => "Expired",
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => mocks.jobsApi,
  useOperatorInbox: () => ({
    messages: [],
    markRead: vi.fn(async () => true),
    markAllRead: vi.fn(async () => true),
  }),
  useOperatorRequests: () => ({
    requests: mocks.ownerRequests,
    notices: mocks.ownerNotices,
    respond: vi.fn(async () => true),
    explain: vi.fn(async () => ({ ok: true, explained: true })),
    cancel: mocks.cancelRequest,
    markNoticesRead: vi.fn(async () => true),
    claimAction: vi.fn(),
    finaliseAction: vi.fn(),
    releaseAction: vi.fn(),
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => {},
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, projects: [] }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] } }),
}));

vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ requests: [] }),
  useRefreshShares: () => vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/components/PageShell", () => ({
  default: ({
    children,
    pageHeader,
    stickyHeader,
  }: {
    children?: ReactNode;
    pageHeader?: ReactNode;
    stickyHeader?: ReactNode;
  }) => (
    <div>
      {stickyHeader}
      {pageHeader}
      {children}
    </div>
  ),
}));

vi.mock("@/components/PageHeader", () => ({
  default: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock("@/components/ui/responsive-tab-header", () => ({
  ResponsiveTabHeader: ({ children }: { children?: ReactNode }) => <div role="tablist">{children}</div>,
  ResponsiveTab: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

vi.mock("@/lib/tab-routes", () => ({
  useTabRoute: () => mocks.tabRoute,
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({
    children,
    onOpenChange,
  }: {
    children: ReactNode;
    onOpenChange?: (open: boolean) => void;
  }) => (
    <div>
      <button type="button" data-testid="open-bell" onClick={() => onOpenChange?.(true)} />
      {children}
    </div>
  ),
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/ui/switch", () => ({
  Switch: () => <input type="checkbox" aria-label="Toggle alert sound" />,
}));

import OperatorInbox from "@/components/OperatorInbox";
import Alerts from "@/pages/Alerts";

function makeRequest(overrides: Partial<OperatorRequest> & Pick<OperatorRequest, "id" | "question">): OperatorRequest {
  return {
    token: `req-${overrides.id}`, // secret-scan-ok: synthetic test fixture token
    source: { kind: "flow", runId: "run-1", dispatchId: "disp-1", stepName: "confirm_order" },
    sender: { kind: "flow", id: "run-1", label: "confirm_order", runId: "run-1", stepName: "confirm_order" },
    urgency: "normal",
    channels: ["email"],
    status: "pending",
    createdAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    ...overrides,
  };
}

const SAMPLE_OTHER_ITEMS: OperatorRequest[] = [
  makeRequest({
    id: "other-pending",
    question: "Approve final quote?",
    recipientContactId: "contact_alice",
    recipientDisplayName: "Alice Customer",
    urgency: "urgent",
    reason: "Order ships at 17:00",
    channels: ["email"],
    status: "pending",
    createdAt: new Date(Date.now() - 15 * 60_000).toISOString(),
  }),
  makeRequest({
    id: "other-answered",
    question: "Confirm delivery address?",
    recipientContactId: "contact_bob",
    recipientDisplayName: "Bob Teammate",
    urgency: "normal",
    channels: ["telegram"],
    status: "answered",
    answer: "42 Harbor Road",
    createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  }),
  makeRequest({
    id: "other-timed-out",
    question: "Sign off staging deploy?",
    recipientContactId: "contact_carol",
    recipientDisplayName: "Carol Ops",
    urgency: "low",
    channels: ["slack"],
    status: "timed_out",
    createdAt: new Date(Date.now() - 26 * 3600_000).toISOString(),
  }),
  makeRequest({
    id: "other-cancelled",
    question: "Review superseded invoice?",
    recipientContactId: "contact_dan",
    recipientDisplayName: "Dan Billing",
    urgency: "normal",
    channels: ["whatsapp"],
    status: "cancelled",
    createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  }),
];

describe("Waiting on others UI view (N-13)", () => {
  beforeEach(() => {
    mocks.gatewayRequest.mockReset();
    mocks.listOperatorRequests.mockReset();
    mocks.cancelRequest.mockClear();
    mocks.tabRoute.tab = "modes";
    mocks.tabRoute.setTab.mockReset();
    mocks.ownerRequests = [];
    mocks.ownerNotices = [];
  });

  it("hides Waiting on others tab on Alerts page for single-person installs with no third-party items", async () => {
    mocks.gatewayRequest.mockImplementation(async (method: string) => {
      if (method === "notifications.channels.list") {
        return { ok: true, payload: { declarations: [] } };
      }
      if (method === "contacts.modes.get") {
        return { ok: true, payload: { contactId: "c_op", active: null, modes: [] } };
      }
      if (method === "contacts.operator.get") {
        return { ok: true, payload: { contact: { id: "c_op", channels: [] }, cardChannels: [] } };
      }
      if (method === "operator.listRequests") {
        return { ok: true, payload: { requests: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    await screen.findByRole("heading", { name: "Modes & routing" });
    await waitFor(() => {
      expect(mocks.gatewayRequest).toHaveBeenCalledWith("operator.listRequests", {
        recipient: "others",
        limit: 50,
      });
    });
    expect(screen.queryByText(/Waiting on others/i)).toBeNull();
  });

  it("renders empty state when viewing Alerts Waiting on others tab with no third-party items", async () => {
    mocks.tabRoute.tab = "others";
    mocks.gatewayRequest.mockImplementation(async (method: string) => {
      if (method === "notifications.channels.list") {
        return { ok: true, payload: { declarations: [] } };
      }
      if (method === "contacts.modes.get") {
        return { ok: true, payload: { contactId: "c_op", active: null, modes: [] } };
      }
      if (method === "contacts.operator.get") {
        return { ok: true, payload: { contact: { id: "c_op", channels: [] }, cardChannels: [] } };
      }
      if (method === "operator.listRequests") {
        return { ok: true, payload: { requests: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts/others"]}>
        <Alerts />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("waiting-on-others-empty")).toHaveTextContent("Nothing waiting on others");
  });

  it("renders pending, answered, timed-out, and cancelled items on Alerts Waiting on others tab", async () => {
    mocks.tabRoute.tab = "others";
    mocks.gatewayRequest.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.channels.list") {
        return { ok: true, payload: { declarations: [] } };
      }
      if (method === "contacts.modes.get") {
        return { ok: true, payload: { contactId: "c_op", active: null, modes: [] } };
      }
      if (method === "contacts.operator.get") {
        return { ok: true, payload: { contact: { id: "c_op", channels: [] }, cardChannels: [] } };
      }
      if (method === "operator.listRequests") {
        if (params?.recipient === "others") {
          return { ok: true, payload: { requests: SAMPLE_OTHER_ITEMS } };
        }
        return { ok: true, payload: { requests: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts/others"]}>
        <Alerts />
      </MemoryRouter>,
    );

    const list = await screen.findByTestId("waiting-on-others-list");
    const pendingRow = list.querySelector('[data-waiting-on-other-item="other-pending"]') as HTMLElement;
    expect(pendingRow).not.toBeNull();
    expect(pendingRow).toHaveTextContent("Alice Customer");
    expect(pendingRow).toHaveTextContent("Approve final quote?");
    expect(within(pendingRow).getByTestId("waiting-other-reason")).toHaveTextContent("Urgent: Order ships at 17:00");
    expect(within(pendingRow).getByTestId("waiting-other-channel")).toHaveTextContent("email");
    expect(within(pendingRow).getByTestId("waiting-other-level")).toHaveTextContent("Urgent");
    expect(within(pendingRow).getByTestId("waiting-other-age")).toHaveTextContent("15m ago");
    expect(within(pendingRow).getByTestId("waiting-other-status")).toHaveTextContent("Waiting");

    const answeredRow = list.querySelector('[data-waiting-on-other-item="other-answered"]') as HTMLElement;
    expect(answeredRow).toHaveTextContent("Bob Teammate");
    expect(answeredRow).toHaveTextContent("Reply: 42 Harbor Road");
    expect(within(answeredRow).getByTestId("waiting-other-channel")).toHaveTextContent("telegram");
    expect(within(answeredRow).getByTestId("waiting-other-level")).toHaveTextContent("Normal");
    expect(within(answeredRow).getByTestId("waiting-other-status")).toHaveTextContent("Answered");

    const timedOutRow = list.querySelector('[data-waiting-on-other-item="other-timed-out"]') as HTMLElement;
    expect(timedOutRow).toHaveTextContent("Carol Ops");
    expect(within(timedOutRow).getByTestId("waiting-other-channel")).toHaveTextContent("slack");
    expect(within(timedOutRow).getByTestId("waiting-other-level")).toHaveTextContent("Low");
    expect(within(timedOutRow).getByTestId("waiting-other-status")).toHaveTextContent("Timed out");

    const cancelledRow = list.querySelector('[data-waiting-on-other-item="other-cancelled"]') as HTMLElement;
    expect(cancelledRow).toHaveTextContent("Dan Billing");
    expect(within(cancelledRow).getByTestId("waiting-other-channel")).toHaveTextContent("whatsapp");
    expect(within(cancelledRow).getByTestId("waiting-other-status")).toHaveTextContent("Cancelled");
  });

  it("shows zero clutter in OperatorInbox bell when no third-party items exist", async () => {
    mocks.listOperatorRequests.mockResolvedValue([]);
    mocks.ownerRequests = [
      makeRequest({
        id: "owner-q1",
        question: "Owner-only question?",
        source: { kind: "agent", agentId: "main" },
        channels: ["in-app"],
      }),
    ];

    render(
      <MemoryRouter>
        <OperatorInbox />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mocks.listOperatorRequests).toHaveBeenCalledWith({ recipient: "others", limit: 30 });
    });
    expect(screen.queryByTestId("operator-inbox-view-tabs")).toBeNull();
    expect(screen.getByText("Owner-only question?")).toBeInTheDocument();
  });

  it("defaults OperatorInbox to owner inbox, switches to Waiting on others, and isolates bell badge and Mark all read", async () => {
    mocks.listOperatorRequests.mockResolvedValue(SAMPLE_OTHER_ITEMS);
    mocks.ownerRequests = [
      makeRequest({
        id: "owner-q1",
        question: "Owner question still first",
        source: { kind: "agent", agentId: "main" },
        channels: ["in-app"],
      }),
    ];

    render(
      <MemoryRouter>
        <OperatorInbox />
      </MemoryRouter>,
    );

    const tabs = await screen.findByTestId("operator-inbox-view-tabs");
    // Default view stays the owner's own inbox; badge counts only the 1 owner question (not Alice's pending ask).
    expect(screen.getByText("Owner question still first")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Needs attention (1 alerts)" })).toBeInTheDocument();

    // Mark all read only cancels owner's own request, never third-party items.
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    expect(mocks.cancelRequest).toHaveBeenCalledTimes(1);
    expect(mocks.cancelRequest).toHaveBeenCalledWith("owner-q1");

    // Switching to Waiting on others shows pending/answered/timed_out/cancelled third-party items.
    fireEvent.click(within(tabs).getByRole("tab", { name: /Waiting on others/i }));
    const list = await screen.findByTestId("waiting-on-others-list");
    expect(list).toHaveTextContent("Alice Customer");
    expect(list).toHaveTextContent("Bob Teammate");
    expect(list).toHaveTextContent("Carol Ops");
    expect(list).toHaveTextContent("Dan Billing");
    expect(screen.queryByText("Owner question still first")).toBeNull();
  });
});
