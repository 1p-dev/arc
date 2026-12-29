/** @vitest-environment jsdom */

import "fake-indexeddb/auto";
import { type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { useAuiState } from "@assistant-ui/store";
import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { SendOrCancel } from "@/components/assistant-ui/thread/composer";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import { ChatWaitingForResetLine, WaitingForResetNotice } from "@/components/chat/WaitingForResetNotice";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { GatewayContext } from "@/gateway/store";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { SELECT_MODEL_EVENT } from "@/lib/selectModelEvent";
import type { QueueSnapshot } from "@/lib/server-composer-queue";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(() => "toast-id"), {
    error: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const SESSION_KEY = "agent:main:waiting-for-reset-test";

// With reduced motion the line closes at once, so each test ends as it did before the line eased shut. Kept running a
// few hundred milliseconds longer, these chats hit an error inside assistant-ui ("Entry not available in the store")
// that has nothing to do with the line: its store reads a message the thread has just dropped.
const matchMedia = window.matchMedia;
beforeAll(() => {
  window.matchMedia = (query: string) => ({ ...matchMedia(query), matches: query.includes("prefers-reduced-motion") });
});
afterAll(() => {
  window.matchMedia = matchMedia;
});

class WaitingForResetMockGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://waiting-for-reset";
  snapshot: { bootedAtMs?: number } | null = { bootedAtMs: 1_000 };
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["sessions.messages.open"],
    events: ["chat.queue", "session.message", "sessions.changed"],
  };

  waiting: { until: string; account?: string; queuedCount: number } | null;
  queue: QueueSnapshot;
  resumeFailure: { message: string } | null = null;
  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  handlers = new Map<string, Set<(payload: unknown) => void>>();

  constructor(
    waiting: { until: string; account?: string; queuedCount: number } | null,
    queue?: Partial<QueueSnapshot>,
  ) {
    this.waiting = waiting;
    this.queue = {
      sessionKey: SESSION_KEY,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [],
      ...queue,
    };
  }

  onStatus = (_handler: (status: string) => void) => () => {};

  on = (event: string, handler: (payload: unknown) => void) => {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  };

  emit(event: string, payload: unknown) {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(payload);
    }
  }

  private buildActivity() {
    if (this.waiting) {
      return {
        sessionKey: SESSION_KEY,
        status: "waiting",
        activeRunId: null,
        queuedRunPending: false,
        acceptPending: null,
        autoContinuationPending: null,
        activity: {
          sessionKey: SESSION_KEY,
          state: "waiting_for_reset",
          active: false,
          compacting: false,
          awaitingUser: false,
          source: "session_status",
          status: "waiting",
          cooldownWait: this.waiting,
          updatedAt: Date.now(),
        },
      };
    }
    return {
      sessionKey: SESSION_KEY,
      status: "stopped",
      activeRunId: null,
      queuedRunPending: false,
      acceptPending: null,
      autoContinuationPending: null,
      activity: {
        sessionKey: SESSION_KEY,
        state: "stopped",
        active: false,
        compacting: false,
        awaitingUser: false,
        source: "session_status",
        status: "stopped",
        updatedAt: Date.now(),
      },
    };
  }

  request = async (method: string, params: Record<string, unknown> = {}) => {
    this.requests.push({ method, params });
    const activity = this.buildActivity();
    switch (method) {
      case "sessions.messages.open":
        return {
          ok: true,
          payload: {
            subscribed: true,
            key: SESSION_KEY,
            history: {
              sessionId: "sess-reset-ui",
              messages: [
                {
                  id: "m1",
                  seq: 1,
                  role: "user",
                  content: [{ type: "text", text: "Check the Friday evening slots." }],
                  timestamp: 1_700_000_000_000,
                },
              ],
              totalCount: 1,
              latestSeq: 1,
              throughSeq: 1,
              hasMore: false,
              rev: 1,
              lineage: "lin-1",
            },
            activity,
            composerQueue: this.queue,
            watermark: {
              sessionId: "sess-reset-ui",
              lineage: "lin-1",
              latestSeq: 1,
              totalCount: 1,
              throughSeq: 1,
              rev: 1,
            },
          },
        };
      case "chat.activity":
        return { ok: true, payload: activity };
      case "chat.history.page":
        return {
          ok: true,
          payload: {
            sessionId: "sess-reset-ui",
            messages: [],
            totalCount: 1,
            latestSeq: 1,
            throughSeq: 1,
            hasMore: false,
            rev: 1,
            lineage: "lin-1",
          },
        };
      case "chat.queue.resume":
        if (this.resumeFailure) {
          return { ok: false, error: { code: "COOLDOWN", message: this.resumeFailure.message } };
        }
        this.waiting = null;
        this.queue = { ...this.queue, paused: false, pauseReason: null, revision: this.queue.revision + 1 };
        return { ok: true, payload: { ok: true, queue: this.queue } };
      case "chat.abort":
        this.waiting = null;
        if (this.queue.items.length > 0) {
          this.queue = {
            ...this.queue,
            revision: this.queue.revision + 1,
            items: this.queue.items.map((item, index) =>
              index === 0 ? { ...item, state: "delivering", editable: false } : item,
            ),
          };
          this.emit("chat.queue", this.queue);
        }
        return { ok: true, payload: { ok: true, aborted: true, runIds: [] } };
      case "chat.queue.clear":
        this.queue = { ...this.queue, paused: false, pauseReason: null, revision: this.queue.revision + 1, items: [] };
        return { ok: true, payload: { ok: true, queue: this.queue } };
      case "sessions.messages.close":
        return { ok: true, payload: {} };
      default:
        return { ok: true, payload: {} };
    }
  };
}

function RunIndicatorProbe() {
  const isRunning = useAuiState((s) => s.thread.isRunning);
  return <div data-testid="run-indicator">{isRunning ? "running" : "idle"}</div>;
}

function renderWithRuntime(gw: WaitingForResetMockGateway, children: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <GatewayContext.Provider value={gw as never}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
                    {children}
                  </AgentRuntimeProvider>
                </ChatModelProvider>
              </SessionProvider>
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>,
  );
}

describe("WaitingForResetNotice", () => {
  it("shows the account display name and same-day clock time with Switch model and Run now", () => {
    const now = new Date(2026, 11, 20, 12, 15, 0).getTime();
    const sameDayReset = new Date(2026, 11, 20, 16, 3, 0).getTime();
    const expectedClock = formatAvailabilityUntil(sameDayReset);
    const onSwitchModel = vi.fn();
    const onRunNow = vi.fn();

    render(
      <WaitingForResetNotice
        account="D1"
        until={new Date(sameDayReset).toISOString()}
        now={now}
        onSwitchModel={onSwitchModel}
        onRunNow={onRunNow}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(`Waiting for D1 to reset at ${expectedClock}`);
    expect(screen.getByText(expectedClock)).toHaveClass("whitespace-nowrap");
    fireEvent.click(screen.getByRole("button", { name: "Switch model" }));
    expect(onSwitchModel).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(onRunNow).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "   "])("falls back to 'the account' when account is missing (%j)", (account) => {
    const now = new Date(2026, 11, 20, 12, 15, 0).getTime();
    const sameDayReset = new Date(2026, 11, 20, 16, 3, 0).getTime();
    const expectedClock = formatAvailabilityUntil(sameDayReset);

    render(
      <WaitingForResetNotice
        account={account}
        until={new Date(sameDayReset).toISOString()}
        now={now}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(`Waiting for the account to reset at ${expectedClock}`);
  });

  it("says that no model can answer, and when Arc tries again, when no reset is known", () => {
    const now = new Date(2026, 11, 20, 12, 15, 0).getTime();
    const nextTry = new Date(2026, 11, 20, 12, 20, 0).getTime();

    render(<WaitingForResetNotice outage until={new Date(nextTry).toISOString()} now={now} />);

    expect(screen.getByRole("status")).toHaveTextContent(
      `No model can answer this chat right now. Arc tries again at ${formatAvailabilityUntil(nextTry)}`,
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("to reset");
    expect(screen.getByRole("button", { name: "Switch model" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run now" })).toBeInTheDocument();
  });

  it("names the day when the reset falls on a later day", () => {
    const now = new Date(2026, 11, 20, 12, 15, 0).getTime();
    const tomorrowReset = new Date(2026, 11, 21, 16, 3, 0).getTime();
    const expectedTomorrowClock = formatAvailabilityUntil(tomorrowReset);

    const { rerender } = render(
      <WaitingForResetNotice
        account="D1"
        until={new Date(tomorrowReset).toISOString()}
        now={now}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(`Waiting for D1 to reset tomorrow at ${expectedTomorrowClock}`);

    const laterWeekReset = new Date(2026, 11, 23, 9, 30, 0).getTime();
    const expectedLaterWeekday = new Date(laterWeekReset).toLocaleDateString(undefined, { weekday: "long" });
    const expectedLaterClock = formatAvailabilityUntil(laterWeekReset);
    rerender(
      <WaitingForResetNotice
        account="D1"
        until={new Date(laterWeekReset).toISOString()}
        now={now}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      `Waiting for D1 to reset ${expectedLaterWeekday} at ${expectedLaterClock}`,
    );
  });

  it("names the day and clock time even when a reset is just past midnight within the hour", () => {
    const now = new Date(2026, 11, 20, 23, 30, 0).getTime();
    const justPastMidnight = new Date(2026, 11, 21, 0, 15, 0).getTime();
    const expectedClock = formatAvailabilityUntil(justPastMidnight);

    render(
      <WaitingForResetNotice
        account="D1"
        until={new Date(justPastMidnight).toISOString()}
        now={now}
      />,
    );

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(`Waiting for D1 to reset tomorrow at ${expectedClock}`);
    expect(notice.textContent).not.toMatch(/in \d+ minutes?/i);
  });

  it("shows the outage wording and omits Switch model when hideSwitchModel is set", () => {
    const now = new Date(2026, 11, 28, 8, 0, 0).getTime();
    const nextTry = new Date(2026, 11, 28, 8, 20, 0).getTime();
    const expectedClock = formatAvailabilityUntil(nextTry);
    const onRunNow = vi.fn();

    render(
      <WaitingForResetNotice
        until={new Date(nextTry).toISOString()}
        outage
        hideSwitchModel
        now={now}
        onRunNow={onRunNow}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      `No model can answer this chat right now. Arc tries again at ${expectedClock}`,
    );
    expect(screen.queryByRole("button", { name: "Switch model" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(onRunNow).toHaveBeenCalledTimes(1);
  });
});

describe("chat waiting-for-reset runtime wiring", () => {
  it("shows the waiting line, keeps the run indicator off, keeps Stop visible, opens model picker on Switch model, and calls chat.queue.resume on Run now", async () => {
    const sameDayReset = new Date();
    sameDayReset.setHours(23, 55, 0, 0);
    const gw = new WaitingForResetMockGateway({
      until: sameDayReset.toISOString(),
      account: "D1",
      queuedCount: 2,
    });

    let selectModelDispatches = 0;
    const onSelect = () => {
      selectModelDispatches += 1;
    };
    window.addEventListener(SELECT_MODEL_EVENT, onSelect);

    try {
      renderWithRuntime(
        gw,
        <>
          <RunIndicatorProbe />
          <ChatWaitingForResetLine />
          <SendOrCancel onSend={() => {}} />
        </>,
      );

      await waitFor(() => {
        expect(screen.getByRole("status")).toHaveTextContent("Waiting for D1 to reset");
      });

      // Run indicator stays off (never "Thinking") while Stop stays visible.
      expect(screen.getByTestId("run-indicator")).toHaveTextContent("idle");
      expect(screen.getByRole("button", { name: "Stop reply" })).toBeEnabled();

      // Switch model opens the chat's existing model picker.
      fireEvent.click(screen.getByRole("button", { name: "Switch model" }));
      expect(selectModelDispatches).toBe(1);

      // Run now calls chat.queue.resume and hides the waiting line once cleared.
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await waitFor(() => {
        expect(gw.requests.some((r) => r.method === "chat.queue.resume" && r.params.sessionKey === SESSION_KEY)).toBe(true);
      });
      await waitFor(() => {
        expect(screen.queryByRole("status")).toBeNull();
      });
    } finally {
      window.removeEventListener(SELECT_MODEL_EVENT, onSelect);
    }
  });

  it("clears the waiting line on Stop and lets the queued message go, with nothing paused", async () => {
    const sameDayReset = new Date();
    sameDayReset.setHours(23, 55, 0, 0);
    const gw = new WaitingForResetMockGateway(
      {
        until: sameDayReset.toISOString(),
        account: "D1",
        queuedCount: 1,
      },
      {
        items: [
          {
            deliveryId: "del-1",
            idempotencyKey: "row-1",
            kind: "message",
            state: "queued",
            text: "Check the Saturday morning slots too.",
            cancellable: true,
            editable: true,
            agentRead: false,
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now() - 5_000,
          },
        ],
      },
    );

    renderWithRuntime(
      gw,
      <>
        <RunIndicatorProbe />
        <ChatWaitingForResetLine />
        <QueuedMessagesPanel />
        <SendOrCancel onSend={() => {}} />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Waiting for D1 to reset");
    });

    // Pressing Stop clears the wait via chat.abort, and the queued message goes at once.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop reply" }));
    });

    await waitFor(() => {
      expect(gw.requests.some((r) => r.method === "chat.abort")).toBe(true);
      expect(screen.queryByRole("status")).toBeNull();
    });

    expect(await screen.findByText("Delivering…")).toBeInTheDocument();
    expect(screen.queryByText("Paused")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  });

  it("hides the waiting line and keeps normal Stop as soon as a real run starts", async () => {
    const sameDayReset = new Date();
    sameDayReset.setHours(23, 55, 0, 0);
    const gw = new WaitingForResetMockGateway({
      until: sameDayReset.toISOString(),
      account: "D1",
      queuedCount: 1,
    });

    renderWithRuntime(
      gw,
      <>
        <RunIndicatorProbe />
        <ChatWaitingForResetLine />
        <SendOrCancel onSend={() => {}} />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Waiting for D1 to reset");
    });
    expect(screen.getByTestId("run-indicator")).toHaveTextContent("idle");

    // A real run starts on the session (e.g. owner bypass or model switch release).
    await act(async () => {
      gw.emit("sessions.changed", {
        sessionKey: SESSION_KEY,
        phase: "start",
        runId: "run-real-1",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("run-indicator")).toHaveTextContent("running");
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop reply" })).toBeEnabled();
  });

  it("toasts an error and keeps the waiting line when Run now resolves with ok: false", async () => {
    vi.mocked(toast.error).mockClear();
    const sameDayReset = new Date();
    sameDayReset.setHours(23, 55, 0, 0);
    const gw = new WaitingForResetMockGateway({
      until: sameDayReset.toISOString(),
      account: "D1",
      queuedCount: 1,
    });
    gw.resumeFailure = { message: "Account is still cooling" };

    renderWithRuntime(
      gw,
      <>
        <ChatWaitingForResetLine />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Waiting for D1 to reset");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));

    await waitFor(() => {
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Account is still cooling");
    });
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for D1 to reset");
  });

  it("reserves top clearance and stacks above AgentSlider avatars when helpers are present", async () => {
    const sameDayReset = new Date();
    sameDayReset.setHours(23, 55, 0, 0);
    const gw = new WaitingForResetMockGateway({
      until: sameDayReset.toISOString(),
      account: "D1",
      queuedCount: 1,
    });

    const { container } = renderWithRuntime(
      gw,
      <div className="group/above-composer">
        <div aria-hidden="false">
          <div role="group" aria-label="Agents in this chat" data-agent-strip-visible="true" />
        </div>
        <ChatWaitingForResetLine />
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Waiting for D1 to reset");
    });

    const slot = container.querySelector('[data-waiting-for-reset-slot="true"]');
    expect(slot).not.toBeNull();
    expect(slot?.className).toContain("z-[45]");
    expect(slot?.className).toContain("group-has-[[data-agent-strip-visible]]/above-composer:pt-5");
    expect(slot?.className).toContain("sm:group-has-[[data-agent-strip-visible]]/above-composer:pt-4");
  });
});
