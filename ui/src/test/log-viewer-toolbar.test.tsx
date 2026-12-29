import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LogViewer from "@/pages/LogViewer";

const hoisted = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    status: "connected" as const,
    gateway: {
      status: "connected" as const,
      request,
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => hoisted.gateway,
  useGatewayStatus: () => ({ status: hoisted.status }),
}));

vi.mock("@/gateway/useVisiblePolling", () => ({
  useVisiblePolling: () => {},
}));

vi.mock("@/contexts/PageSubtitleContext", () => ({
  usePageSubtitle: () => {},
}));

vi.mock("@/components/OverlayScrollbar", () => ({
  OverlayScrollbar: () => null,
}));

const SAMPLE_LINES = [
  JSON.stringify({
    time: "2026-12-27T14:20:01.000Z",
    _meta: { logLevelName: "TRACE" },
    0: '{"subsystem":"gateway/ws"}',
    1: "Heartbeat ack",
  }),
  JSON.stringify({
    time: "2026-12-27T14:20:02.000Z",
    _meta: { logLevelName: "INFO" },
    0: '{"subsystem":"engram/sleep"}',
    1: "Inbox check complete",
  }),
  JSON.stringify({
    time: "2026-12-27T14:20:03.000Z",
    _meta: { logLevelName: "FATAL" },
    0: '{"subsystem":"runtime/boot"}',
    1: "Simulated fatal entry",
  }),
];

describe("LogViewer toolbar layout", () => {
  beforeEach(() => {
    hoisted.request.mockResolvedValue({
      ok: true,
      payload: {
        file: "/var/log/player-one/runtime.jsonl",
        cursor: 100,
        lines: SAMPLE_LINES,
        truncated: false,
        reset: true,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("uses one container-aware wrapping toolbar so all level pills stay whole and never clip", async () => {
    render(<LogViewer />);

    await waitFor(() => {
      expect(screen.getAllByText("Heartbeat ack").length).toBeGreaterThan(0);
    });

    // Exactly one set of level pills (no hidden duplicate row tied to viewport width).
    const pillsGroup = document.querySelector("[data-log-level-filters]");
    expect(pillsGroup).not.toBeNull();
    expect(pillsGroup).toHaveClass("flex", "flex-wrap");
    expect(pillsGroup!.className).not.toContain("overflow-x-auto");

    const levels = ["trace", "debug", "info", "warn", "error", "fatal"];
    for (const level of levels) {
      const matching = screen.getAllByRole("button", { name: new RegExp(`^${level}\\b`, "i") });
      expect(matching).toHaveLength(1);
      expect(pillsGroup!.contains(matching[0])).toBe(true);
    }

    // Toolbar responds to its own inline width (Help panel open or shut) instead of viewport sm:.
    const toolbar = pillsGroup!.closest("[data-log-toolbar]");
    expect(toolbar).not.toBeNull();
    expect(toolbar).toHaveClass("[container-type:inline-size]", "[container-name:log-toolbar]");

    // Filter input keeps a usable minimum width so it never collapses over the TRACE pill.
    const input = screen.getByPlaceholderText("Filter logs...");
    expect(input.parentElement?.className ?? "").toContain("min-w-[8rem]");
  });

  it("toggles level pills and text filter cleanly", async () => {
    render(<LogViewer />);

    await waitFor(() => {
      expect(screen.getAllByText("Heartbeat ack").length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole("button", { name: /^trace\b/i }));
    expect(screen.queryByText("Heartbeat ack")).toBeNull();
    expect(screen.getAllByText("Inbox check complete").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /^trace\b/i }));
    expect(screen.getAllByText("Heartbeat ack").length).toBeGreaterThan(0);

    fireEvent.change(screen.getByPlaceholderText("Filter logs..."), { target: { value: "fatal" } });
    expect(screen.queryByText("Heartbeat ack")).toBeNull();
    expect(screen.getAllByText("Simulated fatal entry").length).toBeGreaterThan(0);
  });

  it("wraps long unbroken log messages inside both stacked and table layouts without expanding the table", async () => {
    const unbroken =
      "runId=00000000-0000-4000-8000-000000000001 session=agent:sample:subagent:a2a-00000000-0000-4000-8000-000000000002";
    hoisted.request.mockResolvedValueOnce({
      ok: true,
      payload: {
        file: "/var/log/player-one/runtime.jsonl",
        cursor: 101,
        lines: [
          JSON.stringify({
            time: "2026-12-27T16:03:32.000Z",
            _meta: { logLevelName: "INFO" },
            0: '{"subsystem":"chat-lifecycle"}',
            1: unbroken,
          }),
        ],
        truncated: false,
        reset: true,
      },
    });

    render(<LogViewer />);

    await waitFor(() => {
      expect(screen.getAllByText(unbroken).length).toBe(2);
    });

    const stream = document.querySelector("[data-log-stream]");
    expect(stream).not.toBeNull();
    expect(stream).toHaveClass("[container-type:inline-size]", "[container-name:log-stream]");

    const table = stream!.querySelector("table");
    expect(table).not.toBeNull();
    expect(table).toHaveClass("table-fixed", "w-full");

    const cells = screen.getAllByText(unbroken);
    for (const node of cells) {
      expect(node.className).toContain("[overflow-wrap:anywhere]");
    }
  });
});
