/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The "All" tab listed the index's hits one row per message, each titled with
 * its chat's name, so a chat that matched often filled the page with rows that
 * read as copies (mai, 2026-11-15: one chat 13 times in 40 rows). It now folds
 * a chat's hits into one result the way a web search folds one site's pages.
 */

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  selectedProjectId: "project-a",
  searchCalls: [] as Array<Record<string, unknown>>,
  infiniteCalls: [] as Array<Record<string, unknown>>,
  hits: [] as Array<Record<string, unknown>>,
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

vi.mock("@/gateway/jobsApi", () => ({
  useJobList: () => ({ jobs: [] }),
  useOperatorInbox: () => ({ messages: [] }),
  useSearch: (params: Record<string, unknown>) => {
    state.searchCalls.push(params);
    return {
      results: { hits: state.hits, query: "refund", processingTimeMs: 1, estimatedTotalHits: state.hits.length },
      loading: false,
      error: null,
    };
  },
}));

import { GatewayContext } from "@/gateway/store";
import SearchPage from "@/pages/Search";

const gateway = {
  status: "connected",
  request: vi.fn(async () => ({ ok: true, payload: {} })),
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
};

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

const chatA = "agent:main:aa:chat-a";

function message(seq: number, sessionKey: string, text: string): Record<string, unknown> {
  return {
    id: `session_message:${sessionKey}:l:${seq}:c0`,
    type: "session_message",
    source_id: `${sessionKey}:l:${seq}`,
    session_key: sessionKey,
    session_title: sessionKey === chatA ? "Refund chat" : "Other chat",
    title: sessionKey === chatA ? "Refund chat" : "Other chat",
    body: text,
    entry_id: `e${seq}`,
    turn_no: seq,
    message_role: "assistant",
    speaker: "agent",
  };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.selectedProjectId = "project-a";
  state.searchCalls = [];
  state.infiniteCalls = [];
  state.hits = [
    message(1, chatA, "first refund match"),
    message(2, chatA, "second refund match"),
    { id: "job-1", type: "job", title: "Refund job", body: "refund job body", source_id: "job-1", job_id: "job-1" },
    message(3, chatA, "third refund match"),
    message(4, chatA, "fourth refund match"),
    message(9, "agent:main:aa:chat-b", "other chat refund"),
  ];
});

describe("Search All tab results", () => {
  it("shows one result per chat with its first two hits, and folds the rest behind 'more from this chat'", () => {
    renderSearch("?q=refund");

    // Three results: chat A, the job, chat B; not six rows.
    expect(screen.getByText("Results").nextElementSibling?.textContent).toBe("3");
    // The chat's title heads its result once, not once per message.
    expect(screen.getAllByText("Refund chat")).toHaveLength(1);
    expect(screen.getByText("first refund match")).toBeTruthy();
    expect(screen.getByText("second refund match")).toBeTruthy();
    expect(screen.queryByText("third refund match")).toBeNull();
    expect(screen.queryByText("fourth refund match")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "2 more from this chat" }));
    expect(screen.getByText("third refund match")).toBeTruthy();
    expect(screen.getByText("fourth refund match")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /more from this chat/ })).toBeNull();
  });

  it("keeps the chat result where its best hit ranked", () => {
    renderSearch("?q=refund");

    const titles = screen.getAllByText(/Refund chat|Refund job|Other chat/).map((node) => node.textContent);
    expect(titles).toEqual(["Refund chat", "Refund job", "Other chat"]);
  });

  it("labels a chat's result Chat and a job's Job, never the Message of whichever hit ranked first", () => {
    renderSearch("?q=refund");

    const labels = screen.getAllByText(/^(Chat|Job|Message)$/).map((node) => node.textContent);
    expect(labels).toEqual(["Chat", "Job", "Chat"]);
  });

  it("hands the focus to the first hit 'more from this chat' brings in, so the keyboard is not dropped on the page", () => {
    renderSearch("?q=refund");

    fireEvent.click(screen.getByRole("button", { name: "2 more from this chat" }));

    expect(document.activeElement?.textContent).toContain("third refund match");
  });

  it("shows an agent reply without its progress notes, and a file's text as written", () => {
    state.hits = [
      {
        ...message(1, chatA, "[*] Checking whether the refund is due\nThe refund is due in full."),
        message_role: "assistant",
      },
      { id: "file-1", type: "workspace_file", title: "notes.md", body: "[*] a file's own line", source_id: "f", workspace_id: "ws" },
    ];
    renderSearch("?q=refund");

    expect(screen.getByText("The refund is due in full.")).toBeTruthy();
    expect(screen.queryByText(/Checking whether the refund is due/)).toBeNull();
    expect(screen.getByText("[*] a file's own line")).toBeTruthy();
  });
});
