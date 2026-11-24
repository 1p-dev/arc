/** @vitest-environment jsdom */

import { act, render, renderHook, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  QueueWindow,
  SystemQueuesStatus,
  TurnsStatus,
  WindowSummary,
  WsMethodWindow,
} from "@/monitors/system-queues";

// Reduced motion: rows appear and leave at once, so the DOM is settled on every render.
vi.mock("framer-motion", async (original) => ({
  ...(await original<typeof import("framer-motion")>()),
  useReducedMotion: () => true,
}));

// The hook's gateway: requests that settle when a test says, the connection a test sets, and the poll's tick
// in the test's hand instead of on a timer.
const gate = vi.hoisted(() => ({
  status: "connected",
  replies: [] as Array<(payload: unknown) => void>,
  request: vi.fn(),
  tick: null as null | (() => void),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gate,
  useGatewayStatus: () => ({ status: gate.status, error: null }),
  useFeatures: () => ({ methods: ["system.queues.status"], events: [] }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({
  useVisiblePolling: (refetch: () => void) => {
    gate.tick = refetch;
  },
}));

import { QueuesCard } from "@/components/system-queues/QueuesCard";
import { useSystemQueues } from "@/monitors/useSystemQueues";

const NOW = Date.UTC(2026, 10, 24, 12, 0, 30);

function summary(count: number, p50 = 0, p90 = 0, max = 0): WindowSummary {
  return { count, p50, p90, max, mean: p50 };
}

const IDLE = summary(0);

function queue(name: string, depth: number, overrides: Partial<QueueWindow> = {}): QueueWindow {
  return {
    name,
    depth,
    depthMax: depth,
    enqueued: 0,
    started: 0,
    finished: 0,
    dropped: 0,
    waitMs: IDLE,
    runMs: IDLE,
    ...overrides,
  };
}

function method(name: string, calls: number): WsMethodWindow {
  return {
    method: name,
    errors: 0,
    handlerMs: summary(calls, 0.4, 12, 2_500),
    sendMs: summary(calls, 0.1, 0.3, 1),
    flushMs: IDLE,
  };
}

/** A reading with a closed last minute; `depths` sets each queue's live depth. */
function status(depths: Record<string, number>): SystemQueuesStatus {
  const current = Object.entries(depths).map(([name, depth]) => queue(name, depth));
  const methods = [
    // Twelve methods: the two quietest ("m.quiet-a", "m.quiet-b") fall off the top ten.
    ...Array.from({ length: 10 }, (_, i) => method(`m.busy-${String.fromCharCode(106 - i)}`, 100 + i)),
    method("m.quiet-a", 1),
    method("m.quiet-b", 2),
  ];
  return {
    nowMs: NOW,
    windowMs: 60_000,
    current: {
      startedAtMs: NOW - 30_000,
      queues: current,
      ws: { methods: [], events: [], connections: [], connectionCount: 3 },
    },
    last: {
      startedAtMs: NOW - 90_000,
      endedAtMs: NOW - 30_000,
      queues: [
        queue("lane:session", 2, { depthMax: 4, enqueued: 9, started: 7, waitMs: summary(7, 0.4, 12, 2_500), runMs: summary(7, 900, 4_000, 9_000) }),
        queue("session-input", 0, { enqueued: 3, started: 3, finished: 3, waitMs: summary(3, 1, 2, 3), runMs: summary(3, 5, 8, 9) }),
        queue("lane:cron", 0),
      ],
      ws: {
        methods,
        events: [
          {
            event: "chat",
            dropped: 0,
            slowClosed: 1,
            recipients: summary(40, 2, 3, 5),
            costMs: summary(40, 0.2, 0.9, 4),
          },
        ],
        connections: [],
        connectionCount: 2,
      },
    },
    lanes: [
      {
        lane: "session:agent:main:main",
        queued: 2,
        active: 1,
        maxConcurrent: 1,
        oldestWaitMs: 45_000,
        holders: [{ source: "agent-turn", heldMs: 125_000 }],
        waiters: [{ source: "steer", waitedMs: 45_000 }],
      },
    ],
    blocks: [
      { endedAtMs: NOW - 5_000, lagMs: 1_800, suspect: "lane session held the loop 1.7 s; deepest queue lane:session (2)" },
    ],
  };
}

function rowNames(caption: string): string[] {
  const table = screen.getByRole("table", { name: caption });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.getAttribute("data-row") ?? "");
}

describe("QueuesCard", () => {
  it("renders the queues, websocket, fan-out, lanes and blocks from a reading", () => {
    render(<QueuesCard status={status({ "lane:session": 3, "session-input": 0, "lane:cron": 0 })} error={null} />);

    // The last closed minute is the one reported, and the card says so.
    expect(screen.getAllByText("last minute").length).toBeGreaterThan(0);

    // A queue that neither holds nor moved anything is left out.
    expect(rowNames("Queues, last minute")).toEqual(["lane:session", "session-input"]);
    const session = screen.getByRole("table", { name: "Queues, last minute" }).querySelector('[data-row="lane:session"]');
    const cells = within(session as HTMLElement).getAllByRole("cell").map((cell) => cell.textContent);
    // Depth now is live (3), the deepest is last minute's (4); times in sensible units.
    expect(cells).toEqual(["lane:session", "3", "4", "0.4 ms", "12 ms", "2.5 s", "4 s"]);

    // Top ten by count, drawn in name order.
    const methods = rowNames("Busiest websocket methods, last minute");
    expect(methods).toHaveLength(10);
    expect(methods).not.toContain("m.quiet-a");
    expect(methods).toEqual([...methods].sort((a, b) => a.localeCompare(b)));
    expect(screen.getByText(/3 connections/)).toBeTruthy();

    expect(rowNames("Broadcast events, last minute")).toEqual(["chat"]);
    expect(rowNames("Busy command lanes")).toEqual(["session:agent:main:main"]);
    expect(screen.getByText("agent-turn")).toBeTruthy();
    expect(screen.getByText("2.1 min")).toBeTruthy();

    const suspect = screen.getByText(/lane session held the loop/);
    expect(suspect.getAttribute("title")).toContain("deepest queue lane:session");
  });

  it("keeps rows in name order and in place when depths change between polls", () => {
    const { rerender } = render(
      <QueuesCard status={status({ "lane:session": 1, "session-input": 9, "lane:cron": 0 })} error={null} />,
    );
    const table = () => screen.getByRole("table", { name: "Queues, last minute" });
    const before = table().querySelector('[data-row="session-input"]');
    expect(rowNames("Queues, last minute")).toEqual(["lane:session", "session-input"]);

    // The next poll: depths swap, and a queue comes alive. Nothing is sorted by depth.
    rerender(<QueuesCard status={status({ "lane:session": 12, "session-input": 0, "lane:cron": 5 })} error={null} />);
    expect(rowNames("Queues, last minute")).toEqual(["lane:cron", "lane:session", "session-input"]);
    // The same row element, updated in place.
    expect(table().querySelector('[data-row="session-input"]')).toBe(before);
    const lane = table().querySelector('[data-row="lane:session"]') as HTMLElement;
    expect(within(lane).getAllByRole("cell")[1].textContent).toBe("12");
  });

  it("says this minute so far when no window has closed yet", () => {
    const reading = status({ "lane:session": 1 });
    reading.current.queues = reading.last!.queues;
    reading.current.ws = reading.last!.ws;
    reading.last = null;
    render(<QueuesCard status={reading} error={null} />);
    expect(screen.getByRole("table", { name: "Queues, this minute so far" })).toBeTruthy();
  });

  it("shows the empty state when nothing is queued, busy or stalled", () => {
    const reading: SystemQueuesStatus = {
      nowMs: NOW,
      windowMs: 60_000,
      current: {
        startedAtMs: NOW - 10_000,
        queues: [queue("lane:session", 0), queue("session-input", 0)],
        ws: { methods: [], events: [], connections: [], connectionCount: 0 },
      },
      last: null,
      lanes: [],
      blocks: [],
    };
    render(<QueuesCard status={reading} error={null} />);
    expect(screen.getByText("Nothing is queued")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("useSystemQueues", () => {
  function setUp() {
    gate.status = "connected";
    gate.replies = [];
    gate.request.mockReset();
    gate.request.mockImplementation(
      () => new Promise((resolve) => gate.replies.push((payload) => resolve({ ok: true, payload }))),
    );
    return renderHook(() => useSystemQueues());
  }

  it("keeps one request outstanding and applies its reply however late it is", async () => {
    const { result } = setUp();
    expect(gate.request).toHaveBeenCalledTimes(1);

    // A stall: three ticks pass with the first request unanswered, and none sends another.
    act(() => {
      gate.tick?.();
      gate.tick?.();
      gate.tick?.();
    });
    expect(gate.request).toHaveBeenCalledTimes(1);

    const first = status({ "lane:session": 7 });
    await act(async () => gate.replies[0](first));
    expect(result.current.status).toBe(first);
    expect(result.current.stale).toBeNull();

    // Answered, the next tick asks again.
    act(() => gate.tick?.());
    expect(gate.request).toHaveBeenCalledTimes(2);
  });

  it("keeps the last reading but marks it stale through a disconnect, until a new one arrives", async () => {
    const { result, rerender } = setUp();
    const first = status({ "lane:session": 1 });
    await act(async () => gate.replies[0](first));

    gate.status = "disconnected";
    rerender();
    expect(result.current.status).toBe(first);
    expect(result.current.stale).toBe("disconnected");

    // Back: still the old reading, still marked, and one fresh request goes out over the new connection.
    gate.status = "connected";
    rerender();
    expect(result.current.stale).toBe("reconnected");
    expect(gate.request).toHaveBeenCalledTimes(2);

    const second = status({ "lane:session": 2 });
    await act(async () => gate.replies[1](second));
    expect(result.current.status).toBe(second);
    expect(result.current.stale).toBeNull();
  });

  it("drops a reply that set out over a connection that has since gone", async () => {
    const { result, rerender } = setUp();
    gate.status = "disconnected";
    rerender();
    await act(async () => gate.replies[0](status({ "lane:session": 1 })));
    expect(result.current.status).toBeNull();
  });
});

describe("QueuesCard when the reading is stale", () => {
  it("says so in the caption's place and keeps every table", () => {
    const reading = status({ "lane:session": 3, "session-input": 0 });
    const { rerender } = render(<QueuesCard status={reading} error={null} />);
    const queuesTable = screen.getByRole("table", { name: "Queues, last minute" });

    rerender(<QueuesCard status={reading} error="socket closed" stale="disconnected" receivedAtMs={NOW} />);
    expect(screen.getByText(/^last reading .+, disconnected$/)).toBeTruthy();
    // Stale wins over the error, and the window caption gives way to it.
    expect(screen.queryByText(/Not refreshed/)).toBeNull();
    // The same tables, in place.
    expect(screen.getByRole("table", { name: "Queues, last minute" })).toBe(queuesTable);
    expect(rowNames("Queues, last minute")).toEqual(["lane:session", "session-input"]);
  });
});

describe("QueuesCard turns against the one turn limit", () => {
  function turns(overrides: Partial<TurnsStatus> = {}): TurnsStatus {
    return {
      mode: "global",
      limit: 16,
      reservedOperator: 2,
      reservedInteractive: 0,
      executing: { total: 12, interactive: 4, background: 8 },
      waiting: { total: 3, operator: 1, interactive: 1, background: 1 },
      full: 0.75,
      holds: [],
      ...overrides,
    };
  }

  function idle(t: TurnsStatus | undefined): SystemQueuesStatus {
    return {
      nowMs: NOW,
      windowMs: 60_000,
      current: { startedAtMs: NOW - 10_000, queues: [], ws: { methods: [], events: [], connections: [], connectionCount: 0 } },
      last: null,
      lanes: [],
      blocks: [],
      turns: t,
    };
  }

  it("says running against the limit, waiting, the operator's waiting and the mode", () => {
    render(<QueuesCard status={status({ "lane:session": 1 })} error={null} />);
    expect(document.querySelector("[data-queues-turns]")).toBeNull();

    const reading = status({ "lane:session": 1 });
    reading.turns = turns();
    render(<QueuesCard status={reading} error={null} />);
    expect(document.querySelector("[data-queues-turns]")?.textContent).toBe("Turns: 12/16, 3 waiting (1 operator)");
    expect(screen.getByText("mode: one limit")).toBeTruthy();
  });

  it("drops the operator bracket when none waits, and says lanes with no limit", () => {
    render(
      <QueuesCard
        status={idle(turns({ mode: "lanes", limit: null, full: null, waiting: { total: 2, operator: 0, interactive: 0, background: 2 } }))}
        error={null}
      />,
    );
    expect(document.querySelector("[data-queues-turns]")?.textContent).toBe("Turns: 12 running, 2 waiting");
    expect(screen.getByText("mode: lanes")).toBeTruthy();
  });

  it("fills a thin bar to how full the limit is, amber once full, and draws none with no limit", () => {
    const { rerender } = render(<QueuesCard status={idle(turns())} error={null} />);
    const fill = () => document.querySelector<HTMLElement>("[data-queues-turns-fill]");
    expect(fill()?.getAttribute("aria-valuenow")).toBe("12");
    expect(fill()?.getAttribute("aria-valuemax")).toBe("16");
    expect((fill()?.firstElementChild as HTMLElement).style.width).toBe("75%");
    expect(fill()?.firstElementChild?.className).toContain("bg-primary");
    rerender(<QueuesCard status={idle(turns({ executing: { total: 16, interactive: 8, background: 8 }, full: 1 }))} error={null} />);
    expect((fill()?.firstElementChild as HTMLElement).style.width).toBe("100%");
    expect(fill()?.firstElementChild?.className).toContain("status-warn");
    rerender(<QueuesCard status={idle(turns({ mode: "lanes", limit: null, full: null }))} error={null} />);
    expect(fill()).toBeNull();
  });

  it("is not the empty state while turns run, and is when nothing runs or waits", () => {
    const { rerender } = render(<QueuesCard status={idle(turns())} error={null} />);
    expect(screen.queryByText("Nothing is queued")).toBeNull();
    rerender(
      <QueuesCard
        status={idle(
          turns({
            executing: { total: 0, interactive: 0, background: 0 },
            waiting: { total: 0, operator: 0, interactive: 0, background: 0 },
            full: 0,
          }),
        )}
        error={null}
      />,
    );
    expect(screen.getByText("Nothing is queued")).toBeTruthy();
  });
});
