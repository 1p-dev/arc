/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  listProjectMemberIds: vi.fn(),
  gateway: null as unknown as { request: ReturnType<typeof vi.fn> },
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
    enabled: true,
    selectedProjectId: "project-one",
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

vi.mock("@/components/ProjectPicker", () => ({
  ProjectPicker: ({ projects, value, onChange, specialOption }: {
    projects: Array<{ id: string; name: string }>;
    value: string;
    onChange: (value: string) => void;
    specialOption?: { value: string; label: string };
  }) => (
    <select aria-label="Project scope" value={value} onChange={(event) => onChange(event.target.value)}>
      {specialOption ? <option value={specialOption.value}>{specialOption.label}</option> : null}
      {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
    </select>
  ),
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
  it("starts from the current project, scopes agents locally, searches, and links to chat", async () => {
    render(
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

    fireEvent.change(screen.getByRole("combobox", { name: "Project scope" }), {
      target: { value: "project-two" },
    });
    await waitFor(() => expect(state.listProjectMemberIds).toHaveBeenCalledWith(
      expect.anything(),
      "project-two",
      "agent",
    ));
    await waitFor(() => expect(within(agentScope).getByRole("option", { name: "Researcher" })).toBeInTheDocument());
    expect(within(agentScope).queryByRole("option", { name: "Writer" })).not.toBeInTheDocument();
    expect(agentScope).toHaveValue("__all_agents__");
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "session_index.list",
      expect.objectContaining({ projectId: "project-two" }),
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Project scope" }), {
      target: { value: "__all_projects__" },
    });
    await waitFor(() => expect(within(agentScope).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "All agents",
      "Researcher",
      "Writer",
    ]));

    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), {
      target: { value: "provider error" },
    });
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "session_index.search",
      expect.objectContaining({ query: "provider error" }),
    ), { timeout: 1_500 });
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
