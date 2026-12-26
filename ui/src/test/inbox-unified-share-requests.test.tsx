import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, requestRow, type FakeGateway } from "./helpers/sharing-fixtures";

/**
 * Share join requests in the unified Inbox (moved from the bell; shared-documents D6, Q5, findings 12, 19, 20): each
 * pending request is a Needs you row, counted on the tray; opening it gives the share card's Approve and No, which
 * answer through the person-only `shares.requests.answer`, and nothing is answered without a press.
 */
const mocks = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
  navigateInProject: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));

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

vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null }),
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => mocks.navigateInProject,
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

import { resetSharesStoreForTest } from "@/components/sharing/shares-store";
import { openPanel, openRow, renderInboxApp, resetFakeInboxList, row, section, tray } from "./helpers/inbox-unified";

function renderWith(requests: Array<Record<string, unknown>>) {
  mocks.gateway = fakeGateway((method) =>
    method === "shares.requests.list"
      ? { ok: true, requests }
      : method === "shares.requests.answer"
        ? { ok: true, request: { ...requests[0], state: "approved" } }
        : { ok: true },
  );
  return renderInboxApp();
}

beforeEach(() => {
  resetSharesStoreForTest();
  resetFakeInboxList();
  mocks.navigateInProject.mockClear();
});
afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
});

describe("Inbox share join requests", () => {
  it("lists each pending request under Needs you, with the asker and the share", async () => {
    renderWith([requestRow({ requestId: "r1" }), requestRow({ requestId: "r2", displayName: "Kim", host: "kim.example" })]);
    openPanel();
    await waitFor(() => expect(row("share:r1")).not.toBeNull());
    const needs = section("Needs you");
    expect(within(needs).getByText("Sam")).toBeInTheDocument();
    expect(within(needs).getByText("Kim")).toBeInTheDocument();
    expect(row("share:r2")).toHaveTextContent("Asks to join the chat “Lease”");
    expect(row("share:r2")).toHaveTextContent("From kim.example");
  });

  it("counts as needing the operator on the tray", async () => {
    renderWith([requestRow()]);
    await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you"));
  });

  it("opens with Approve and No, and Approve calls the person-only answer; nothing is answered without a press", async () => {
    renderWith([requestRow({ requestId: "r1" })]);
    openPanel();
    await waitFor(() => expect(row("share:r1")).not.toBeNull());
    openRow("share:r1");

    const detail = document.querySelector<HTMLElement>('[data-inbox-share-request="r1"]')!;
    expect(detail).not.toBeNull();
    expect(within(detail).getByRole("button", { name: /^No$/ })).toBeInTheDocument();
    expect(mocks.gateway.calls("shares.requests.answer")).toHaveLength(0);

    await act(async () => {
      fireEvent.click(within(detail).getByRole("button", { name: /Approve/ }));
    });
    expect(mocks.gateway.calls("shares.requests.answer")).toEqual([{ requestId: "r1", answer: "approve" }]);
  });

  it("opens the shared chat from the request", async () => {
    renderWith([requestRow({ requestId: "r1" })]);
    openPanel();
    await waitFor(() => expect(row("share:r1")).not.toBeNull());
    openRow("share:r1");
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    expect(mocks.navigateInProject).toHaveBeenCalledWith("/chat/agent/mai/main/dash-1", undefined);
  });

  it("lists no row and counts nothing when no request waits", async () => {
    renderWith([]);
    await waitFor(() => expect(mocks.gateway.calls("shares.requests.list")).toHaveLength(1));
    expect(tray()).toHaveAccessibleName("Inbox");
    openPanel();
    expect(document.querySelector('[data-inbox-row^="share:"]')).toBeNull();
  });
});
