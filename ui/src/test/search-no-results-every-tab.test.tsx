/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Frank, 2026-11-15: "no results should show when none - jobs doesnt do that, it just shows the same page it was
 * on". The page keeps the last query's results on screen while the next query runs, and nothing took them away
 * when the answer was none or an error, so a search that found nothing read as the page it had been. Every tab now
 * says "No results" for a query that matches nothing, and a failed search stands alone. These run the real
 * `useSearch` over a gateway whose answers the test holds, once per scope the page defines.
 */

type Answer = { ok: true; payload: unknown } | { ok: false; error: { message: string } };

const state = vi.hoisted(() => ({
  answer: null as null | ((params: Record<string, unknown>) => Promise<unknown>),
  asked: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: false,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined,
    selectedProjectId: "",
    selectedProject: null,
    setSelectedProjectId: vi.fn(),
    setAllProjects: vi.fn(),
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
  useAgentList: () => [{ id: "main", name: "Main", isDefault: true }],
  useRecentSessions: () => ({ sessions: [], loading: false, refetch: vi.fn() }),
  useInfiniteSessions: () => ({
    sessions: [],
    totalCount: 0,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMore: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobList: () => ({ jobs: [] }),
  useOperatorInbox: () => ({ messages: [] }),
}));

const gateway = vi.hoisted(() => ({
  status: "connected",
  request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method !== "search.query") return { ok: true, payload: {} };
    state.asked.push(params ?? {});
    return state.answer ? state.answer(params ?? {}) : { ok: true, payload: { hits: [], query: "", processingTimeMs: 1 } };
  }),
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));

import { GatewayContext } from "@/gateway/store";
import { SEARCH_QUERY_SETTLE_MS } from "@/components/shell/useShellSearch";
import { LOADER_DELAY_MS } from "@/hooks/useDelayedTrue";
import { SEARCH_SCOPES, type SearchScope } from "@/lib/search-scopes";
import SearchPage from "@/pages/Search";

/** What each scope finds for "refund": one hit of the kind the scope shows, and the words it shows it by. */
const FOUND: Record<SearchScope, { hit: Record<string, unknown>; shown: string }> = {
  all: {
    hit: { id: "job:j1", type: "job", source_id: "j1", job_id: "j1", title: "Refund job", body: "pay it back" },
    shown: "Refund job",
  },
  jobs: {
    hit: { id: "job:j1", type: "job", source_id: "j1", job_id: "j1", title: "Refund job", body: "pay it back" },
    shown: "Refund job",
  },
  agents: {
    hit: { id: "agent:a1", type: "agent", source_id: "a1", agent_id: "a1", title: "Refund agent", body: "handles refunds" },
    shown: "Refund agent",
  },
  files: {
    hit: {
      id: "file:f1",
      type: "workspace_file",
      source_id: "f1",
      workspace_id: "w1",
      title: "refund.md",
      body: "the policy",
    },
    shown: "refund.md",
  },
  sessions: {
    hit: {
      id: "session_message:c1:1",
      type: "session_message",
      source_id: "c1:1",
      session_key: "agent:main:c1",
      session_title: "Refund chat",
      title: "Refund chat",
      body: "pay it back",
      entry_id: "e1",
      turn_no: 1,
      message_role: "assistant",
    },
    shown: "Refund chat",
  },
};

function answering(hits: unknown[]): Answer {
  return { ok: true, payload: { hits, query: "", processingTimeMs: 1, estimatedTotalHits: hits.length } };
}

/** An answer the test settles itself, to hold a search in flight. */
function held(): { promise: Promise<Answer>; settle: (answer: Answer) => void } {
  let settle!: (answer: Answer) => void;
  const promise = new Promise<Answer>((resolve) => { settle = resolve; });
  return { promise, settle };
}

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

async function settle(ms = 0): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** Type into the box and let the page see it: the box waits for a pause before it writes `?q=`. */
async function typeQuery(value: string): Promise<void> {
  fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
  await settle(SEARCH_QUERY_SETTLE_MS + 10);
}

beforeEach(() => {
  vi.useFakeTimers();
  state.answer = null;
  state.asked = [];
  gateway.request.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(Object.keys(SEARCH_SCOPES) as SearchScope[])("the %s tab on Search", (scope) => {
  const query = scope === "all" ? "?q=" : `?scope=${scope}&q=`;
  const { hit, shown } = FOUND[scope];

  it("says No results when the query matches nothing", async () => {
    state.answer = async () => answering([]);
    renderSearch(`${query}zzzz`);
    await settle(50);

    expect(screen.getByText("No results for “zzzz”")).toBeTruthy();
    expect(screen.queryByText("Search failed")).toBeNull();
  });

  it("keeps the last results for a quick answer, blanks them for Searching... once the wait passes the delay, then says No results", async () => {
    // Frank, 2026-11-16: keep the old results while the next query runs; an answer within 300 ms swaps straight
    // in; past 300 ms the old results go and "Searching..." takes their place.
    state.answer = async () => answering([hit]);
    renderSearch(`${query}refund`);
    await settle(50);
    expect(screen.getByText(shown)).toBeTruthy();

    const next = held();
    state.answer = () => next.promise;
    await typeQuery("zzzz");
    // Still inside the delay: the last results stay, marked busy, and nothing yet says the new query found none.
    expect(screen.getByText(shown).closest("[aria-busy=true]")).not.toBeNull();
    expect(screen.queryByText(/No results/)).toBeNull();
    expect(screen.queryByText("Searching...")).toBeNull();

    // Past the delay: the old results are gone, and the page says it is searching.
    await settle(LOADER_DELAY_MS);
    expect(screen.queryByText(shown)).toBeNull();
    expect(screen.getByText("Searching...")).toBeTruthy();

    next.settle(answering([]));
    await settle(10);
    expect(screen.queryByText("Searching...")).toBeNull();
    expect(screen.getByText("No results for “zzzz”")).toBeTruthy();
  });

  it("swaps straight to a second query's answer that comes within the delay, with no blank between", async () => {
    state.answer = async () => answering([]);
    renderSearch(`${query}zzzz`);
    await settle(50);
    expect(screen.getByText("No results for “zzzz”")).toBeTruthy();

    const next = held();
    state.answer = () => next.promise;
    await typeQuery("refund");
    expect(screen.getByText("No results for “zzzz”")).toBeTruthy();
    next.settle(answering([hit]));
    await settle(10);
    expect(screen.getByText(shown)).toBeTruthy();
    expect(screen.queryByText("Searching...")).toBeNull();
  });

  it("names the query it answered, not the one being typed, while a newer one runs", async () => {
    state.answer = async () => answering([]);
    renderSearch(`${query}zzzz`);
    await settle(50);

    state.answer = () => held().promise;
    await typeQuery("yyyy");
    expect(screen.getByText("No results for “zzzz”")).toBeTruthy();
  });

  it("shows a failed search on its own, never over the last query's results", async () => {
    state.answer = async () => answering([hit]);
    renderSearch(`${query}refund`);
    await settle(50);
    expect(screen.getByText(shown)).toBeTruthy();

    state.answer = async () => ({ ok: false, error: { message: "Search query failed." } });
    await typeQuery("zzzz");
    await settle(10);

    expect(screen.getByText("Search failed")).toBeTruthy();
    expect(screen.queryByText(shown)).toBeNull();
    expect(screen.queryByText(/No results/)).toBeNull();
  });

  it("shows Searching... only once the wait outlasts the loader delay", async () => {
    const first = held();
    state.answer = () => first.promise;
    renderSearch(`${query}refund`);
    await settle(LOADER_DELAY_MS - 50);
    expect(screen.queryByText("Searching...")).toBeNull();

    await settle(100);
    expect(screen.getByText("Searching...")).toBeTruthy();
    // A busy ancestor can keep a screen reader from announcing the status inside it.
    expect(screen.getByText("Searching...").closest("[aria-busy=true]")).toBeNull();

    first.settle(answering([hit]));
    await settle(10);
    expect(screen.queryByText("Searching...")).toBeNull();
    expect(screen.getByText(shown)).toBeTruthy();
  });

  it("shows no Searching... for a search that answers within the delay", async () => {
    state.answer = async () => answering([hit]);
    renderSearch(`${query}refund`);
    await settle(LOADER_DELAY_MS + 100);

    expect(screen.queryByText("Searching...")).toBeNull();
    expect(screen.getByText(shown)).toBeTruthy();
  });
});
