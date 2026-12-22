/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessManagerSourceProvider,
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
import { buildCoderGroups } from "@/pages/admin/harnesses/CodersTab";

const NOW = Date.UTC(2026, 11, 14, 21, 0, 0);

const POOLS = [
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
    expect(everyGroup?.textContent).toContain("Each project's chats use that project's pool.");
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

  it("shows the restart note before moving a coder and keeps mayChange unchanged on confirm", async () => {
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
    fireEvent.click(trigger);
    const option = await screen.findByRole("option", { name: "workstation-win" });
    fireEvent.click(option);

    // Confirm dialog opens with HARNESS_RESTART_NOTE and no RPC sent yet.
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Saving restarts its open sessions at their next message.");
    expect(dialog.textContent).toContain("anything");
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "agent.harness.set")).toHaveLength(0);

    // Confirm sends machine + preserves mayChange: "anything" unchanged (never downgraded to "folder").
    fireEvent.click(within(dialog).getByRole("button", { name: "Move coder" }));
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "agent.harness.set")).toHaveLength(1),
    );
    expect(
      state.gateway.request.mock.calls.find(([m]) => m === "agent.harness.set")?.[1],
    ).toEqual({
      agentId: "coder-alpha",
      harness: { machine: "workstation-win", mayChange: "anything" },
    });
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
