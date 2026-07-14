/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  conversations: [] as Array<Record<string, unknown>>,
  stopConversation: vi.fn(),
  refresh: vi.fn(async () => undefined),
}));

vi.mock("@/hooks/useActiveAgentConversations", () => ({
  useActiveAgentConversations: () => ({
    conversations: state.conversations,
    loading: false,
    error: null,
    stoppingSessionKey: null,
    refresh: state.refresh,
    stopConversation: state.stopConversation,
  }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: [
      {
        id: "project-one",
        name: "Client Launch",
        description: null,
        avatar: { kind: "initials" },
        counts: {},
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
      {
        id: "project-two",
        name: "Internal",
        description: null,
        avatar: { kind: "initials" },
        counts: {},
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
    ],
    loading: false,
  }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    {
      id: "writer",
      name: "Writer",
      identity: { name: "Writer", avatarUrl: "/writer.png" },
      profile: { description: "Launch copy and content" },
    },
    {
      id: "researcher",
      name: "Researcher",
      identity: { name: "Researcher", avatarUrl: "/researcher.png" },
    },
  ],
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
}));

import ActiveAgents from "@/pages/ActiveAgents";

function conversation(overrides: Record<string, unknown> = {}) {
  const sessionKey = String(overrides.sessionKey ?? "agent:writer:aa:launch");
  const runId = String(overrides.runId ?? "run-one");
  return {
    sessionKey,
    sessionId: "session-one",
    agentId: "writer",
    projectId: "project-one",
    startedAt: Date.now() - 90_000,
    runs: [{
      sessionKey,
      sessionId: "session-one",
      runId,
      agentId: "writer",
      projectId: "project-one",
      startedAt: Date.now() - 90_000,
      origin: "chat",
    }],
    session: {
      sessionKey,
      sessionId: "session-one",
      agentId: "writer",
      title: "Launch plan",
      createdAt: "2026-07-14T10:00:00.000Z",
      updatedAt: "2026-07-14T10:05:00.000Z",
      lastText: "Durable reply",
    },
    latestLine: { role: "assistant", text: "Durable reply" },
    liveText: "Live answer being typed",
    liveUpdatedAt: Date.now(),
    ...overrides,
  };
}

function renderPage(path = "/manage/active-agents/by-project") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/manage/active-agents/by-project" element={<ActiveAgents />} />
        <Route path="/manage/active-agents/by-project/:projectId" element={<ActiveAgents />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.stopConversation.mockReset();
  state.refresh.mockClear();
  state.conversations = [
    conversation(),
    conversation({
      sessionKey: "agent:researcher:aa:internal",
      sessionId: "session-two",
      runId: "run-two",
      agentId: "researcher",
      projectId: "project-two",
      session: {
        sessionKey: "agent:researcher:aa:internal",
        sessionId: "session-two",
        agentId: "researcher",
        title: "Market research",
        createdAt: "2026-07-14T09:00:00.000Z",
        updatedAt: "2026-07-14T09:10:00.000Z",
        lastText: "Collecting sources",
      },
      latestLine: { role: "user", text: "Collect the latest sources" },
      liveText: null,
      liveUpdatedAt: null,
    }),
  ];
});

describe("ActiveAgents", () => {
  it("renders a clean conversation card with a full avatar, moving line and chat controls", () => {
    renderPage();

    expect(screen.getByText("Client Launch")).toBeInTheDocument();
    expect(screen.getByText("Internal")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Writer" })).toHaveClass("h-16", "w-16");
    expect(screen.getByText("Live answer being typed")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Launch plan" })).toHaveAttribute(
      "href",
      "/chat/agent/writer/aa/launch",
    );
    expect(screen.getAllByText("Chat created")).toHaveLength(2);
    expect(screen.getAllByText("Last updated")).toHaveLength(2);

    fireEvent.click(screen.getAllByRole("button", { name: "Stop agent" })[0]);
    expect(state.stopConversation).toHaveBeenCalledWith(state.conversations[0]);
  });

  it("honours an exact project route independently of the selected header project", () => {
    renderPage("/manage/active-agents/by-project/project-two");

    expect(screen.getByText("Market research")).toBeInTheDocument();
    expect(screen.queryByText("Launch plan")).not.toBeInTheDocument();
    expect(screen.getByText("Live conversations in Internal.")).toBeInTheDocument();
  });

  it("uses a Global group only for unresolved project ids", () => {
    state.conversations = [conversation({ projectId: "legacy-project" })];
    renderPage();

    expect(screen.getByRole("heading", { name: "Global" })).toBeInTheDocument();
  });
});
