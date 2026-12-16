import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openWithPrompt: vi.fn(),
  claimAction: vi.fn(async () => ({
    requestId: "request-1",
    claimToken: "claim-token-1", // secret-scan-ok -- fake action lease
    claimedAt: "2026-07-18T00:00:00.000Z",
    leaseExpiresAt: "2026-07-18T00:02:00.000Z",
  })),
  finaliseAction: vi.fn(async () => undefined),
  releaseAction: vi.fn(async () => undefined),
  cancelRequest: vi.fn(async () => true),
  request: {
    id: "request-1",
    token: "token-1",
    question: "A request is waiting for review.",
    source: { kind: "agent", agentId: "passthrough" },
    urgency: "critical" as const,
    channels: ["in-app"],
    status: "pending" as const,
    createdAt: new Date().toISOString(),
    action: { kind: "open_path", path: "/manage/vault", label: "Open the page" } as { kind: "open_path"; path: string; label: string },
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway" }),
}));

vi.mock("@/gateway/execApprovals", () => ({
  // The hook's whole shape: the bell reads `overdue` (cards unanswered for two
  // minutes) and the list reads `expired`.
  useExecApprovals: () => ({
    approvals: [],
    overdue: [],
    expired: [],
    resolvingId: null,
    resolve: vi.fn(async () => true),
  }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({
    getJob: vi.fn(),
    startRun: vi.fn(),
  }),
  useOperatorInbox: () => ({
    messages: [],
    markRead: vi.fn(async () => true),
    markAllRead: vi.fn(async () => true),
  }),
  useOperatorRequests: () => ({
    requests: [mocks.request],
    respond: vi.fn(async () => true),
    cancel: mocks.cancelRequest,
    claimAction: mocks.claimAction,
    finaliseAction: mocks.finaliseAction,
    releaseAction: mocks.releaseAction,
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: mocks.openWithPrompt }),
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ projects: [], selectedProjectId: undefined }),
}));

vi.mock("@/lib/notification-groups", () => ({
  groupNotificationsByProject: (requests: unknown[], messages: unknown[]) => [
    {
      key: "system",
      name: "System",
      projectId: undefined,
      requests,
      messages,
    },
  ],
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/ui/switch", () => ({
  Switch: () => <input type="checkbox" aria-label="Toggle alert sound" />,
}));

import OperatorInbox from "@/components/OperatorInbox";

function Where() {
  const location = useLocation();
  return <span data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</span>;
}

function bell(path: string) {
  mocks.request.action = { kind: "open_path", path, label: "Open the page" };
  render(
    <MemoryRouter initialEntries={["/home"]}>
      <OperatorInbox />
      <Where />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open the page" }));
}

beforeEach(() => {
  cleanup();
  mocks.claimAction.mockClear();
  mocks.finaliseAction.mockClear();
  mocks.releaseAction.mockClear();
});

describe("the bell's open-a-page action", () => {
  // The path is written by an agent. One the browser reads as another site is refused before any claim.
  for (const path of ["/\\evil.example/x", "/\t/evil.example/x", "/x/..//evil.example/x", "//evil.example/x"]) {
    it(`refuses ${JSON.stringify(path)} before any claim, and stays put`, async () => {
      bell(path);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.claimAction).not.toHaveBeenCalled();
      expect(screen.getByTestId("where")).toHaveTextContent("/home");
    });
  }

  it("opens an app path as the browser resolves it, after the claim", async () => {
    bell("/x/../manage/vault?request=r1#top");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/manage/vault?request=r1#top"));
    expect(mocks.claimAction).toHaveBeenCalledWith("request-1");
    expect(mocks.finaliseAction).toHaveBeenCalledWith("request-1", "claim-token-1");
  });
});
