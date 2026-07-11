/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selectedProjectId: "project-a",
  request: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    selectedProjectId: state.selectedProjectId,
  }),
}));

vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({ subscribe: state.subscribe }),
}));

import { GatewayContext } from "@/gateway/store";
import { useAutomationsFeed } from "@/hooks/useAutomationsFeed";

const gateway = {
  status: "connected",
  request: state.request,
  onStatus: vi.fn(() => () => undefined),
};

function Wrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

beforeEach(() => {
  state.selectedProjectId = "project-a";
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "job.list") return { ok: true, payload: { jobs: [], total: 0 } };
    if (method === "flow.runs.list") return { ok: true, payload: { runs: [], total: 0 } };
    if (method === "cron.runs") return { ok: true, payload: { entries: [], total: 0 } };
    if (method === "cron.list") return { ok: true, payload: { jobs: [] } };
    throw new Error(`Unexpected method: ${method}`);
  });
  gateway.onStatus.mockClear();
  state.subscribe.mockClear();
});

describe("Automations project scope", () => {
  it("passes the selected project to every automation source and reloads on selection", async () => {
    const { rerender, result } = renderHook(() => useAutomationsFeed("overview"), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    for (const method of ["job.list", "flow.runs.list", "cron.runs", "cron.list"]) {
      expect(state.request).toHaveBeenCalledWith(
        method,
        expect.objectContaining({ projectId: "project-a" }),
      );
    }

    state.selectedProjectId = "project-b";
    rerender();
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "flow.runs.list",
      expect.objectContaining({ projectId: "project-b" }),
    ));
    await waitFor(() => expect(result.current.loading).toBe(false));
  });
});
