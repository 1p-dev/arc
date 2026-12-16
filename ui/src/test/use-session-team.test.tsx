/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { ALL_HELPERS_LIMIT, ALL_HELPERS_WINDOW_MS, sessionTeamQueryKey, useSessionTeam } from "@/hooks/useSessionTeam";

// The event subscription is not what this test is about, and it wants the
// live stream; the RPC envelope is.
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));

const LEAD = "agent:main:aa:3c11027e";
const HELPER = "agent:general:subagent:a2a-7a4acbb5";
const team = {
  rootKey: LEAD,
  depthMax: 1,
  leads: [{ key: LEAD, agentId: "main", childKeys: [], role: "root", depth: 0 }],
  current: { key: HELPER, agentId: "general", parentKey: LEAD, childKeys: [], role: "child", depth: 1 },
  helpers: { active: [], moreCount: 0 },
  totalHelpers: 0,
};

function harness(request: (method: string, params?: unknown) => Promise<unknown>) {
  const gw = { status: "connected", request } as unknown as React.ContextType<typeof GatewayContext>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <GatewayContext.Provider value={gw}>{children}</GatewayContext.Provider>
    </QueryClientProvider>
  );
  return { wrapper, request };
}

describe("useSessionTeam reads the gateway's answer", () => {
  it("unwraps the team from the RPC envelope, which is what gw.request resolves to", async () => {
    // This is the shape every chat on every install got at 0.3.238; reading
    // `team` off the envelope instead of its payload made the strip, the
    // sidebar team view and the Show helpers icon empty everywhere.
    const request = vi.fn(async () => ({ ok: true, payload: { team } }));
    const { wrapper } = harness(request);
    const { result } = renderHook(() => useSessionTeam(HELPER), { wrapper });
    await waitFor(() => expect(result.current.team).not.toBeNull());
    expect(request).toHaveBeenCalledWith("session_team.get", { sessionKey: HELPER });
    expect(result.current.team?.current?.key).toBe(HELPER);
    expect(result.current.team?.leads.map((row) => row.key)).toEqual([LEAD]);
  });

  it("asks for every helper, under its own cache key, when the sidebar reveals the whole list", async () => {
    // The default read is the strip's and stays parameterless; the revealed
    // read names a window no helper predates and the largest page the
    // gateway serves, so "More helpers (N)" can show the N in place.
    const request = vi.fn(async () => ({ ok: true, payload: { team } }));
    const { wrapper } = harness(request);
    const { result } = renderHook(() => useSessionTeam(LEAD, { allHelpers: true }), { wrapper });
    await waitFor(() => expect(result.current.team).not.toBeNull());
    expect(request).toHaveBeenCalledWith("session_team.get", {
      sessionKey: LEAD,
      activeWithinMs: ALL_HELPERS_WINDOW_MS,
      helperLimit: ALL_HELPERS_LIMIT,
    });
  });

  it("asks for every helper on a bounded page, under its own cache key, for the strip", async () => {
    // The strip retires a day-old face to its "+N" list rather than dropping
    // it, so its read must reach past the gateway's same-day window; on
    // tenant-1a2b3c4e at 0.3.246 the default read left the strip empty above a
    // chat with twenty-seven helpers, none of them from that day.
    const request = vi.fn(async () => ({ ok: true, payload: { team } }));
    const { wrapper } = harness(request);
    const { result } = renderHook(() => useSessionTeam(LEAD, { allHelpers: true, helperLimit: 64 }), { wrapper });
    await waitFor(() => expect(result.current.team).not.toBeNull());
    expect(request).toHaveBeenCalledWith("session_team.get", {
      sessionKey: LEAD,
      activeWithinMs: ALL_HELPERS_WINDOW_MS,
      helperLimit: 64,
    });
    expect(sessionTeamQueryKey(LEAD, true, 0, 64)).not.toEqual(sessionTeamQueryKey(LEAD, true));
  });

  it("asks for the 4 most recent helpers under its own cache key for the sidebar, separate from the strip and reveal", async () => {
    const request = vi.fn(async () => ({ ok: true, payload: { team } }));
    const { wrapper } = harness(request);
    const { result } = renderHook(() => useSessionTeam(LEAD, { allHelpers: true, helperLimit: 4 }), { wrapper });
    await waitFor(() => expect(result.current.team).not.toBeNull());
    expect(request).toHaveBeenCalledWith("session_team.get", {
      sessionKey: LEAD,
      activeWithinMs: ALL_HELPERS_WINDOW_MS,
      helperLimit: 4,
    });
    expect(sessionTeamQueryKey(LEAD, true, 0, 4)).not.toEqual(sessionTeamQueryKey(LEAD, true, 0, 64));
    expect(sessionTeamQueryKey(LEAD, true, 0, 4)).not.toEqual(sessionTeamQueryKey(LEAD, true));
  });

  it("asks for at least N helpers, under its own cache key, for the sidebar's list", async () => {
    const request = vi.fn(async () => ({ ok: true, payload: { team } }));
    const { wrapper } = harness(request);
    const { result } = renderHook(() => useSessionTeam(LEAD, { minHelpers: 10 }), { wrapper });
    await waitFor(() => expect(result.current.team).not.toBeNull());
    expect(request).toHaveBeenCalledWith("session_team.get", { sessionKey: LEAD, minHelpers: 10 });
  });

  it("answers no team for a refused request rather than throwing into the strip", async () => {
    const request = vi.fn(async () => ({ ok: false, error: { message: "missing scope: operator.read" } }));
    const { wrapper } = harness(request);
    const { result } = renderHook(() => useSessionTeam(HELPER), { wrapper });
    await waitFor(() => expect(request).toHaveBeenCalled());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.team).toBeNull();
  });
});
