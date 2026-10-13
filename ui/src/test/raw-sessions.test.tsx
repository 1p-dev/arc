/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  listProjectMemberIds: vi.fn(),
  gateway: null as unknown as { request: ReturnType<typeof vi.fn> },
  project: {
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "project-one" as string | undefined,
  },
}));

state.gateway = { request: state.request };

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/hooks/useAgentUsage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAgentUsage")>();
  return {
    ...actual,
    useAgentUsage: () => ({
      usage: {
        writer: { count: 1, lastUsedAt: 100 },
        researcher: { count: 2, lastUsedAt: 200 },
      },
      ready: true,
      record: vi.fn(),
    }),
  };
});

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    ...state.project,
    projects: [
      { id: "project-one", name: "Project one" },
      { id: "project-two", name: "Project two" },
    ],
    pinnedProjectIds: new Set<string>(),
  }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "writer", name: "Writer" },
    { id: "researcher", name: "Researcher" },
  ],
}));

vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, listProjectMemberIds: state.listProjectMemberIds };
});

vi.mock("@/hooks/useInfiniteSentinel", () => ({
  useInfiniteSentinel: () => undefined,
}));

vi.mock("@/components/AgentPicker", () => ({
  AgentPicker: ({ agents, value, onChange, specialOption, disabled }: {
    agents: Array<{ id: string; name: string }>;
    value: string;
    onChange: (value: string) => void;
    specialOption?: { value: string; label: string };
    disabled?: boolean;
  }) => (
    <select
      aria-label="Agent scope"
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {specialOption ? <option value={specialOption.value}>{specialOption.label}</option> : null}
      {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
    </select>
  ),
}));

import {
  SessionDetailView,
  SessionList,
  type SessionSummary,
} from "@/components/sessions/raw-sessions";

const indexedSession: SessionSummary = {
  sessionKey: "agent:writer:aa:session-one",
  sessionId: "session-one",
  agentId: "writer",
  projectId: "project-one",
  title: "Launch notes",
  lastText: "The latest compact line",
  messageCount: 14,
  totalTokens: 4_200,
  updatedAt: "2026-08-01T10:05:00.000Z",
};

beforeEach(() => {
  state.project.enabled = true;
  state.project.ready = true;
  state.project.allProjects = false;
  state.project.scopeProjectId = "project-one";
  state.request.mockReset();
  state.listProjectMemberIds.mockReset();
  state.listProjectMemberIds.mockImplementation((_gateway: unknown, projectId: string) => Promise.resolve({
    entityIds: projectId === "project-one" ? ["writer"] : ["researcher"],
    linkedEntityIds: ["writer", "researcher"],
  }));
  state.request.mockImplementation((method: string) => {
    if (method === "session_index.list" || method === "session_index.search") {
      return Promise.resolve({ ok: true, payload: { sessions: [indexedSession], total: 1 } });
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

describe("SessionList", () => {
  it("follows ProjectContext while preserving independent agent and search filters", async () => {
    const view = render(
      <MemoryRouter>
        <SessionList onSelect={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "session_index.list",
      expect.objectContaining({ projectId: "project-one" }),
    ));
    await waitFor(() => expect(state.listProjectMemberIds).toHaveBeenCalledWith(
      expect.anything(),
      "project-one",
      "agent",
    ));

    const agentScope = screen.getByRole("combobox", { name: "Agent scope" });
    await waitFor(() => expect(agentScope).not.toBeDisabled());
    expect(within(agentScope).getByRole("option", { name: "Writer" })).toBeInTheDocument();
    expect(within(agentScope).queryByRole("option", { name: "Researcher" })).not.toBeInTheDocument();
    expect(screen.getByText("Launch notes")).toBeInTheDocument();
    expect(screen.getByText("The latest compact line")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Launch notes in chat" })).toHaveAttribute(
      "href",
      "/chat/agent/writer/aa/session-one",
    );
    expect(screen.queryByRole("combobox", { name: "Project scope" })).not.toBeInTheDocument();

    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    view.rerender(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByText("Launch notes")).not.toBeInTheDocument();
    await waitFor(() => expect(state.request.mock.calls.some(([method, params]) => (
      method === "session_index.list" && !("projectId" in params)
    ))).toBe(true));
    await waitFor(() => expect(within(agentScope).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "All agents",
      "Researcher",
      "Writer",
    ]));

    fireEvent.change(agentScope, { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), {
      target: { value: "provider error" },
    });
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "session_index.search",
      expect.objectContaining({ query: "provider error", agentId: "writer" }),
    ), { timeout: 1_500 });
    const searchParams = state.request.mock.calls
      .filter(([method]) => method === "session_index.search")
      .at(-1)?.[1];
    expect(searchParams).not.toHaveProperty("projectId");

    state.project.allProjects = false;
    state.project.scopeProjectId = "project-two";
    view.rerender(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByText("Launch notes")).not.toBeInTheDocument();
    await waitFor(() => expect(state.listProjectMemberIds).toHaveBeenCalledWith(
      expect.anything(), "project-two", "agent",
    ));
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "session_index.search",
      expect.objectContaining({ projectId: "project-two", query: "provider error" }),
    ));
  });

  it("never requests or paints the previous scope while ProjectContext is unresolved", async () => {
    const view = render(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);
    expect(await screen.findByText("Launch notes")).toBeInTheDocument();
    state.request.mockClear();

    state.project.ready = false;
    state.project.scopeProjectId = undefined;
    view.rerender(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);

    expect(screen.queryByText("Launch notes")).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.request).not.toHaveBeenCalled();
  });

  it("waits for the new project's agent membership and keeps the visible and requested agent scopes identical", async () => {
    const view = render(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);
    const agentScope = screen.getByRole("combobox", { name: "Agent scope" });
    await waitFor(() => expect(agentScope).not.toBeDisabled());
    fireEvent.change(agentScope, { target: { value: "writer" } });

    let resolveProjectTwo!: (value: { entityIds: string[]; linkedEntityIds: string[] }) => void;
    state.listProjectMemberIds.mockImplementation((_gateway: unknown, projectId: string) => {
      if (projectId === "project-two") {
        return new Promise((resolve) => { resolveProjectTwo = resolve; });
      }
      return Promise.resolve({ entityIds: ["writer"], linkedEntityIds: ["writer", "researcher"] });
    });
    state.request.mockClear();
    state.project.scopeProjectId = "project-two";
    view.rerender(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);

    expect(agentScope).toBeDisabled();
    expect(agentScope).toHaveValue("__all_agents__");
    expect(within(agentScope).queryByRole("option", { name: "Writer" })).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.request).not.toHaveBeenCalled();

    await act(async () => {
      resolveProjectTwo({ entityIds: ["researcher"], linkedEntityIds: ["writer", "researcher"] });
    });
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "session_index.list",
      expect.objectContaining({ projectId: "project-two" }),
    ));
    const params = state.request.mock.calls.find(([method]) => method === "session_index.list")?.[1];
    expect(params).not.toHaveProperty("agentId");
    await waitFor(() => expect(agentScope).not.toBeDisabled());
    expect(within(agentScope).getByRole("option", { name: "Researcher" })).toBeInTheDocument();
  });

  it("describes a chat by its readable last line and says No messages yet only when there is none", async () => {
    const rows: SessionSummary[] = [
      {
        ...indexedSession,
        sessionKey: "agent:writer:aa:system-tail",
        sessionId: "system-tail",
        title: "Failure demo",
        lastText: "[System message]\nSystem messages provide platform context. The operator int…",
        messageCount: 3,
      },
      {
        ...indexedSession,
        sessionKey: "agent:writer:aa:job-tail",
        sessionId: "job-tail",
        title: "Memo job",
        lastText: '[[oc:task-event]] {"type":"completed","taskId":"66f4cf89","jobId":"12babea1","taskTitle":"Write the memo"}',
      },
      { ...indexedSession, sessionKey: "agent:writer:aa:fresh", sessionId: "fresh", title: "Fresh chat", lastText: null, messageCount: 0 },
    ];
    state.request.mockImplementation((method: string) => {
      if (method === "session_index.list" || method === "session_index.search") {
        return Promise.resolve({ ok: true, payload: { sessions: rows, total: rows.length } });
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    render(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);

    // A chat whose last row is a system entry has messages: no untrue "No messages yet", no system text.
    const systemTail = await screen.findByRole("button", { name: "Inspect Failure demo" });
    expect(systemTail).not.toHaveTextContent("No messages yet");
    expect(systemTail).not.toHaveTextContent("System messages provide");
    const jobTail = screen.getByRole("button", { name: "Inspect Memo job" });
    expect(jobTail).toHaveTextContent("Task completed: Write the memo");
    expect(jobTail).not.toHaveTextContent("66f4cf89");
    expect(screen.getByRole("button", { name: "Inspect Fresh chat" })).toHaveTextContent("No messages yet");
  });

  it("keeps Projects-disabled sessions global with no project control", async () => {
    state.project.enabled = false;
    state.project.scopeProjectId = undefined;
    render(<MemoryRouter><SessionList onSelect={vi.fn()} /></MemoryRouter>);

    await waitFor(() => expect(state.request).toHaveBeenCalledWith("session_index.list", expect.anything()));
    const params = state.request.mock.calls.find(([method]) => method === "session_index.list")?.[1];
    expect(params).not.toHaveProperty("projectId");
    expect(screen.queryByRole("combobox", { name: "Project scope" })).not.toBeInTheDocument();
  });
});

describe("SessionDetailView", () => {
  it("requests every transcript record and keeps transcript JSON on each row", async () => {
    state.request.mockImplementation((method: string) => {
      if (method !== "debug.session.read") throw new Error(`Unexpected request: ${method}`);
      return Promise.resolve({
        ok: true,
        payload: {
          sessionKey: indexedSession.sessionKey,
          sessionId: indexedSession.sessionId,
          totalMessages: 3,
          showing: 3,
          offset: 0,
          systemPrompt: "large-system-prompt-secret",
          systemPromptLength: 26,
          messages: [
            { index: 0, role: "session", raw: { type: "session", rowSecret: "header-row" } },
            {
              index: 1,
              role: "system-entry",
              storedRole: "user",
              content: "Provider unavailable",
              system: { type: "provider_failure", severity: "warning", data: { attempt: 2 } },
              raw: { type: "message", rowSecret: "system-row" },
            },
            { index: 2, role: "model_change", raw: { type: "model_change", rowSecret: "model-row" } },
          ],
          meta: { thinkingLevel: "high", customSessionField: "retained" },
        },
      });
    });

    render(
      <MemoryRouter>
        <SessionDetailView session={indexedSession} onBack={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "debug.session.read",
      expect.objectContaining({ messagesOnly: false, fullSystemPrompt: true, tokenAnalysis: true }),
    ));
    expect(await screen.findByText("system-entry")).toBeInTheDocument();
    expect(screen.getByText("model_change")).toBeInTheDocument();
    expect(screen.getByText("provider_failure · warning")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open chat" })).toHaveAttribute(
      "href",
      "/chat/agent/writer/aa/session-one",
    );

    const headerRawSummary = screen.getByText("Raw JSON", { selector: "summary" });
    const headerRawDetails = headerRawSummary.closest("details");
    expect(headerRawDetails).not.toHaveAttribute("open");
    expect(headerRawDetails).not.toHaveTextContent("system-row");
    expect(headerRawDetails).not.toHaveTextContent("large-system-prompt-secret");
    expect(headerRawDetails).toHaveTextContent("customSessionField");

    fireEvent.click(screen.getByText("#1").closest("button")!);
    const rowRawSummary = screen.getByText("Raw transcript record", { selector: "summary" });
    expect(rowRawSummary.closest("details")).not.toHaveAttribute("open");
    expect(rowRawSummary.closest("details")).toHaveTextContent("system-row");
  });
});
