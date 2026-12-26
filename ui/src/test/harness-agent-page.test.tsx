/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A harness agent's page (design `agents-ui`, step 4): the tabs, the Settings
 * and Advanced sections and the Runs on line that carry the controls the old
 * Harness list held. The rows are the roster's, so a made-up harness reads the
 * same as Claude Code. An ordinary agent's page is pinned beside it.
 */

const state = vi.hoisted(() => ({
  agents: [] as unknown[],
  toolsTab: vi.fn(() => null),
  request: vi.fn(),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({
    data: { defaultId: "main", mainKey: "agent:main:main", agents: state.agents },
    loading: false,
    error: null,
  }),
  useAgentTags: () => ({ tags: [], refetch: vi.fn() }),
  useAllTags: () => ({ tags: [], refetch: vi.fn() }),
  usePromptConfig: () => ({ config: null }),
  useConnectedModels: () => ({
    models: [{ id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic" }],
    allModels: [],
    providers: [],
    loading: false,
    error: null,
  }),
}));
vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => ({ getTable: async () => ({}), setTable: vi.fn(), setModelSwitch: vi.fn() }),
  findAgentRule: () => undefined,
  isAutoPick: () => false,
  listRefModels: () => [],
  withAgentRule: (table: unknown) => table,
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ listNamedWorkspaces: async () => [], getNamedWorkspace: async () => null }),
  useProviderAccounts: () => ({ data: {}, loading: false, refetch: vi.fn() }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, ready: true, scopeProjectId: undefined, selectedProject: undefined }),
  useProjectOptional: () => null,
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ setSelectedAgentId: vi.fn() }) }));
vi.mock("@/contexts/DevModeContext", () => ({ useDevMode: () => ({ devMode: false }) }));
vi.mock("@/components/PageShell", () => ({
  default: ({ stickyHeader, pageHeader, children }: { stickyHeader?: ReactNode; pageHeader?: ReactNode; children?: ReactNode }) =>
    createElement("main", null, stickyHeader, pageHeader, children),
}));
vi.mock("@/components/panels/PageWithTabs", () => ({
  PageWithTabs: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/components/workspace/WorkspaceExplorer", () => ({ default: () => null }));
vi.mock("@/components/agent-tools/AgentToolsTab", () => ({ AgentToolsTab: state.toolsTab }));
vi.mock("@/components/permissions/AgentPermissionsTab", () => ({
  AgentPermissionsTab: () => createElement("div", { "data-testid": "permissions-tab" }),
}));
vi.mock("@/components/permissions/useAgentPermissions", () => ({ useAgentPermissions: () => ({ display: null }) }));
vi.mock("@/components/agent-memory/AgentMemoryAccess", () => ({
  AgentMemoryAccess: () => createElement("div", { "data-testid": "memory-access" }),
}));
vi.mock("@/components/voice-page/agents/AgentVoiceSection", () => ({ AgentVoiceSection: () => null }));
vi.mock("@/components/PromptTab", () => ({ PromptTab: () => null }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));
vi.mock("@/pages/agents/InfoTab", () => ({ InfoTab: () => createElement("div", { "data-testid": "info-tab" }) }));
vi.mock("@/pages/agents/AvatarEditable", () => ({ AvatarEditable: () => null }));
vi.mock("@/pages/agents/AgentTagsEditor", () => ({ AgentTagsEditor: () => null }));
vi.mock("@/pages/agents/AgentStrengthsEditor", () => ({ AgentStrengthsEditor: () => null }));
vi.mock("@/pages/agents/AgentDeleteDialog", () => ({
  AgentDeleteDialog: ({ step }: { step: number }) =>
    step > 0 ? createElement("div", { "data-testid": "agent-delete-dialog", "data-step": String(step) }) : null,
}));
vi.mock("@/components/AgentChatButton", () => ({
  AgentChatButton: () => createElement("button", { "data-testid": "agent-chat-button" }, "Chat"),
}));
vi.mock("@/monitors/instances", () => ({
  agentsMonitor: { data: null, loading: false, error: null, on: vi.fn(() => () => {}), refresh: vi.fn() },
}));

import { GatewayContext } from "@/gateway/store";
import AgentDetail from "@/pages/AgentDetail";

const HARNESS = {
  id: "claude",
  displayName: "Claude Code",
  logo: "/harness-logos/claude.svg",
  seeded: false,
  machine: null,
  home: "/data/workspaces/robin",
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
};

function harnessAgent(id: string, harness: Record<string, unknown> = {}) {
  return {
    id,
    name: id === "claude" ? "Claude" : "Robin",
    executionKind: "acp",
    harness: { ...HARNESS, ...harness },
    profile: { strengths: "Reviews pull requests" },
  };
}

const ADA = { id: "ada", name: "Ada", executionKind: "embedded", profile: { strengths: "Writes" } };

function renderPage(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <GatewayContext.Provider
        value={{ status: "connected", request: state.request, on: () => () => {}, onStatus: () => () => {}, onEvent: () => () => {} } as never}
      >
        <Routes>
          <Route path="/agents/:name/*" element={<AgentDetail />} />
        </Routes>
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

const tabNames = (label: string) =>
  within(screen.getByRole("navigation", { name: label }))
    .getAllByRole("button")
    .map((button) => button.textContent?.trim())
    // The way back is an icon with no words of its own.
    .filter(Boolean);

const current = (label: string) =>
  within(screen.getByRole("navigation", { name: label }))
    .getAllByRole("button")
    .find((button) => button.getAttribute("aria-current") === "page")?.textContent?.trim();

beforeEach(() => {
  state.agents = [harnessAgent("robin"), harnessAgent("claude", { seeded: true }), ADA];
  state.toolsTab.mockClear();
  state.request.mockReset();
  state.request.mockImplementation(async (method: string) =>
    method === "agent.harness.get"
      ? {
          ok: true,
          payload: {
            choices: {
              harnesses: ["claude"],
              readOnly: { claude: true },
              mcpServers: [],
              machines: [],
              models: { models: ["anthropic/claude-sonnet-5"], automatic: "anthropic/claude-sonnet-5" },
            },
          },
        }
      : { ok: true, payload: {} },
  );
});

afterEach(cleanup);

describe("a harness agent's tabs", () => {
  it("are its name, Workspace, Settings, Projects and Advanced: no Skills, since its harness brings its own", () => {
    renderPage("/agents/robin");
    expect(tabNames("Agent sections")).toEqual(["Robin", "Workspace", "Settings", "Projects", "Advanced"]);
  });

  it("leave an ordinary agent's tabs as they were", () => {
    renderPage("/agents/ada");
    expect(tabNames("Agent sections")).toEqual(["Ada", "Workspace", "Skills", "Settings", "Projects", "Advanced"]);
  });

  it("say what it runs on under its description, once, and carry no notice on any tab", async () => {
    const { container } = renderPage("/agents/robin");
    const line = container.querySelector("[data-harness-runs-on]") as HTMLElement;
    expect(line).not.toBeNull();
    expect(within(line).getByRole("link", { name: "Claude Code" })).toHaveAttribute("href", "/agents/robin/settings/computer");
    expect(within(line).getByRole("link", { name: "Arc's own computer" })).toHaveAttribute("href", "/agents/robin/settings/computer");
    // No default model: Automatic, and the model that means now, from the runtime.
    expect(await within(line).findByRole("link", { name: "Automatic: Claude Sonnet 5" })).toHaveAttribute(
      "href",
      "/agents/robin/settings",
    );
    expect(container.querySelector("[data-harness-agent-note]")).toHaveTextContent(
      "Its harness brings its own skills, so it has no Skills tab.",
    );
    expect(container.querySelector("[data-harness-agent-notice]")).toBeNull();
  });

  it("name the model it runs on when it has a default, and the computer when it is paired", () => {
    state.agents = [harnessAgent("robin", { model: "anthropic/claude-sonnet-5", machine: "runner-host" })];
    const { container } = renderPage("/agents/robin");
    const line = container.querySelector("[data-harness-runs-on]") as HTMLElement;
    expect(within(line).getByRole("link", { name: "Claude Sonnet 5" })).toBeInTheDocument();
    expect(within(line).getByRole("link", { name: "runner-host" })).toBeInTheDocument();
    // A default names the model already: the runtime is not asked what Automatic means.
    expect(state.request).not.toHaveBeenCalledWith("agent.harness.get", expect.anything());
  });

  it.each([
    ["null", null],
    ["empty string", ""],
    ["local", "local"],
  ] as const)(
    "show No computer set linking to Computer for an ownSignIn harness when stored machine is %s",
    (_label, storedMachine) => {
      state.agents = [
        harnessAgent("robin", {
          id: "antigravity",
          displayName: "Antigravity CLI",
          ownSignIn: true,
          machine: storedMachine,
          model: "google/gemini-pro",
        }),
      ];
      const { container } = renderPage("/agents/robin");
      const line = container.querySelector("[data-harness-runs-on]") as HTMLElement;
      expect(within(line).getByRole("link", { name: "No computer set" })).toHaveAttribute(
        "href",
        "/agents/robin/settings/computer",
      );
      expect(within(line).queryByRole("link", { name: "Arc's own computer" })).toBeNull();
    },
  );

  it("show the paired computer name for an ownSignIn harness when one is set", () => {
    state.agents = [
      harnessAgent("robin", {
        id: "antigravity",
        displayName: "Antigravity CLI",
        ownSignIn: true,
        machine: "runner-host",
        model: "google/gemini-pro",
      }),
    ];
    const { container } = renderPage("/agents/robin");
    const line = container.querySelector("[data-harness-runs-on]") as HTMLElement;
    expect(within(line).getByRole("link", { name: "runner-host" })).toHaveAttribute(
      "href",
      "/agents/robin/settings/computer",
    );
    expect(within(line).queryByRole("link", { name: "No computer set" })).toBeNull();
  });

  it.each([
    ["empty string", ""],
    ["local", "local"],
  ] as const)("keep endpoint harnesses showing Arc's own computer when stored machine is %s", (_label, storedMachine) => {
    state.agents = [harnessAgent("robin", { machine: storedMachine, model: "anthropic/claude-sonnet-5" })];
    const { container } = renderPage("/agents/robin");
    const line = container.querySelector("[data-harness-runs-on]") as HTMLElement;
    expect(within(line).getByRole("link", { name: "Arc's own computer" })).toHaveAttribute(
      "href",
      "/agents/robin/settings/computer",
    );
    expect(within(line).queryByRole("link", { name: "No computer set" })).toBeNull();
  });

  it("take the mark and the name from the roster, so a harness no table lists reads the same", () => {
    state.agents = [harnessAgent("robin", { id: "futurecode", displayName: "FutureCode", logo: undefined })];
    const { container } = renderPage("/agents/robin");
    const line = container.querySelector("[data-harness-runs-on]") as HTMLElement;
    expect(within(line).getByRole("link", { name: "FutureCode" })).toBeInTheDocument();
    expect(line.querySelector("img")).toBeNull();
  });

  it("show the note on the first tab only", () => {
    const { container } = renderPage("/agents/robin/settings");
    expect(container.querySelector("[data-harness-agent-note]")).toBeNull();
    expect(container.querySelector("[data-harness-runs-on]")).toBeNull();
  });
});

describe("a harness agent's Settings", () => {
  it("are Model, Computer and Memory, and the bare path opens on Model", () => {
    const { container } = renderPage("/agents/robin/settings");
    expect(tabNames("Settings sections")).toEqual(["Model", "Computer", "Memory"]);
    expect(current("Settings sections")).toBe("Model");
    expect(container.querySelector('[data-harness-part="model"]')).not.toBeNull();
    expect(screen.queryByTestId("permissions-tab")).toBeNull();
  });

  it("open Computer at its own path, with the settings the Harness list held", () => {
    const { container } = renderPage("/agents/robin/settings/computer");
    expect(current("Settings sections")).toBe("Computer");
    const part = container.querySelector('[data-harness-part="computer"]') as HTMLElement;
    expect(within(part).getByText("/data/workspaces/robin")).toBeInTheDocument();
    expect(container.querySelector('[data-harness-part="model"]')).toBeNull();
  });

  it("read a link to Permissions or Voice, which it does not have, as Model", () => {
    const { container, unmount } = renderPage("/agents/robin/settings/permissions");
    expect(current("Settings sections")).toBe("Model");
    expect(container.querySelector('[data-harness-part="model"]')).not.toBeNull();
    unmount();
    renderPage("/agents/robin/settings/voice");
    expect(current("Settings sections")).toBe("Model");
  });

  it("keep Memory", () => {
    renderPage("/agents/robin/settings/memory");
    expect(screen.getByTestId("memory-access")).toBeInTheDocument();
  });

  it("leave an ordinary agent opening on Permissions", () => {
    renderPage("/agents/ada/settings");
    expect(tabNames("Settings sections")).toEqual(["Permissions", "Models", "Voice", "Memory"]);
    expect(screen.getByTestId("permissions-tab")).toBeInTheDocument();
  });
});

describe("a harness agent's Advanced", () => {
  it("holds Tools, which are its MCP servers and not Arc's tool list, and Dangerous", () => {
    const { container } = renderPage("/agents/robin/advanced");
    expect(tabNames("Advanced sections")).toEqual(["Tools", "Dangerous"]);
    expect(container.querySelector('[data-harness-part="tools"]')).not.toBeNull();
    expect(state.toolsTab).not.toHaveBeenCalled();
  });

  it("has no Prompt: a link to it opens Tools", () => {
    renderPage("/agents/robin/advanced/prompt");
    expect(current("Advanced sections")).toBe("Tools");
  });

  it("offers Delete for an agent somebody made", () => {
    renderPage("/agents/robin/advanced/dangerous");
    expect(screen.getByRole("button", { name: "Delete this agent" })).toBeInTheDocument();
  });

  it("says Arc's own harness agents cannot be deleted, and offers no Delete", () => {
    renderPage("/agents/claude/advanced/dangerous");
    expect(screen.queryByRole("button", { name: "Delete this agent" })).toBeNull();
    expect(screen.getByText(/one of Arc's own harness agents/)).toBeInTheDocument();
  });

  it("leaves an ordinary agent's Advanced with Tools, Prompt and Dangerous", async () => {
    renderPage("/agents/ada/advanced");
    await waitFor(() => expect(state.toolsTab).toHaveBeenCalled());
    expect(tabNames("Advanced sections")).toEqual(["Tools", "Prompt", "Dangerous"]);
  });
});

describe("the foot of an agent's page", () => {
  it.each(["/agents/ada/advanced/tools", "/agents/ada/advanced/prompt", "/agents/robin/advanced/tools"])(
    "leaves room under the tab's last row for the Help launcher at %s",
    (path) => {
      renderPage(path);
      // 48px here and the page's own 40px (PageShell's py-10) pass the launcher's top edge, 80px off the foot.
      expect(screen.getByTestId("agent-page-body")).toHaveClass("md:pb-12");
    },
  );
});

describe("an agent whose harness is no longer supported", () => {
  it("shows one plain warning notice with a Delete this agent button and hides the chat button", () => {
    const noticeText = "Gemini CLI has been replaced by Antigravity. This agent no longer runs.";
    state.agents = [
      {
        id: "gemini-code",
        name: "Gemini Code",
        isDefault: false,
        executionKind: "acp",
        unavailableHarnessNotice: noticeText,
        sessions: { count: 0 },
      },
    ];
    const { container } = renderPage("/agents/gemini-code");
    const notice = container.querySelector("[data-unavailable-harness-notice]") as HTMLElement;
    expect(notice).not.toBeNull();
    expect(notice).toHaveTextContent(noticeText);
    expect(container.querySelector("[data-harness-runs-on]")).toBeNull();
    expect(screen.queryByTestId("agent-chat-button")).toBeNull();

    const deleteBtn = within(notice).getByRole("button", { name: "Delete this agent" });
    expect(screen.queryByTestId("agent-delete-dialog")).toBeNull();
    fireEvent.click(deleteBtn);
    expect(screen.getByTestId("agent-delete-dialog")).toHaveAttribute("data-step", "1");
  });
});
