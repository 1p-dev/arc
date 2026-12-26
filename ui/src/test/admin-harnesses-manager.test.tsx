/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
import {
  HarnessManagerSourceProvider,
  type CoderProjectRef,
  type CodersViewData,
  type HarnessManagerDataSource,
  type HarnessesOverviewResponse,
} from "@/gateway/harnessManager";
import { forgetHarnessPools, type HarnessPoolView } from "@/gateway/harnessPool";

const state = vi.hoisted(() => ({
  gateway: {
    httpBaseUrl: "https://mai.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn(() => () => {}),
  },
  routing: {
    getTable: vi.fn(async () => ({ rules: [] })),
    setTable: vi.fn(async () => ({ diagnostics: [] })),
    setModelSwitch: vi.fn(async () => {}),
  },
  toast: { success: vi.fn(), error: vi.fn() },
  contextProjects: [] as Array<{ id: string; name: string; defaultPoolId?: string; allowedPools?: string[] }>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProjectOptional: () =>
    state.contextProjects.length > 0
      ? { projects: state.contextProjects, setSelectedProjectId: vi.fn() }
      : null,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/gateway/routing", async (original) => ({
  ...(await original<typeof import("@/gateway/routing")>()),
  useRoutingApi: () => state.routing,
}));
vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [], loading: false, error: null }),
}));
vi.mock("@/components/ModelRoutingEditor", () => ({
  ModelRoutingEditor: (props: { modelList: string[] }) => (
    <div data-testid="routing-list">{props.modelList.join(",")}</div>
  ),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
  useOptionalSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import { buildCoderGroups, coderInheritTarget } from "@/pages/admin/harnesses/CodersTab";

const NOW = Date.UTC(2026, 11, 14, 21, 0, 0);

const POOLS: AccountPool[] = [
  { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["anthropic:work"], strategy: { kind: "inherit" }, accountCount: 1 },
  { id: "team-b", name: "Team B Pool", isDefault: false, accountOrder: ["anthropic:b"], strategy: { kind: "inherit" }, accountCount: 1 },
];

const CLAUDE_VIEW: HarnessPoolView = {
  harness: "claude",
  scope: "harness:claude",
  transportMode: "endpoint-routed",
  poolId: "default",
  poolName: "Default Pool",
  routingProfile: "claude-code",
  profile: "claude-code",
  rule: {
    id: "harness-claude",
    enabled: true,
    when: [{ provider: "scope", value: "harness:claude" }],
    use: { models: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"] },
  },
  onLimit: "fallover",
  readyAccounts: [
    { profileId: "anthropic:work", provider: "anthropic", label: "Work", state: "ready" },
    { profileId: "anthropic:spare", provider: "anthropic", label: "Spare", state: "ready" },
  ],
  list: [],
  pools: [],
  sessions: [
    {
      sessionKey: "agent:coder-alpha:acp:run-1",
      label: "Fix auth",
      state: "running",
      mode: "persistent",
      liveTurn: true,
      lastActivityAt: NOW - 60_000,
      accounts: [{ provider: "anthropic", profileId: "anthropic:work" }],
    },
  ],
  settings: {
    maker: "Anthropic",
    reporting: { on: false, source: "default", switches: "DISABLE_TELEMETRY=1", sources: [] },
    connectors: { on: false, source: "default", service: "claude.ai", switches: "ENABLE_CLAUDEAI_MCP_SERVERS=false", doc: "" },
  },
  now: NOW,
};

const CODEX_VIEW: HarnessPoolView = {
  ...CLAUDE_VIEW,
  harness: "codex",
  scope: "harness:codex",
  poolId: "team-b",
  poolName: "Team B Pool",
  routingProfile: "codex",
  profile: "codex",
  rule: {
    id: "harness-codex",
    enabled: true,
    when: [{ provider: "scope", value: "harness:codex" }],
    use: { models: ["openai-codex/gpt-6.2-sol"] },
  },
  sessions: [],
  settings: {
    maker: "OpenAI",
    reporting: { on: false, source: "default", switches: "", sources: [] },
  },
};

const ANTIGRAVITY_VIEW: HarnessPoolView = {
  harness: "antigravity",
  scope: "harness:antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: "node-linux",
  machines: [
    { nodeId: "node-linux", displayName: "workstation-linux", online: true, signedIn: true, quotaState: "healthy", activeSessions: 2, staleSessions: 0 },
    { nodeId: "node-win", displayName: "workstation-win", online: true, signedIn: true, quotaState: "healthy", activeSessions: 1, staleSessions: 0 },
  ],
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [
    {
      sessionKey: "agent:agy-alpha:acp:run-2",
      label: "Build UI",
      state: "running",
      mode: "persistent",
      liveTurn: true,
      lastActivityAt: NOW - 30_000,
      accounts: [],
    },
  ],
  now: NOW,
};

function makeUnsupportedSource(): HarnessManagerDataSource {
  return {
    getMachines: async () => ({ supported: false }),
    getMachine: async () => ({ supported: false }),
    getOverview: async () => ({ supported: false }),
    getEffectivePool: async () => ({ supported: false }),
    setMachineSeatLimit: async () => {
      throw new Error("unknown method");
    },
    listSignIns: async () => ({ supported: false }),
    refreshSignIns: async () => ({ supported: false }),
    reauthSignIn: async () => {
      throw new Error("unknown method");
    },
    getQuota: async () => ({ supported: false }),
    refreshQuota: async () => ({ supported: false }),
  };
}

function setupGateway() {
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "pools.list") {
      return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
    }
    if (method === "agents.list") {
      return {
        ok: true,
        payload: {
          agents: [
            {
              id: "coder-alpha",
              name: "Coder Alpha",
              executionKind: "acp",
              harness: {
                id: "claude",
                displayName: "Claude Code",
                seeded: false,
                machine: "workstation-linux",
                mayChange: "anything",
                reach: "computer",
                readOnly: false,
                model: null,
                models: [],
                mcpServers: [],
              },
            },
            {
              id: "agy-alpha",
              name: "Antigravity Alpha",
              executionKind: "acp",
              harness: {
                id: "antigravity",
                displayName: "Antigravity CLI",
                seeded: false,
                machine: "workstation-linux",
                mayChange: "folder",
                reach: "folder",
                readOnly: false,
                model: null,
                models: [],
                mcpServers: [],
                ownSignIn: true,
              },
            },
          ],
        },
      };
    }
    if (method === "agent.harness.get") {
      return {
        ok: true,
        payload: {
          choices: { machines: ["workstation-linux", "workstation-win"] },
        },
      };
    }
    if (method === "agent.harness.set") {
      return { ok: true, payload: { ok: true } };
    }
    if (method === "harnesses.pool.get") {
      const h = String(params?.harness ?? "claude");
      if (h === "antigravity") return { ok: true, payload: ANTIGRAVITY_VIEW };
      if (h === "codex") return { ok: true, payload: CODEX_VIEW };
      return { ok: true, payload: { ...CLAUDE_VIEW, harness: h, scope: `harness:${h}` } };
    }
    if (method === "routing.profiles.set") {
      return { ok: true, payload: { profile: { id: params?.id } } };
    }
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
}

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.routing.getTable.mockReset().mockResolvedValue({ rules: [] });
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.contextProjects = [];
  setupGateway();
});

afterEach(() => cleanup());

describe("Admin > Harnesses 4-tab shell, Coders tab, and Harnesses overview tab (T-1214)", () => {
  it("opens Coders first at /admin/harnesses with tabs in settled order (Coders, Machines, Harnesses, LLM Endpoints) and quiet Not available yet when overview RPC has not landed", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeUnsupportedSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Coder Alpha");
    await screen.findByText("Antigravity Alpha");

    const tabs = [...container.querySelectorAll('[data-tab-header-tabs="true"] [data-harnesses-tab]')].map((el) =>
      el.getAttribute("data-harnesses-tab"),
    );
    expect(tabs).toEqual(["coders", "machines", "harnesses", "endpoints"]);
    expect(container.querySelector('[data-harnesses-tab="coders"]')?.getAttribute("aria-current")).toBe("page");

    // No Overview or Sessions tabs.
    expect(screen.queryByRole("link", { name: "Overview" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Sessions" })).toBeNull();

    // Missing runtime fields show quiet "Not available yet", never fake values.
    expect(container.textContent).toContain("Project grouping: not available yet");
    expect(container.querySelectorAll("[data-not-available-yet]").length).toBeGreaterThan(0);

    // Real running count from harnesses.pool.get renders active chat link.
    const coderRow = container.querySelector('[data-coder-row="coder-alpha"]') as HTMLElement;
    expect(within(coderRow).getAllByRole("link", { name: /Open 1 running chats for Coder Alpha/i })[0]).toHaveAttribute(
      "href",
      "/chat/agent/coder-alpha/acp/run-1",
    );
  });

  it("renders project groups, Isolated store wording, optional seat readouts, and warns only for a machine sign-in shared across projects, grouping shared endpoint coders by reach", async () => {
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [
        { id: "proj-a", name: "Project Alpha", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
        { id: "proj-b", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
      ],
      availableMachines: [
        { name: "local", kind: "local", online: true },
        { name: "workstation-linux", kind: "sidekick", online: true },
        { name: "workstation-win", kind: "sidekick", online: true },
      ],
      coders: [
        {
          agentId: "coder-shared-ep",
          name: "Shared Claude",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [
            { id: "proj-a", name: "Project Alpha", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
            { id: "proj-b", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
          ],
          agentPoolId: null,
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          seat: { running: 2, limit: 12 },
          runningCount: 0,
          runningSessions: [],
        },
        {
          agentId: "agy-shared",
          name: "Antigravity Shared",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [
            { id: "proj-a", name: "Project Alpha", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
            { id: "proj-b", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
          ],
          agentPoolId: null,
          machineSignIn: { storeId: "default", email: "team-a@example.com", plan: "Google AI Ultra", isolated: true },
          seat: { running: 2, limit: 12 },
          runningCount: 2,
          runningSessions: [{ sessionKey: "agent:agy-shared:acp:s1", lastActivityAt: NOW - 10_000 }],
        },
        {
          agentId: "agy-beta",
          name: "Antigravity Beta",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "workstation-win",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-b", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" }],
          agentPoolId: null,
          machineSignIn: { storeId: "file", email: "team-b@example.com", plan: "Google AI Ultra", isolated: true },
          seat: { running: 1, limit: null },
          runningCount: 1,
          runningSessions: [{ sessionKey: "agent:agy-beta:acp:s2", lastActivityAt: NOW - 20_000 }],
        },
      ],
    };

    const source: HarnessManagerDataSource = {
      ...makeUnsupportedSource(),
      getOverview: async () => ({ supported: true, data: overview }),
    };

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Antigravity Shared");
    // A machine sign-in pays from one account whatever the project, so sharing it warns. An endpoint coder takes each
    // chat's project pool, so sharing it does not.
    expect(container.querySelector('[data-tab-warning-count="1"]')).not.toBeNull();
    expect(container.querySelector('[data-coder-warning="agy-shared"]')).not.toBeNull();
    expect(container.querySelector('[data-coder-warning="coder-shared-ep"]')).toBeNull();
    expect(container.querySelector('[data-coder-warning="agy-beta"]')).toBeNull();
    // Both projects share one pool, so only the sign-in reason applies. It is said once, in the group header.
    const signInGroup = container.querySelector('[data-coder-group="shared-sign-in"]');
    expect(signInGroup?.querySelector('[data-coder-row="agy-shared"]')).not.toBeNull();
    expect(signInGroup?.textContent).toContain("One sign-in, several projects");
    expect([...(signInGroup?.querySelectorAll("[data-coder-group-note]") ?? [])].map((n) => n.textContent)).toEqual([
      "This coder uses its computer's sign-in, so every project it's in pays from that account.",
    ]);
    expect(signInGroup?.querySelector("[data-coder-warning-chip]")).toBeNull();
    expect(signInGroup?.textContent).not.toContain("pays for all projects");
    const everyGroup = container.querySelector('[data-coder-group="in-every-project"]');
    expect(everyGroup?.querySelector('[data-coder-row="coder-shared-ep"]')).not.toBeNull();
    expect(everyGroup?.textContent).toContain("In every project");
    expect(everyGroup?.textContent).toContain("Each project's chats follow the pool order above.");
    expect(container.textContent).toContain("Pool order: session → coder, if the project allows it → project → harness");
    expect(container.textContent).not.toContain("Shared across projects");
    expect(container.textContent).not.toContain("should belong to one project only");

    // Exact wording: "Isolated store" (never "Isolated file store").
    expect(container.textContent).toContain("Isolated store");
    expect(container.textContent).not.toContain("Isolated file store");

    // Seats are a computer's, so they are said once per computer above the table, never on each coder's row.
    expect(container.querySelector("[data-coders-seats]")?.textContent).toBe(
      "Seats: workstation-linux 2 of 12 running · workstation-win 1 running",
    );
    const rows = [...container.querySelectorAll("[data-coder-row]")];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.textContent).not.toMatch(/\d+ \/ 12|no limit|optional limit|Seat:/);
    }
    expect(screen.queryByText("Seat")).toBeNull();

    // Under "In every project" a coder's row does not list the projects again.
    const sharedEndpointRow = everyGroup?.querySelector('[data-coder-row="coder-shared-ep"]');
    expect(sharedEndpointRow?.textContent).toContain("Claude Code");
    expect(sharedEndpointRow?.textContent).not.toContain("Project Alpha");
    expect(sharedEndpointRow?.textContent).not.toMatch(/all \d+ projects/);
  });

  it("explains that an unassigned coder works in the Default Project unless a chat is in another project", async () => {
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
      availableMachines: [{ name: "local", kind: "local", online: true }],
      coders: [
        {
          agentId: "coder-unassigned",
          name: "Coder Unassigned",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: null,
          machineKind: "local",
          machineOnline: true,
          mayChange: "folder",
          projects: [],
          agentPoolId: null,
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          seat: { running: 0, limit: null },
          runningCount: 0,
          runningSessions: [],
        },
      ],
    };
    const source: HarnessManagerDataSource = {
      ...makeUnsupportedSource(),
      getOverview: async () => ({ supported: true, data: overview }),
    };
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Coder Unassigned");
    const unassignedGroup = container.querySelector('[data-coder-group="unassigned"]');
    expect(unassignedGroup?.textContent).toContain(
      "No project assigned. Works in the Default Project unless a chat is in another project.",
    );
  });

  it("says the projects couldn't be read instead of calling every coder Unassigned, and groups again once they can", async () => {
    const project: CoderProjectRef = {
      id: "proj-a",
      name: "Project Alpha",
      defaultPoolId: null,
      defaultPoolName: null,
    };
    const answer = (unreadable: boolean): HarnessesOverviewResponse => ({
      now: NOW,
      // The list of projects can be read while the links to them can't.
      projects: [project],
      ...(unreadable ? { projectsUnreadable: true } : {}),
      availableMachines: [{ name: "local", kind: "local", online: true }],
      coders: [
        {
          agentId: "coder-a",
          name: "Coder A",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: null,
          machineKind: "local",
          machineOnline: true,
          mayChange: "folder",
          projects: unreadable ? [] : [project],
          agentPoolId: null,
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          seat: null,
          runningCount: 1,
          runningSessions: [{ sessionKey: "agent:coder-a:acp:s1", projectId: "proj-a", lastActivityAt: NOW }],
        },
      ],
    });
    let unreadable = true;
    const source: HarnessManagerDataSource = {
      ...makeUnsupportedSource(),
      getOverview: async () => ({ supported: true, data: answer(unreadable) }),
    };
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Coder A");
    const notice = container.querySelector("[data-coders-projects-unreadable]") as HTMLElement;
    expect(notice.textContent).toContain("The projects couldn't be read");
    expect(container.querySelector('[data-coder-group="unassigned"]')).toBeNull();
    expect(container.textContent).not.toContain("Unassigned");
    expect(container.querySelector('[data-coder-group="all"] [data-coder-row="coder-a"]')).not.toBeNull();
    // No project to pick, and no pool named that a project could overrule.
    expect(container.querySelector("[data-coders-project-filter]")).toBeNull();
    const row = container.querySelector('[data-coder-row="coder-a"]') as HTMLElement;
    expect(row.textContent).toContain("Depends on its project");
    expect(row.querySelector('[data-coder-pool-select="coder-a"]')?.textContent).toBe("Inheritdepends on project");
    expect(row.textContent).not.toContain("from harness");
    expect(row.textContent).not.toContain("Default Pool");
    // Nor on its live chat, whose project may have a pool of its own.
    const chatPays = () => container.querySelector('[data-coder-session-pays="agent:coder-a:acp:s1"]')?.textContent;
    expect(chatPays()).toBe("Depends on its project");

    unreadable = false;
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(container.querySelector('[data-coder-group="proj-a"]')).not.toBeNull());
    expect(container.querySelector("[data-coders-projects-unreadable]")).toBeNull();
    expect(container.querySelector("[data-coders-project-filter]")).not.toBeNull();
    expect(chatPays()).toBe("Default Pool");
  });

  it("says a machine-signed-in coder with no account is not signed in, naming its computer and home, and keeps Not available yet when nothing is known", async () => {
    const coder = (agentId: string, machineSignIn: HarnessesOverviewResponse["coders"][number]["machineSignIn"]) => ({
      agentId,
      name: agentId,
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      transportMode: "machine-signed-in" as const,
      machine: "workstation-linux",
      machineKind: "sidekick" as const,
      machineOnline: true,
      mayChange: "folder" as const,
      projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
      agentPoolId: null,
      ...(machineSignIn === undefined ? {} : { machineSignIn }),
      seat: { running: 0, limit: null },
      runningCount: 0,
      runningSessions: [],
    });
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
      availableMachines: [{ name: "workstation-linux", kind: "sidekick", online: true }],
      coders: [
        coder("agy-home-test", { storeId: "home:agy2-home", email: null, isolated: true }),
        coder("agy-unknown", undefined),
      ],
    };
    const source: HarnessManagerDataSource = {
      ...makeUnsupportedSource(),
      getOverview: async () => ({ supported: true, data: overview }),
    };
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findAllByText("agy-home-test");
    const home = container.querySelector('[data-coder-row="agy-home-test"]') as HTMLElement;
    expect(home.textContent).toContain("Not signed in");
    expect(home.textContent).toContain("workstation-linux · ~/agy2-home");
    expect(home.textContent).not.toContain("Not available yet");
    const unknown = container.querySelector('[data-coder-row="agy-unknown"]') as HTMLElement;
    expect(unknown.textContent).toContain("Not available yet");
    expect(unknown.textContent).not.toContain("Not signed in");
    expect(container.querySelector("[data-coders-seats]")?.textContent).toBe(
      "Seats: workstation-linux 0 running (no limits set)",
    );
  });

  it("warns any coder linked to projects with different project pools, counting no pool as one value, and shows both lines when both reasons apply", async () => {
    const acme = { id: "proj-acme", name: "Acme Co", defaultPoolId: "pool-b", defaultPoolName: "Pool B" };
    const main = { id: "proj-main", name: "Player One", defaultPoolId: null, defaultPoolName: null };
    const docs = { id: "proj-docs", name: "Docs", defaultPoolId: null, defaultPoolName: null };
    const coder = (agentId: string, transportMode: "endpoint-routed" | "machine-signed-in", projects: (typeof acme)[]) => ({
      agentId,
      name: agentId,
      harnessId: transportMode === "endpoint-routed" ? "claude" : "antigravity",
      harnessName: transportMode === "endpoint-routed" ? "Claude Code" : "Antigravity CLI",
      transportMode,
      machine: "workstation-linux",
      machineKind: "sidekick" as const,
      machineOnline: true,
      mayChange: "folder" as const,
      projects,
      agentPoolId: null,
      ...(transportMode === "endpoint-routed"
        ? { effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness" as const, unreadable: false } }
        : { machineSignIn: { storeId: "default", email: "team-a@example.com", plan: "Google AI Ultra", isolated: true } }),
      seat: null,
      runningCount: 0,
      runningSessions: [],
    });
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [acme, main, docs],
      availableMachines: [{ name: "local", kind: "local", online: true }],
      coders: [
        coder("mixed-ep", "endpoint-routed", [acme, main]),
        coder("mixed-agy", "machine-signed-in", [acme, main]),
        coder("same-ep", "endpoint-routed", [main, docs]),
      ],
    };
    const source: HarnessManagerDataSource = {
      ...makeUnsupportedSource(),
      getOverview: async () => ({ supported: true, data: overview }),
    };

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("mixed-agy", { selector: "a" });
    const notes = (groupId: string) =>
      [...container.querySelectorAll(`[data-coder-group="${groupId}"] [data-coder-group-note]`)].map((n) => n.textContent);
    const poolsLine = "Linked to projects that pay from different account pools. Keep each company's coders separate.";
    const signInLine = "This coder uses its computer's sign-in, so every project it's in pays from that account.";
    expect(container.querySelector('[data-coder-group="mixed-pools"] [data-coder-row="mixed-ep"]')).not.toBeNull();
    expect(notes("mixed-pools")).toEqual([poolsLine]);
    // Both reasons: both lines, once, in that coder's group header.
    expect(
      container.querySelector('[data-coder-group="shared-sign-in+mixed-pools"] [data-coder-row="mixed-agy"]'),
    ).not.toBeNull();
    expect(notes("shared-sign-in+mixed-pools")).toEqual([signInLine, poolsLine]);
    expect(container.textContent?.split(poolsLine).length).toBe(3);
    expect(container.querySelector("[data-coder-warning-chip]")).toBeNull();
    // Both projects have no pool: that is one value, so no warning.
    expect(container.querySelector('[data-coder-group="in-2-projects"] [data-coder-row="same-ep"]')).not.toBeNull();
    expect(container.querySelector('[data-coder-warning="same-ep"]')).toBeNull();
    expect(container.querySelector('[data-tab-warning-count="2"]')).not.toBeNull();
  });

  it("buildCoderGroups names a shared endpoint coder's group by how many projects it is in", () => {
    const project = (id: string) => ({ id, name: id.toUpperCase(), defaultPoolId: null });
    const endpoint = (agentId: string, ids: string[]) =>
      ({
        agentId,
        name: agentId,
        harnessId: "claude",
        harnessName: "Claude Code",
        transportMode: "endpoint-routed",
        machine: null,
        machineKind: "local",
        machineOnline: true,
        mayChange: "folder",
        projects: ids.map(project),
        agentPoolId: null,
        seat: null,
        runningCount: 0,
        runningSessions: [],
      }) as CodersViewData["coders"][number];
    const groups = buildCoderGroups({
      overviewSupported: true,
      projects: ["a", "b", "c"].map(project),
      availableMachines: [],
      coders: [endpoint("everywhere", ["a", "b", "c"]), endpoint("two", ["a", "c"]), endpoint("one", ["b"])],
    } as CodersViewData);
    expect(groups.map((g) => [g.id, g.name, g.coders.map((c) => c.agentId)])).toEqual([
      ["b", "B", ["one"]],
      ["in-every-project", "In every project", ["everywhere"]],
      ["in-2-projects", "In 2 projects", ["two"]],
    ]);
    expect(groups.some((g) => g.warn)).toBe(false);
  });

  it("renders Harnesses overview at /admin/harnesses?tab=harnesses with Arc built in, Antigravity instances and link to Machines, endpoint defaults, and working At a limit toggle", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Antigravity CLI");
    expect(container.querySelector('[data-harnesses-tab="harnesses"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector('[data-harness-inventory-row="arc"]')?.textContent).toContain("Built-in");

    const agyStrip = container.querySelector('[data-harness-overview-row="antigravity"]') as HTMLElement;
    expect(agyStrip.textContent).toContain("2 computers · 2 online");
    expect(agyStrip.textContent).toContain("workstation-linux");
    expect(agyStrip.textContent).toContain("workstation-win");
    expect(within(agyStrip).getByRole("link", { name: /Open Machines/i })).toHaveAttribute(
      "href",
      "/admin/harnesses?tab=machines",
    );

    const claudeRow = container.querySelector('[data-harness-overview-row="claude"]') as HTMLElement;
    expect(claudeRow.textContent).toContain("Default Pool");
    expect(claudeRow.textContent).toContain("2 ready");
    expect(claudeRow.textContent).toContain("claude-opus-5-5 → claude-sonnet-5-5");
    expect(within(claudeRow).getByRole("link", { name: "Configure Claude Code" })).toHaveAttribute(
      "href",
      "/admin/harnesses/claude",
    );
    expect(claudeRow.querySelector('[data-harness-fallback-pool-link="default"]')).toHaveAttribute(
      "href",
      "/admin/accounts?pool=default",
    );

    // Inline At a limit saves through routing.profiles.set.
    fireEvent.click(within(claudeRow).getByRole("radio", { name: "Wait" }));
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "routing.profiles.set"),
      ).toHaveLength(1),
    );
    expect(
      state.gateway.request.mock.calls.find(([m]) => m === "routing.profiles.set")?.[1],
    ).toEqual({ id: "claude-code", onLimit: "wait" });
  });

  it("says what another computer does to a coder's chats before changing it, and keeps mayChange on confirm", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeUnsupportedSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Coder Alpha");
    const trigger = container.querySelector('[data-coder-machine-select="coder-alpha"]') as HTMLElement;
    expect(trigger.getAttribute("aria-label")).toBe("Choose where Coder Alpha's new chats start");
    fireEvent.click(trigger);
    const option = await screen.findByRole("option", { name: "workstation-win" });
    expect(screen.getByRole("group", { name: "New chats start on" }).contains(option)).toBe(true);
    fireEvent.click(option);

    // The dialog says what happens to its chats, and no RPC is sent yet.
    const dialog = await screen.findByRole("alertdialog", { name: "Start Coder Alpha's new chats on workstation-win?" });
    expect(dialog.textContent).toContain(
      "A reply Coder Alpha is writing now stops. Chats already started on workstation-linux can't continue unless you move Coder Alpha back.",
    );
    expect(dialog.textContent).toContain("Its access (anything) stays the same.");
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "agent.harness.set")).toHaveLength(0);

    // Confirm sends machine + preserves mayChange: "anything" unchanged (never downgraded to "folder").
    fireEvent.click(within(dialog).getByRole("button", { name: "Change computer" }));
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "agent.harness.set")).toHaveLength(1),
    );
    expect(
      state.gateway.request.mock.calls.find(([m]) => m === "agent.harness.set")?.[1],
    ).toEqual({
      agentId: "coder-alpha",
      harness: { machine: "workstation-win", mayChange: "anything" },
    });
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith("Coder Alpha's new chats start on workstation-win."),
    );
    vi.unstubAllGlobals();
  });

  it("names Arc's own computer in words, and no old computer for a coder that had none set", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    HTMLElement.prototype.hasPointerCapture ??= () => false;
    HTMLElement.prototype.scrollIntoView ??= () => {};
    const base = {
      machine: null,
      machineKind: "local" as const,
      machineOnline: true,
      mayChange: "folder" as const,
      projects: [],
      agentPoolId: null,
      seat: { running: 0, limit: null },
      runningCount: 0,
      runningSessions: [],
    };
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [],
      availableMachines: [{ name: "workstation-linux", kind: "sidekick", online: true }],
      coders: [
        {
          ...base,
          agentId: "here",
          name: "Here",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
        },
        {
          ...base,
          agentId: "unplaced",
          name: "Unplaced",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
        },
      ],
    };
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={{ ...makeUnsupportedSource(), getOverview: async () => ({ supported: true, data: overview }) }}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Here");
    const askedFor = async (agentId: string) => {
      fireEvent.click(container.querySelector(`[data-coder-machine-select="${agentId}"]`) as HTMLElement);
      fireEvent.click(await screen.findByRole("option", { name: "workstation-linux" }));
      const dialog = await screen.findByRole("alertdialog");
      const text = dialog.textContent ?? "";
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      return text;
    };
    expect(await askedFor("here")).toContain("Chats already started on Arc's own computer can't continue");
    const unplaced = await askedFor("unplaced");
    expect(unplaced).toContain("A reply Unplaced is writing now stops.");
    expect(unplaced).not.toContain("Chats already started");
    vi.unstubAllGlobals();
  });

  it("renders Machines tab bridge at /admin/harnesses?tab=machines", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=machines"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findAllByText("workstation-linux");
    expect(container.querySelector('[data-harnesses-tab="machines"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector('[data-admin-harnesses-tab="machines"]')).not.toBeNull();
  });

  it("raises the updated agent cross-payer dialog from CodersTab for projects with settings, without settings, and both", async () => {
    let policies: Record<
      string,
      { projectName: string; defaultPoolId?: string | null; allowedPools: string[]; effectiveAllowedPools: string[] }
    > = {
      "proj-a": { projectName: "Project Alpha", allowedPools: ["default"], effectiveAllowedPools: ["default"] },
      "proj-b": { projectName: "Project Beta", allowedPools: [], effectiveAllowedPools: ["default"] },
    };
    state.contextProjects = [
      { id: "proj-a", name: "Project Alpha" },
      { id: "proj-b", name: "Project Beta" },
    ];
    // The agent is a member of the first only: its chats are filed in the others too.
    let projectIds = ["proj-a", "proj-b"];
    const baseImpl = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "project.membership.get") return { ok: true, payload: { projectIds: projectIds.slice(0, 1) } };
      if (method === "project.chatProjects.get") return { ok: true, payload: { projectIds } };
      if (method === "routing.test") {
        const pid = (params?.context as { projectId?: string } | undefined)?.projectId ?? "";
        const policy = policies[pid];
        return {
          ok: true,
          payload: {
            route: {},
            projectPoolPolicy: policy
              ? {
                  projectId: pid,
                  projectName: policy.projectName,
                  defaultPoolId: policy.defaultPoolId ?? null,
                  allowedPools: policy.allowedPools,
                  effectiveAllowedPools: policy.effectiveAllowedPools,
                }
              : null,
          },
        };
      }
      return baseImpl ? baseImpl(method, params) : { ok: false };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeUnsupportedSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Coder Alpha");
    const openAndPickTeamB = async () => {
      const trigger = container.querySelector('[data-coder-pool-select="coder-alpha"]') as HTMLElement;
      fireEvent.click(trigger);
      const opt = await waitFor(() => {
        const found = document.querySelector('[data-pool-option="team-b"]');
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      fireEvent.click(opt);
      return screen.findByRole("alertdialog");
    };

    // Both: one with settings, one without.
    const bothDialog = await openAndPickTeamB();
    expect(bothDialog.textContent).toContain("Use Team B Pool for this agent?");
    expect(bothDialog.textContent).toContain(
      "Project Alpha doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(bothDialog.textContent).toContain(
      "In Project Beta, which has no pool settings, this pool's accounts run and pay for this agent's chats.",
    );
    expect(bothDialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    expect(bothDialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "This agent's chats without a pool of their own, in projects that allow this pool or have no pool settings. Helpers they start can use it too.",
    );
    fireEvent.click(within(bothDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // Only a project without pool settings -> omits Project allows.
    projectIds = ["proj-b"];
    const noSettingsDialog = await openAndPickTeamB();
    expect(noSettingsDialog.textContent).toContain(
      "In Project Beta, which has no pool settings, this pool's accounts run and pay for this agent's chats.",
    );
    expect(noSettingsDialog.querySelector('[data-pool-fact="allows"]')).toBeNull();
    fireEvent.click(within(noSettingsDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // Only a project with pool settings.
    projectIds = ["proj-a"];
    policies = {
      "proj-a": { projectName: "Project Alpha", allowedPools: ["default"], effectiveAllowedPools: ["default"] },
    };
    const withSettingsDialog = await openAndPickTeamB();
    expect(withSettingsDialog.textContent).toContain(
      "Project Alpha doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(withSettingsDialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    fireEvent.click(within(withSettingsDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // Unreadable project beside one that allows the pool -> refuses with stand-alone message naming the unreadable project.
    state.toast.error.mockClear();
    projectIds = ["proj-a", "proj-b"];
    policies = {
      "proj-a": { projectName: "Project Alpha", allowedPools: ["team-b"], effectiveAllowedPools: ["team-b"] },
    };
    const trigger1 = container.querySelector('[data-coder-pool-select="coder-alpha"]') as HTMLElement;
    fireEvent.click(trigger1);
    const opt1 = await waitFor(() => {
      const found = document.querySelector('[data-pool-option="team-b"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    fireEvent.click(opt1);
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read Project Beta's pool settings, so nothing was saved. Try again.",
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "pools.assignAgent")).toEqual([]);

    // Unreadable project with unknown name -> generic stand-alone message and no raw id.
    state.toast.error.mockClear();
    projectIds = ["proj-a", "proj-unknown-coder-id"];
    const trigger2 = container.querySelector('[data-coder-pool-select="coder-alpha"]') as HTMLElement;
    fireEvent.click(trigger2);
    const opt2 = await waitFor(() => {
      const found = document.querySelector('[data-pool-option="team-b"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    fireEvent.click(opt2);
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read a project's pool settings, so nothing was saved. Try again.",
    );
    expect(String(state.toast.error.mock.calls[0][0])).not.toContain("proj-unknown-coder-id");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "pools.assignAgent")).toEqual([]);
  });

  it("saves a coder's pool after the cross-payer question, and says so once the pool is cleared", async () => {
    let agentPools: Record<string, string> = { "coder-alpha": "team-b" };
    state.contextProjects = [{ id: "proj-a", name: "Project Alpha" }];
    const baseImpl = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools } };
      if (method === "project.membership.get" || method === "project.chatProjects.get") {
        return { ok: true, payload: { projectIds: ["proj-a"] } };
      }
      if (method === "routing.test") {
        const projectPoolPolicy = {
          projectId: "proj-a",
          projectName: "Project Alpha",
          defaultPoolId: null,
          allowedPools: ["default"],
          effectiveAllowedPools: ["default"],
        };
        return { ok: true, payload: { route: {}, projectPoolPolicy } };
      }
      if (method === "pools.assignAgent") {
        agentPools = typeof params?.poolId === "string" ? { "coder-alpha": params.poolId } : {};
        return { ok: true, payload: { ok: true } };
      }
      return baseImpl ? baseImpl(method, params) : { ok: false };
    });
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeUnsupportedSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Coder Alpha");
    const pick = async (option: string) => {
      fireEvent.click(container.querySelector('[data-coder-pool-select="coder-alpha"]') as HTMLElement);
      const row = await waitFor(() => {
        const found = document.querySelector(`[data-pool-option="${option}"]`);
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      fireEvent.click(row);
    };
    const writes = () => state.gateway.request.mock.calls.filter(([m]) => m === "pools.assignAgent").map(([, p]) => p);

    await pick("inherit");
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith("Coder Alpha no longer has a pool of its own."),
    );
    expect(writes()).toEqual([{ agentId: "coder-alpha", poolId: null }]);

    await pick("team-b");
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(dialog.querySelector("[data-cross-payer-confirm]") as HTMLElement);
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("Coder Alpha's account pool updated."));
    expect(writes().at(-1)).toEqual({ agentId: "coder-alpha", poolId: "team-b" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("uses already-loaded project allowedPools for CodersTab groups, project banner, mixed-pool warning, and Inherit target (never naming the coder's own pool)", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }

    state.contextProjects = [
      { id: "proj-list", name: "List Project", allowedPools: ["team-b", "default"] },
      { id: "proj-none", name: "Plain Project" },
    ];
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [
        { id: "proj-list", name: "List Project", defaultPoolId: null, defaultPoolName: null },
        { id: "proj-none", name: "Plain Project", defaultPoolId: null, defaultPoolName: null },
      ],
      availableMachines: [{ name: "workstation-linux", kind: "sidekick", online: true }],
      coders: [
        {
          agentId: "coder-list-only",
          name: "List Coder",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-list", name: "List Project", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: "default",
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "agent", unreadable: false },
          seat: null,
          runningCount: 0,
          runningSessions: [],
        },
        {
          agentId: "coder-mixed-list",
          name: "Mixed List Coder",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [
            { id: "proj-list", name: "List Project", defaultPoolId: null, defaultPoolName: null },
            { id: "proj-none", name: "Plain Project", defaultPoolId: null, defaultPoolName: null },
          ],
          agentPoolId: null,
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          seat: null,
          runningCount: 0,
          runningSessions: [],
        },
      ],
    };
    const source: HarnessManagerDataSource = {
      ...makeUnsupportedSource(),
      getOverview: async () => ({ supported: true, data: overview }),
    };

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("List Coder");

    // Group header uses the project's first allowed pool in saved order, not "No project pool".
    const listGroup = container.querySelector('[data-coder-group="proj-list"]') as HTMLElement;
    expect(listGroup.textContent).toContain("Project pool: Team B Pool");
    expect(listGroup.textContent).not.toContain("No project pool");

    // Mixed-pools warning counts the allowed-pools-only project as having Team B Pool (different from Plain Project's none).
    expect(container.querySelector('[data-coder-group="mixed-pools"] [data-coder-row="coder-mixed-list"]')).not.toBeNull();
    expect(container.querySelector('[data-tab-warning-count="1"]')).not.toBeNull();

    // Opening Inherit on List Coder (whose own pool is Default Pool) names Team B Pool, never Default Pool.
    fireEvent.click(container.querySelector('[data-coder-pool-select="coder-list-only"]') as HTMLElement);
    const inheritOpt = await waitFor(() => {
      const found = document.querySelector('[data-pool-option="inherit"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(inheritOpt.textContent).toContain("Team B Pool");
    expect(inheritOpt.textContent).not.toContain("Default Pool");

    // Filtering to List Project shows "Pool Team B Pool" in the banner, not "No project pool".
    fireEvent.click(container.querySelector("[data-coders-project-filter]") as HTMLElement);
    fireEvent.click(await screen.findByRole("option", { name: "List Project" }));
    const banner = container.querySelector('[data-coders-available-for-project="proj-list"]') as HTMLElement;
    expect(banner.textContent).toContain("Pool Team B Pool");
    expect(banner.textContent).not.toContain("No project pool");

    // When a coder has its own pool in a project with no pool settings, Inherit never names the coder's own pool.
    const noProjectInherit = coderInheritTarget({
      coder: {
        ...overview.coders[0],
        projects: [{ id: "proj-none", name: "Plain Project", defaultPoolId: null }],
        agentPoolId: "team-b",
        effectivePool: { poolId: "team-b", poolName: "Team B Pool", source: "agent", unreadable: false },
        effectivePoolByProject: {
          "proj-none": { poolId: "team-b", poolName: "Team B Pool", source: "agent", unreadable: false },
        },
      },
      selectedProject: null,
      projectById: new Map([["proj-none", { id: "proj-none", name: "Plain Project", defaultPoolId: null }]]),
      pools: POOLS,
    });
    expect(noProjectInherit.name).toBe("Claude Code's pool, or Default Pool on Arc");
    expect(noProjectInherit.name).not.toBe("Team B Pool");

    vi.unstubAllGlobals();
  });

  it("resolves coderInheritTarget across single/filtered project, no project (Default Project), and several projects without leaking Default Project effectivePool", () => {
    const DEFAULT_PROJECT = "00000000-0000-0000-0000-000000000000";
    const baseCoder = {
      agentId: "coder-1",
      name: "Coder One",
      harnessId: "claude",
      harnessName: "Claude Code",
      transportMode: "endpoint-routed" as const,
      machine: null,
      machineKind: "local" as const,
      machineOnline: true,
      mayChange: "folder" as const,
      projects: [] as Array<{ id: string; name: string; defaultPoolId: string | null; allowedPools?: string[] }>,
      agentPoolId: null as string | null,
      seat: null,
      runningCount: 0,
      runningSessions: [],
    };
    const projA: CoderProjectRef = { id: "proj-a", name: "Project A", defaultPoolId: null, allowedPools: ["team-b"] };
    const projB = { id: "proj-b", name: "Project B", defaultPoolId: null };
    const projC = { id: "proj-c", name: "Project C", defaultPoolId: null };
    const defaultProjWithPool = {
      id: DEFAULT_PROJECT,
      name: "Default Project",
      defaultPoolId: null,
      allowedPools: ["team-b"],
    };

    // 1. Filtered project has no pool: uses effectivePoolByProject[projB] (not coder.effectivePool from Default Project).
    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projA, projB],
          effectivePool: { poolId: "team-b", poolName: "Team B Pool", source: "project", unreadable: false },
          effectivePoolByProject: {
            "proj-a": { poolId: "team-b", poolName: "Team B Pool", source: "project", unreadable: false },
            "proj-b": { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          },
        },
        selectedProject: projB,
        projectById: new Map([
          ["proj-a", projA],
          ["proj-b", projB],
        ]),
        pools: POOLS,
      }).name,
    ).toBe("Default Pool");

    // 2. Filtered project has no pool and effectivePoolByProject is source "agent": falls back to harness pool name.
    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projA, projB],
          agentPoolId: "team-b",
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          effectivePoolByProject: {
            "proj-b": { poolId: "team-b", poolName: "Team B Pool", source: "agent", unreadable: false },
          },
        },
        selectedProject: projB,
        projectById: new Map([
          ["proj-a", projA],
          ["proj-b", projB],
        ]),
        pools: POOLS,
      }).name,
    ).toBe("Claude Code's pool, or Default Pool on Arc");

    // 3. No project: follows Default Project's pool first.
    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [],
          agentPoolId: "default",
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "agent", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map([[DEFAULT_PROJECT, defaultProjWithPool]]),
        pools: POOLS,
      }).name,
    ).toBe("Team B Pool");

    // 4. No project and Default Project has no pool: uses Default Project effectivePool unless source is "agent".
    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [],
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map([[DEFAULT_PROJECT, { id: DEFAULT_PROJECT, name: "Default Project", defaultPoolId: null }]]),
        pools: POOLS,
      }).name,
    ).toBe("Default Pool");

    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [],
          agentPoolId: "team-b",
          effectivePool: { poolId: "team-b", poolName: "Team B Pool", source: "agent", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map([[DEFAULT_PROJECT, { id: DEFAULT_PROJECT, name: "Default Project", defaultPoolId: null }]]),
        pools: POOLS,
      }).name,
    ).toBe("Claude Code's pool, or Default Pool on Arc");

    // A harness still on its own account list: that list pays on a coding harness only.
    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projB],
          effectivePoolByProject: {
            "proj-b": { poolId: null, poolName: null, source: "legacy", unreadable: false },
          },
        },
        selectedProject: null,
        projectById: new Map([["proj-b", projB]]),
        pools: POOLS,
      }),
    ).toEqual({ id: "", name: "Legacy account list, or Default Pool on Arc", source: "default" });

    // 5. Several projects, none chosen:
    //    - all share one pool -> that pool
    //    - all have a pool, not all the same -> "each project's pool"
    //    - some have a pool, some have none -> "depends on project"
    //    - none has a pool -> "<Harness>'s pool, or Default Pool on Arc" (never Default Project's effectivePool)
    const projDefaultPool = { id: "proj-d", name: "Project D", defaultPoolId: "default" };
    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projA, { id: "proj-a2", name: "Project A2", defaultPoolId: "team-b" }],
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map<string, CoderProjectRef>([
          ["proj-a", projA],
          ["proj-a2", { id: "proj-a2", name: "Project A2", defaultPoolId: "team-b" }],
        ]),
        pools: POOLS,
      }).name,
    ).toBe("Team B Pool");

    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projA, projDefaultPool],
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map<string, CoderProjectRef>([
          ["proj-a", projA],
          ["proj-d", projDefaultPool],
        ]),
        pools: POOLS,
      }).name,
    ).toBe("each project's pool");

    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projA, projB],
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map([
          ["proj-a", projA],
          ["proj-b", projB],
        ]),
        pools: POOLS,
      }).name,
    ).toBe("depends on project");

    expect(
      coderInheritTarget({
        coder: {
          ...baseCoder,
          projects: [projB, projC],
          // Default Project has team-b, so coder.effectivePool says Team B Pool — must NOT be used for [projB, projC].
          effectivePool: { poolId: "team-b", poolName: "Team B Pool", source: "project", unreadable: false },
        },
        selectedProject: null,
        projectById: new Map([
          ["proj-b", projB],
          ["proj-c", projC],
        ]),
        pools: POOLS,
      }).name,
    ).toBe("Claude Code's pool, or Default Pool on Arc");
  });

  describe("a coder whose harness has damaged or unreadable saved settings", () => {
    const CASES = [
      ["damaged", { state: "damaged", resetKeeps: "nothing" }, "Saved settings are damaged", "Claude Code's saved settings are damaged.", "Choose a pool and reset"],
      ["only its pool damaged", { state: "damaged", resetKeeps: "rest" }, "Saved pool is damaged", "Claude Code's saved pool is damaged.", "Choose a pool and reset"],
      ["unreadable", { state: "unavailable" }, "Settings couldn't be read", "Couldn't read Claude Code's settings.", "Open its settings to try again"],
    ] as const;

    function answerClaude(answer: unknown) {
      const before = state.gateway.request.getMockImplementation()!;
      state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) =>
        method === "harnesses.pool.get" && params?.harness === "claude" ? answer : before(method, params),
      );
    }
    const faulty = (storedSettings: unknown) => ({
      ok: true,
      payload: { ...CLAUDE_VIEW, poolId: undefined, poolName: undefined, readyAccounts: [], sessions: [], storedSettings },
    });

    async function openCoders(source: HarnessManagerDataSource) {
      const { container } = render(
        <MemoryRouter initialEntries={["/admin/harnesses"]}>
          <HarnessManagerSourceProvider value={source}>
            <AdminHarnesses />
          </HarnessManagerSourceProvider>
        </MemoryRouter>,
      );
      await screen.findByText("Coder Alpha");
      return container.querySelector('[data-coder-row="coder-alpha"]') as HTMLElement;
    }
    function expectFault(row: HTMLElement, label: string, title: string, action: string) {
      expect(row.querySelector("[data-coder-warning-chip]")?.textContent).toBe(label);
      expect(row.querySelector("[data-coder-pool-select]")?.textContent).toContain("Pool unavailable");
      const links = [...row.querySelectorAll("[data-coder-settings-fault]")];
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        expect(link.textContent).toBe(action);
        expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
        // The reason, naming the harness, stands beside the way out: on the phone's line and under the desktop's chooser.
        expect(link.parentElement?.textContent).toContain(title);
      }
      expect(row.textContent).toContain("Unavailable");
      expect(row.textContent).not.toContain("Default Pool");
    }

    it.each(CASES)("names no pool when the list is built from the older calls (%s)", async (_name, stored, label, title, action) => {
      answerClaude(faulty(stored));
      expectFault(await openCoders(makeUnsupportedSource()), label, title, action);
    });

    const UNREADABLE_OVERVIEW: HarnessesOverviewResponse = {
      now: NOW,
      projects: [],
      availableMachines: [{ name: "local", kind: "local", online: true }],
      coders: [
        {
          agentId: "coder-alpha",
          name: "Coder Alpha",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: null,
          machineKind: "local",
          machineOnline: true,
          mayChange: "folder",
          projects: [],
          agentPoolId: null,
          effectivePool: { poolId: null, poolName: null, source: "harness", unreadable: true },
          seat: { running: 0, limit: null },
          runningCount: 0,
          runningSessions: [],
        },
      ],
    };
    const withOverview = () => ({
      ...makeUnsupportedSource(),
      getOverview: vi.fn(async () => ({ supported: true as const, data: UNREADABLE_OVERVIEW })),
    });
    const refresh = () => fireEvent.click(screen.getByRole("button", { name: /^Refresh$/i }));

    it.each(CASES)("gives the reason when the overview says only that the pool is unreadable (%s)", async (_name, stored, label, title, action) => {
      answerClaude(faulty(stored));
      const row = await openCoders(withOverview());
      await waitFor(() => expectFault(row, label, title, action));
    });

    it("shows the list at once, without waiting for the reason", async () => {
      answerClaude(new Promise(() => {}));
      const row = await openCoders(withOverview());
      expect(row.querySelector("[data-coder-warning-chip]")?.textContent).toBe("Pool unavailable");
      expect(row.querySelector("[data-coder-settings-fault]")).toBeNull();
    });

    it("keeps the reason while it is read again, and drops it once the settings read well", async () => {
      const [, stored, label] = CASES[0];
      const chip = () => document.querySelector("[data-coder-warning-chip]")?.textContent;
      answerClaude(faulty(stored));
      const source = withOverview();
      await openCoders(source);
      await waitFor(() => expect(chip()).toBe(label));

      let answer: (value: unknown) => void = () => {};
      answerClaude(new Promise((resolve) => (answer = resolve)));
      refresh();
      await waitFor(() => expect(source.getOverview).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(chip()).toBe(label);

      await act(async () => answer(faulty({ state: "ok" })));
      expect(chip()).toBe("Pool unavailable");
    });

    it("names no pool either when the harness's settings didn't load", async () => {
      answerClaude({ ok: false, error: { message: "gateway unavailable" } });
      const row = await openCoders(makeUnsupportedSource());
      expect(row.textContent).toContain("Pool unavailable");
      expect(row.textContent).not.toContain("Default Pool");
      expect(row.querySelector("[data-coder-settings-fault]")).toBeNull();
    });
  });

  it("keeps every long label under Pays with inside its column, and readable in full on hover", async () => {
    const poolName = "Client accounts for the northern region";
    const email = "northern-region-workshop@accounts.example.com";
    const project = { id: "proj-a", name: "Northern region storefront", defaultPoolId: null, defaultPoolName: null };
    const base = {
      machine: "workstation-linux",
      machineKind: "sidekick" as const,
      machineOnline: true,
      mayChange: "folder" as const,
      projects: [project],
      agentPoolId: null,
      seat: { running: 0, limit: null },
      runningCount: 0,
      runningSessions: [],
    };
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [project],
      availableMachines: [{ name: "workstation-linux", kind: "sidekick", online: true }],
      coders: [
        {
          ...base,
          agentId: "on-a-pool",
          name: "On a pool",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          effectivePool: {
            poolId: "north",
            poolName,
            source: "project",
            sourceProjectName: project.name,
            unreadable: false,
          },
        },
        {
          ...base,
          agentId: "own-sign-in",
          name: "Own sign-in",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machineSignIn: { storeId: "home:northern-region-home", email, isolated: true },
        },
      ],
    };
    // Without `pools.list` the pool is a plain name in place of the chooser.
    const answer = state.gateway.request.getMockImplementation()!;
    state.gateway.request.mockImplementation(async (method, params) =>
      method === "pools.list"
        ? { ok: false, error: { message: "unknown method: pools.list" } }
        : answer(method, params),
    );
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={{ ...makeUnsupportedSource(), getOverview: async () => ({ supported: true, data: overview }) }}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByText("On a pool");
    const labels = (agentId: string) =>
      [...container.querySelectorAll<HTMLElement>(`[data-coder-row="${agentId}"] [data-coder-pays-column] [title]`)].map(
        (el) => {
          // `truncate` cuts nothing on an inline element.
          expect(el.tagName === "P" || el.classList.contains("block")).toBe(true);
          expect(el.classList.contains("truncate")).toBe(true);
          expect(el.textContent).toBe(el.title);
          return el.title;
        },
      );
    expect(labels("on-a-pool")).toEqual([poolName, `from ${project.name}`]);
    expect(labels("own-sign-in")).toEqual([email, "workstation-linux · ~/northern-region-home"]);
  });

  it("lays out Coders rows from the table container width rather than viewport breakpoints", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeUnsupportedSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Coder Alpha");
    const table = container.querySelector("[data-coders-table]") as HTMLElement | null;
    expect(table).not.toBeNull();
    expect(table!.className).toContain("[container-type:inline-size]");
    expect(table!.className).toContain("[container-name:coders-table]");

    const row = container.querySelector('[data-coder-row="coder-alpha"]') as HTMLElement;
    expect(row.className).toContain("[@container_coders-table_(min-width:50rem)]:grid");
    expect(row.className).toContain(
      "[@container_coders-table_(min-width:50rem)]:grid-cols-[minmax(0,1.5fr)_11rem_14.5rem_6.25rem]",
    );

    // Every responsive toggle inside the table must follow the table's own width, never a viewport breakpoint,
    // so opening a chat side panel beside the page stacks cleanly instead of collapsing the Coder column.
    const tableClasses = [...table!.querySelectorAll("[class]")].flatMap((el) =>
      (el.getAttribute("class") ?? "").split(/\s+/),
    );
    expect(tableClasses.filter((cls) => /^(sm|md|lg|xl):/.test(cls))).toEqual([]);
  });
});
