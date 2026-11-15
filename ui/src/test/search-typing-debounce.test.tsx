/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Frank, 2026-11-15: "please debounce the search text box, because i cant type
 * in it as its trying to search all the time". The box wrote ?q= on every key,
 * the page read its query from there, and each key re-rendered the results
 * and started a search. Typing now reaches the page once it pauses.
 */

const gateway = vi.hoisted(() => ({
  status: "connected",
  request: vi.fn(async (method: string, _params?: unknown) => ({
    ok: true,
    payload: method === "search.query" ? { hits: [], query: "", processingTimeMs: 1 } : {},
  })),
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
}));

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  selectedProjectId: "project-a",
  searchCalls: [] as Array<Record<string, unknown>>,
  infiniteCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? state.selectedProjectId
      : undefined,
    selectedProjectId: state.selectedProjectId,
    selectedProject: { id: state.selectedProjectId, name: "Alpha" },
    setSelectedProjectId: vi.fn(),
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ continueSession: vi.fn() }),
  parseAgentIdFromKey: (key: string) => key.split(":")[0] ?? "",
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Main", isDefault: true },
    { id: "support", name: "Support", isDefault: false },
  ],
  useRecentSessions: () => ({ sessions: [], loading: false, refetch: vi.fn() }),
  useInfiniteSessions: (opts: Record<string, unknown>) => {
    state.infiniteCalls.push(opts);
    return {
      sessions: [],
      totalCount: 0,
      loading: false,
      loadingMore: false,
      hasMore: false,
      loadMore: vi.fn(),
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobList: () => ({ jobs: [] }),
  useOperatorInbox: () => ({ messages: [] }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));

import { GatewayContext } from "@/gateway/store";
import SearchPage from "@/pages/Search";



function renderSearch(search: string): void {
  render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={[`/search${search}`]}>
        <Routes>
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

import { SEARCH_QUERY_SETTLE_MS } from "@/components/shell/useShellSearch";

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.selectedProjectId = "project-a";
  state.searchCalls = [];
  state.infiniteCalls = [];
  gateway.request.mockClear();
});

function searchQueries(): string[] {
  return gateway.request.mock.calls
    .filter(([method]) => method === "search.query")
    .map(([, params]) => String((params as { q?: string } | undefined)?.q ?? ""));
}

describe("typing in /search's box", () => {
  it("fires one search for a quick run of keys, with the whole word", async () => {
    vi.useFakeTimers();
    try {
      renderSearch("");
      const input = screen.getByRole("searchbox");
      for (const typed of ["r", "re", "ref", "refu", "refun", "refund"]) {
        fireEvent.change(input, { target: { value: typed } });
        await act(async () => { vi.advanceTimersByTime(60); });
      }
      expect(input).toHaveValue("refund");
      expect(searchQueries()).toEqual([]);
      // The pause writes ?q=; the page then renders and sends its search.
      await act(async () => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS); });
      await act(async () => { vi.advanceTimersByTime(10); });
      expect(searchQueries()).toEqual(["refund"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
