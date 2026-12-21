/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxSourcesContext, type InboxSourcesValue } from "@/components/inbox-unified/inbox-sources-context";
import { resetInboxPanelForTests, useInboxPanelState } from "@/lib/inbox/inbox-open";
import Alerts from "@/pages/Alerts";

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request, on: () => () => {} },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => {},
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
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
  ResponsiveTabHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResponsiveTab: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

vi.mock("@/lib/tab-routes", () => ({
  useTabRoute: () => ({ tab: "modes" as const, setTab: vi.fn() }),
}));

function mockAlertsGateway() {
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "notifications.channels.list") {
      return { ok: true, payload: { channels: [] } };
    }
    if (method === "contacts.operator.get") {
      return { ok: true, payload: { contact: { id: "contact_op", channels: [] } } };
    }
    if (method === "contacts.modes.list") {
      return {
        ok: true,
        payload: {
          contactId: "contact_op",
          modes: [
            {
              id: "current",
              contactId: "contact_op",
              name: "Current",
              builtIn: true,
              routing: {
                urgent: { channels: ["in-app"], strategy: "all-at-once" },
                normal: { channels: ["in-app"], strategy: "all-at-once" },
                low: { channels: [], strategy: "all-at-once" },
              },
              instructions: "",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
          active: {
            contactId: "contact_op",
            modeId: "current",
            modeName: "Current",
            setBy: { kind: "operator", label: "You" },
            setAt: "2026-12-01T00:00:00.000Z",
          },
        },
      };
    }
    if (method === "operator.listRequests") {
      return { ok: true, payload: { requests: [] } };
    }
    return { ok: true, payload: {} };
  });
}

function renderAlertsWithCount(needsYouCount: number | null) {
  const sources = { needsYouCount } as InboxSourcesValue;
  return render(
    <MemoryRouter initialEntries={["/admin/alerts"]}>
      <InboxSourcesContext.Provider value={sources}>
        <Alerts />
      </InboxSourcesContext.Provider>
    </MemoryRouter>,
  );
}

describe("Alerts page waiting-on-you Inbox line", () => {
  beforeEach(() => {
    mocks.request.mockReset();
    resetInboxPanelForTests();
    mockAlertsGateway();
  });

  afterEach(() => {
    cleanup();
    resetInboxPanelForTests();
  });

  it("shows one quiet line with the shared Needs-you count, omits waiting list controls, and opens the Inbox panel", async () => {
    const { result: panelState } = renderHook(() => useInboxPanelState());
    expect(panelState.current.open).toBe(false);

    renderAlertsWithCount(3);

    const line = await screen.findByTestId("alerts-inbox-link");
    expect(line).toHaveTextContent("3 waiting on you · Open Inbox");

    // No Waiting for you list or inline reply/answer controls remain on Alerts.
    expect(screen.queryByTestId("alerts-waiting-section")).toBeNull();
    expect(screen.queryByText(/Waiting for you/i)).toBeNull();
    expect(screen.queryByPlaceholderText(/Type your reply/i)).toBeNull();

    // Takes N from InboxSourcesContext without issuing an alerts-waiting request.
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("contacts.modes.list", expect.anything());
    });
    const alertsWaitingCalls = mocks.request.mock.calls.filter(
      ([method, params]) =>
        method === "operator.listRequests" &&
        (params as Record<string, unknown> | undefined)?.view === "alerts-waiting",
    );
    expect(alertsWaitingCalls).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }));
    expect(panelState.current.open).toBe(true);
    expect(panelState.current.entryId).toBeNull();
  });

  it("hides the line when the Needs-you count is 0", async () => {
    renderAlertsWithCount(0);

    await screen.findByTestId("active-mode-banner");
    expect(screen.queryByTestId("alerts-inbox-link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Inbox" })).toBeNull();
  });

  it("hides the line when the Needs-you count is unknown (null)", async () => {
    renderAlertsWithCount(null);

    await screen.findByTestId("active-mode-banner");
    expect(screen.queryByTestId("alerts-inbox-link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Inbox" })).toBeNull();
  });

  it("hides the line when rendered outside InboxSourcesProvider", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    await screen.findByTestId("active-mode-banner");
    expect(screen.queryByTestId("alerts-inbox-link")).toBeNull();
  });
});
