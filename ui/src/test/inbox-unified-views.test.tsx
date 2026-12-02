/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AlertsHistoryPanel } from "@/components/notifications/AlertsHistoryPanel";
import { AlertsWaitingSection } from "@/components/notifications/AlertsWaitingSection";
import type { InboxFacetCounts, OperatorRequest } from "@/gateway/jobsApi";

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

function makeRequest(overrides: Partial<OperatorRequest> = {}): OperatorRequest {
  return {
    id: overrides.id ?? "req-1",
    token: overrides.token ?? "k-1", // secret-scan-ok: synthetic test fixture
    question: overrides.question ?? "Approve deployment?",
    source: overrides.source ?? { kind: "agent", agentId: "main" },
    urgency: overrides.urgency ?? "normal",
    channels: overrides.channels ?? ["in-app"],
    status: overrides.status ?? "answered",
    inboxKind: overrides.inboxKind ?? "question",
    tags: overrides.tags ?? ["source:agent", "kind:question", "recipient:operator"],
    createdAt: overrides.createdAt ?? "2026-12-01T12:00:00.000Z",
    ...overrides,
  };
}

const SAMPLE_COUNTS: InboxFacetCounts = {
  total: 3,
  presets: {
    all: 3,
    questions: 2,
    notices: 1,
    flows: 0,
    agents: 3,
  },
  tags: {
    "kind:question": 2,
    "kind:notice": 1,
    "source:flow": 0,
    "source:agent": 3,
  },
};

describe("AlertsHistoryPanel unified tag-filtered view (N-12)", () => {
  beforeEach(() => {
    mocks.request.mockReset();
  });

  it("renders indexed preset counts, empty filter state, Load more cursor paging, and Retry without clearing rows", async () => {
    const row1 = makeRequest({
      id: "h-1",
      question: "Deploy hotfix now?",
      urgency: "urgent",
      reason: "Production error rate spiking.",
      status: "answered",
      answer: "Yes",
      answeredVia: "telegram",
      createdAt: "2026-12-01T12:02:00.000Z",
    });
    const row2 = makeRequest({
      id: "h-2",
      question: "Nightly backup finished",
      urgency: "low",
      status: "cancelled",
      expectReply: false,
      inboxKind: "notice",
      tags: ["source:agent", "kind:notice", "recipient:operator"],
      createdAt: "2026-12-01T12:01:00.000Z",
    });
    const row3 = makeRequest({
      id: "h-3",
      question: "Older archived ask",
      status: "timed_out",
      createdAt: "2026-12-01T12:00:00.000Z",
    });

    let failNextRefresh = false;

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== "operator.listRequests") return { ok: true, payload: {} };
      if (failNextRefresh) {
        return { ok: false, error: { message: "Gateway temporarily unavailable" } };
      }
      if (params?.preset === "flows") {
        return {
          ok: true,
          payload: { requests: [], hasMore: false, nextCursor: null, counts: SAMPLE_COUNTS },
        };
      }
      if (params?.before) {
        return {
          ok: true,
          payload: { requests: [row3], hasMore: false, nextCursor: null },
        };
      }
      return {
        ok: true,
        payload: {
          requests: [row1, row2],
          hasMore: true,
          nextCursor: { createdAt: row2.createdAt, id: row2.id },
          counts: SAMPLE_COUNTS,
        },
      };
    });

    render(
      <MemoryRouter>
        <AlertsHistoryPanel />
      </MemoryRouter>,
    );

    // Full / mixed state with Urgent reason, level labels, and indexed counts.
    expect(await screen.findByText("Deploy hotfix now?")).toBeTruthy();
    expect(screen.getByTestId("alert-history-reason").textContent).toContain("Production error rate spiking.");
    expect(screen.getByText("Nightly backup finished")).toBeTruthy();

    const filterBar = screen.getByTestId("alerts-history-filters");
    expect(within(filterBar).getByRole("tab", { name: /All\s*3/i })).toHaveAttribute("aria-selected", "true");
    expect(within(filterBar).getByRole("tab", { name: /From flows\s*0/i })).toBeTruthy();

    // Truncated / paginated state: clicking Load more passes `before: nextCursor` and appends row3.
    const loadMoreBtn = screen.getByTestId("alerts-history-load-more");
    fireEvent.click(loadMoreBtn);
    expect(await screen.findByText("Older archived ask")).toBeTruthy();
    expect(mocks.request).toHaveBeenCalledWith(
      "operator.listRequests",
      expect.objectContaining({
        view: "alerts-history",
        preset: "all",
        before: { createdAt: row2.createdAt, id: row2.id },
      }),
    );

    // Failed / offline state: error banner appears with Retry WITHOUT clearing already-loaded items.
    failNextRefresh = true;
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    expect(await screen.findByTestId("alerts-history-error")).toHaveTextContent(
      "Gateway temporarily unavailable",
    );
    expect(screen.getByText("Deploy hotfix now?")).toBeTruthy();

    // Retry recovers cleanly.
    failNextRefresh = false;
    fireEvent.click(within(screen.getByTestId("alerts-history-error")).getByRole("button", { name: /Retry/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("alerts-history-error")).toBeNull();
    });

    // Empty filter state: switching to "From flows" shows preset-specific empty state.
    fireEvent.click(within(filterBar).getByRole("tab", { name: /From flows/i }));
    expect(await screen.findByTestId("alerts-history-empty")).toHaveTextContent("No flow items in history yet");
  });
});

describe("AlertsWaitingSection unified view states (N-12)", () => {
  it("renders choices, Urgent reason, preset filter, Load more, and Retry without clearing rows", async () => {
    const onRespond = vi.fn(async () => {});
    const onCancel = vi.fn(async () => {});
    const onPresetChange = vi.fn();
    const onLoadMore = vi.fn();
    const onRetry = vi.fn();

    const pendingQ = makeRequest({
      id: "w-1",
      question: "Pick deployment region?",
      urgency: "urgent",
      reason: "Release window closes in 10m.",
      status: "pending",
      options: ["eu-west", "us-east"],
      recommendation: "eu-west",
      tags: ["source:flow", "kind:question", "recipient:operator"],
      source: { kind: "flow", runId: "r1", dispatchId: "d1", stepName: "region" },
    });

    render(
      <AlertsWaitingSection
        requests={[pendingQ]}
        preset="all"
        onPresetChange={onPresetChange}
        counts={{
          total: 2,
          presets: { all: 2, questions: 2, notices: 0, flows: 1, agents: 1 },
          tags: { "kind:question": 2, "kind:notice": 0, "source:flow": 1, "source:agent": 1 },
        }}
        serverFiltered
        hasMore
        onLoadMore={onLoadMore}
        error="Gateway disconnected"
        onRetry={onRetry}
        onRespond={onRespond}
        onCancel={onCancel}
      />,
    );

    // Item stays visible alongside the error banner with Retry.
    expect(screen.getByText("Pick deployment region?")).toBeTruthy();
    expect(screen.getByTestId("alert-request-reason").textContent).toContain("Release window closes in 10m.");
    expect(screen.getByTestId("alerts-waiting-error")).toHaveTextContent("Gateway disconnected");

    fireEvent.click(within(screen.getByTestId("alerts-waiting-error")).getByRole("button", { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Choice button answers immediately.
    fireEvent.click(screen.getByRole("button", { name: /eu-west/i }));
    await waitFor(() => expect(onRespond).toHaveBeenCalledWith("w-1", "eu-west"));

    // Load more triggers pagination callback.
    fireEvent.click(screen.getByTestId("alerts-waiting-load-more"));
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    // Filter tab notifies parent.
    fireEvent.click(within(screen.getByTestId("alerts-waiting-filters")).getByRole("tab", { name: /From flows/i }));
    expect(onPresetChange).toHaveBeenCalledWith("flows");
  });
});
