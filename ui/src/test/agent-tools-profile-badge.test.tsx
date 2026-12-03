/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentToolsState, ToolCatalogue } from "@/monitors/hooks";

const mockData = vi.hoisted(() => ({
  state: null as AgentToolsState | null,
}));

const CATALOGUE: ToolCatalogue = {
  groups: [
    {
      id: "worker",
      label: "Worker",
      description: "Executes domain work.",
      template: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
    },
    {
      id: "coordinator",
      label: "Coordinator",
      description: "Orchestrates jobs.",
      template: { profile: "messaging", alsoAllow: ["teammate", "tools_load"] },
    },
  ],
  profiles: [
    { id: "coding", label: "Coding", tools: ["read", "write", "exec"] },
    { id: "messaging", label: "Messaging", tools: ["message"] },
  ],
  tools: [
    { name: "read", label: null, description: "Read files", source: "player-one" },
    { name: "write", label: null, description: "Write files", source: "player-one" },
    { name: "exec", label: null, description: "Run shell commands", source: "player-one" },
    { name: "teammate", label: null, description: "Message an agent", source: "player-one" },
    { name: "tools_load", label: null, description: "Load tools", source: "plugin" },
    { name: "message", label: null, description: "Send messages", source: "player-one" },
  ],
};

vi.mock("@/monitors/hooks", () => ({
  useAgentTools: () => ({
    state: mockData.state,
    loading: false,
    error: null,
    refetch: vi.fn(async () => {}),
  }),
  useToolCatalogue: () => ({
    catalogue: CATALOGUE,
    loading: false,
    error: null,
  }),
  setAgentTools: vi.fn(async () => ({})),
  clearAgentTools: vi.fn(async () => {}),
  previewStaleToolName: vi.fn(),
  removeStaleToolName: vi.fn(),
}));

import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";

afterEach(cleanup);

describe("Agent Tools profile vs base tools labels", () => {
  it("shows the agent's real worker profile separately from the group's coding base tool set", () => {
    mockData.state = {
      agentId: "ui-coder",
      agentProfile: "worker",
      stored: false,
      policySource: "role-default",
      group: "worker",
      alsoAllow: [],
      deny: [],
      resolved: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
      current: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
    };

    render(<AgentToolsTab agentId="ui-coder" agentLabel="UI Coder" />);

    const section = screen.getByTestId("agent-tools");
    expect(section).toHaveTextContent("Profile: worker");
    expect(section).toHaveTextContent("base tools: coding set");
    expect(section).not.toHaveTextContent(/profile coding/i);
  });

  it("shows a coding agent's real profile and a coordinator's messaging base set", () => {
    mockData.state = {
      agentId: "coder-arc",
      agentProfile: "coding",
      stored: false,
      policySource: "role-default",
      group: "worker",
      alsoAllow: [],
      deny: [],
      resolved: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
      current: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
    };

    const { rerender } = render(<AgentToolsTab agentId="coder-arc" agentLabel="Arc Coder" />);
    expect(screen.getByTestId("agent-tools")).toHaveTextContent("Profile: coding");
    expect(screen.getByTestId("agent-tools")).toHaveTextContent("base tools: coding set");

    mockData.state = {
      agentId: "lead",
      agentProfile: "coordinator",
      stored: false,
      policySource: "role-default",
      group: "coordinator",
      alsoAllow: [],
      deny: [],
      resolved: { profile: "messaging", alsoAllow: ["teammate", "tools_load"] },
      current: { profile: "messaging", alsoAllow: ["teammate", "tools_load"] },
    };

    rerender(<AgentToolsTab agentId="lead" agentLabel="Lead" />);
    expect(screen.getByTestId("agent-tools")).toHaveTextContent("Profile: coordinator");
    expect(screen.getByTestId("agent-tools")).toHaveTextContent("base tools: messaging set");
  });

  it("omits the real profile label cleanly when an older gateway does not send agentProfile", () => {
    mockData.state = {
      agentId: "ui-coder",
      stored: false,
      policySource: "role-default",
      group: "worker",
      alsoAllow: [],
      deny: [],
      resolved: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
      current: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
    };

    render(<AgentToolsTab agentId="ui-coder" />);

    const section = screen.getByTestId("agent-tools");
    expect(section).not.toHaveTextContent("Profile:");
    expect(section).toHaveTextContent("base tools: coding set");
  });
});
