import { describe, expect, it, vi } from "vitest";
import type { GatewaySessionList } from "./gateway-chat.js";
import { createCommandHandlers } from "./tui-command-handlers.js";
import { TUI_SESSION_PICKER_MAX } from "./tui-session-picker-pages.js";

/**
 * The `/sessions` picker reads the most recent sessions a bounded page at a
 * time. It used to ask the gateway for every session of the agent in one call,
 * each with a transcript head and tail read.
 */

/** A gateway that holds `total` sessions and pages them by cursor. */
function pagedGateway(total: number) {
  return vi.fn(async (opts?: { limit?: number; cursor?: string }) => {
    const start = opts?.cursor ? Number(opts.cursor) : 0;
    const size = Math.min(opts?.limit ?? total, total - start);
    const end = start + size;
    const page: GatewaySessionList = {
      ts: 0,
      path: "(multiple)",
      count: size,
      sessions: Array.from({ length: size }, (_, i) => ({ key: `agent:main:s-${start + i}` })),
      total,
      ...(end < total ? { nextCursor: String(end) } : {}),
    };
    return page;
  });
}

async function openPicker(listSessions: ReturnType<typeof pagedGateway>) {
  const addSystem = vi.fn();
  const openOverlay = vi.fn();
  const { handleCommand } = createCommandHandlers({
    client: { listSessions } as never,
    chatLog: { addUser: vi.fn(), addSystem } as never,
    tui: { requestRender: vi.fn() } as never,
    opts: {},
    state: {
      currentSessionKey: "agent:main:main",
      currentAgentId: "main",
      isConnected: true,
      sessionInfo: {},
    } as never,
    deliverDefault: false,
    openOverlay,
    closeOverlay: vi.fn(),
    refreshSessionInfo: vi.fn(),
    loadHistory: vi.fn(),
    setSession: vi.fn(),
    refreshAgents: vi.fn(),
    abortActive: vi.fn(),
    setActivityStatus: vi.fn(),
    formatSessionKey: (key: string) => key,
    applySessionInfoFromPatch: vi.fn(),
    noteLocalRunId: vi.fn(),
    noteLocalBtwRunId: vi.fn(),
    forgetLocalRunId: vi.fn(),
    forgetLocalBtwRunId: vi.fn(),
    requestExit: vi.fn(),
  });
  await handleCommand("/sessions");
  return { addSystem, openOverlay };
}

describe("the /sessions picker", () => {
  it("pages a large store with bounded calls, stops at its bound and says so", async () => {
    const listSessions = pagedGateway(1_234);
    const { addSystem, openOverlay } = await openPicker(listSessions);

    expect(openOverlay).toHaveBeenCalledTimes(1);
    const calls = listSessions.mock.calls.map(([opts]) => opts);
    expect(calls.length).toBeGreaterThan(1);
    for (const opts of calls) {
      expect(opts?.limit).toBeGreaterThan(0);
      expect(opts?.limit).toBeLessThanOrEqual(100);
    }
    expect(calls[1]).toMatchObject({ cursor: "100", agentId: "main" });
    const loaded = calls.reduce((sum, opts) => sum + (opts?.limit ?? 0), 0);
    expect(loaded).toBe(TUI_SESSION_PICKER_MAX);
    expect(addSystem).toHaveBeenCalledWith(expect.stringContaining(`${TUI_SESSION_PICKER_MAX} most recent of 1234`));
  });

  it("loads a small store in one page and adds no notice", async () => {
    const listSessions = pagedGateway(42);
    const { addSystem, openOverlay } = await openPicker(listSessions);
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(listSessions.mock.calls[0]?.[0]?.limit).toBeLessThanOrEqual(100);
    expect(openOverlay).toHaveBeenCalledTimes(1);
    expect(addSystem).not.toHaveBeenCalled();
  });
});
