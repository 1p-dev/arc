/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
import {
  HarnessManagerSourceProvider,
  type HarnessManagerDataSource,
  type HarnessesOverviewResponse,
} from "@/gateway/harnessManager";
import { forgetHarnessPools } from "@/gateway/harnessPool";
import type { ResponseFrame } from "@/gateway/types";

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
  ModelRoutingEditor: () => null,
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import {
  formatProfileLabel,
  formatWhyPayerNote,
  parseSessionTarget,
  resolveSessionPayerSummary,
  resolveSessionTargetDisplay,
  resolveWhyActivePool,
} from "@/pages/admin/harnesses/coder-session-why";

const NOW = Date.UTC(2026, 11, 19, 21, 0, 0);

const POOLS = [
  {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:main"],
    strategy: { kind: "inherit" },
    accountCount: 1,
  },
  {
    id: "team-b",
    name: "Team B Pool",
    isDefault: false,
    accountOrder: ["anthropic:work"],
    strategy: { kind: "inherit" },
    accountCount: 1,
  },
];

const OVERVIEW: HarnessesOverviewResponse = {
  now: NOW,
  projects: [
    { id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null },
    { id: "proj-b", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
    { id: "proj-empty", name: "Project Empty", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
  ],
  availableMachines: [
    { name: "local", kind: "local", online: true },
    { name: "workstation-linux", kind: "sidekick", online: true },
    { name: "workstation-off", kind: "sidekick", online: false },
  ],
  coders: [
    {
      agentId: "claude-coder",
      name: "Wren",
      harnessId: "claude",
      harnessName: "Claude Code",
      transportMode: "endpoint-routed",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "anything",
      projects: [{ id: "proj-b", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" }],
      agentPoolId: null,
      effectivePool: {
        poolId: "team-b",
        poolName: "Team B Pool",
        source: "project",
        unreadable: false,
        sourceProjectId: "proj-b",
        sourceProjectName: "Project Beta",
      },
      seat: { running: 2, limit: 8 },
      runningCount: 2,
      runningSessions: [
        {
          sessionKey: "agent:claude-coder:acp:run-1",
          label: "Fix auth flow",
          projectId: "proj-b",
          lastActivityAt: NOW - 120_000,
        },
        {
          sessionKey: "agent:claude-coder:acp:run-2",
          label: "Paused task",
          projectId: "proj-b",
          lastActivityAt: NOW - 300_000,
        },
      ],
    },
    {
      agentId: "agy-offline",
      name: "Antigravity D2",
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      transportMode: "machine-signed-in",
      machine: "workstation-off",
      machineKind: "sidekick",
      machineOnline: false,
      mayChange: "folder",
      projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
      agentPoolId: null,
      machineSignIn: { storeId: "home:agy-d2", email: "dev@example.com", isolated: true },
      seat: { running: 1, limit: null },
      runningCount: 1,
      runningSessions: [
        {
          sessionKey: "agent:agy-offline:acp:run-3",
          label: "Build Coders tab",
          projectId: "proj-a",
          lastActivityAt: NOW - 60_000,
        },
      ],
    },
    {
      agentId: "codex-idle",
      name: "Hawk",
      harnessId: "codex",
      harnessName: "Codex",
      transportMode: "endpoint-routed",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
      agentPoolId: null,
      effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
      seat: { running: 2, limit: 8 },
      runningCount: 0,
      runningSessions: [],
    },
  ],
};

function makeSource(overrides: Partial<HarnessManagerDataSource> = {}): HarnessManagerDataSource {
  return {
    getMachines: async () => ({ supported: false }),
    getMachine: async () => ({ supported: false }),
    getOverview: async () => ({ supported: true, data: OVERVIEW }),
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
    ...overrides,
  };
}

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
});

afterEach(() => cleanup());

describe("Admin > Harnesses > Coders: sessions under each agent, why disclosure, and project filter (step 5)", () => {
  it("fetches one bounded sessions.list({ keys }) on load, runs zero routing.test until expanded, separates Available from Running, and omits Next session on", async () => {
    const getEffectivePool = vi.fn(async () => ({ supported: false as const }));
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return {
          ok: true,
          payload: {
            sessions: [
              {
                key: "agent:claude-coder:acp:run-1",
                status: "running",
                poolId: "team-b",
                poolAssignedBy: "operator",
                poolCoversChildren: false,
                providerAccount: { profileId: "anthropic:work", source: "harness-pin" },
              },
              {
                key: "agent:claude-coder:acp:run-2",
                status: "paused",
                pauseReason: "Waiting for operator",
                poolId: "team-b",
                poolAssignedBy: "inherited",
              },
              {
                key: "agent:agy-offline:acp:run-3",
                status: "running",
              },
            ],
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource({ getEffectivePool })}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Fix auth flow");

    // One bounded sessions.list call with the exact 3 visible session keys.
    const sessionsCalls = state.gateway.request.mock.calls.filter(([m]) => m === "sessions.list");
    expect(sessionsCalls).toHaveLength(1);
    expect(sessionsCalls[0][1]).toEqual({
      keys: [
        "agent:agy-offline:acp:run-3",
        "agent:claude-coder:acp:run-1",
        "agent:claude-coder:acp:run-2",
      ],
      limit: 3,
    });

    // Zero routing.test and zero harnesses.pool.effective calls on load (strictly lazy on expand).
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(0);
    expect(getEffectivePool).not.toHaveBeenCalled();

    // Sessions are nested under their coder with state, chat link, where it runs, and who pays.
    const wrenSessions = container.querySelector('[data-coder-sessions-for="claude-coder"]') as HTMLElement;
    expect(wrenSessions).not.toBeNull();
    const run1Row = wrenSessions.querySelector('[data-coder-session-row="agent:claude-coder:acp:run-1"]') as HTMLElement;
    expect(within(run1Row).getByRole("link", { name: "Fix auth flow" })).toHaveAttribute(
      "href",
      "/chat/agent/claude-coder/acp/run-1",
    );
    // Link is never nested inside a button (accessibility contract).
    expect(run1Row.querySelector("button a, a button")).toBeNull();
    expect(run1Row.querySelector('[data-coder-session-state="agent:claude-coder:acp:run-1"]')?.textContent).toBe(
      "Running",
    );
    expect(run1Row.querySelector('[data-coder-session-runs-on="agent:claude-coder:acp:run-1"]')?.textContent).toContain(
      "Claude Code",
    );
    expect(run1Row.querySelector('[data-coder-session-runs-on="agent:claude-coder:acp:run-1"]')?.textContent).toContain(
      "workstation-linux",
    );
    await waitFor(() =>
      expect(run1Row.querySelector('[data-coder-session-pays="agent:claude-coder:acp:run-1"]')?.textContent).toContain(
        "Claude · work",
      ),
    );
    expect(run1Row.querySelector('[data-coder-session-pays="agent:claude-coder:acp:run-1"]')?.textContent).toContain(
      "Team B Pool",
    );

    const run2State = wrenSessions.querySelector('[data-coder-session-state="agent:claude-coder:acp:run-2"]');
    expect(run2State?.textContent).toBe("Paused");

    // Available for new sessions is separated from Running now.
    expect(container.querySelector("[data-coders-available-count]")?.textContent).toBe(
      "1 available for new sessions",
    );
    const hawkRow = container.querySelector('[data-coder-row="codex-idle"]') as HTMLElement;
    expect(hawkRow.textContent).toContain("Available");

    // Left out per plan: no "Next session on" picker and no multi-harness example toggle.
    expect(container.textContent).not.toContain("Next session on");
    expect(container.textContent).not.toContain("Example: multi-harness");
  });

  it("loads routing.test and harnesses.pool.effective when a session's Why is opened, showing live pool source, stored fields, account, and links to every editor", async () => {
    const getEffectivePool = vi.fn(async () => ({
      supported: true as const,
      data: {
        sessionKey: "agent:claude-coder:acp:run-1",
        harness: "claude",
        projectId: "proj-b",
        source: "session" as const,
        poolId: "team-b",
        poolName: "Team B Pool",
        unreadable: false,
      },
    }));

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return {
          ok: true,
          payload: {
            sessions: [
              {
                key: "agent:claude-coder:acp:run-1",
                status: "running",
                model: "claude-opus-5-5",
                modelProvider: "anthropic",
                poolId: "team-b",
                poolAssignedBy: "operator",
                poolCoversChildren: false,
                providerAccount: {
                  profileId: "anthropic:work",
                  source: "last-turn",
                  override: { profileId: "anthropic:main", source: "override-user" },
                },
              },
            ],
          },
        };
      }
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            route: {
              primary: { provider: "anthropic", model: "claude-opus-5-5" },
              source: "rule",
              matchedRuleId: "rule-beta",
              chosenBy: { by: "rule", ruleId: "rule-beta", when: [{ provider: "project", value: "proj-b" }] },
              poolId: "team-b",
              poolName: "Team B Pool",
              poolSource: "session_explicit",
            },
            activePool: {
              id: "team-b",
              name: "Team B Pool",
              source: "session_explicit",
              exists: true,
              payerSummary: "Work org",
              inheritedFallback: { id: "team-b", name: "Team B Pool", source: "project" },
            },
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource({ getEffectivePool })}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Fix auth flow");
    const toggle = container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:run-1"]') as HTMLElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(1),
    );
    expect(state.gateway.request.mock.calls.find(([m]) => m === "routing.test")?.[1]).toEqual({
      context: {
        chatSessionKey: "agent:claude-coder:acp:run-1",
        agentId: "claude-coder",
        projectId: "proj-b",
      },
    });
    expect(getEffectivePool).toHaveBeenCalledTimes(1);

    const whyPanel = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:run-1"]') as HTMLElement;
    await waitFor(() => expect(whyPanel.textContent).toContain("Team B Pool is in force: set on this chat."));
    expect(whyPanel.textContent).toContain("Work org");
    expect(whyPanel.textContent).toContain("Stored on session: Team B Pool (set by you) · does not cover helpers");
    expect(whyPanel.textContent).toContain("Claude · work (served last turn; next turn prefers Claude · main)");
    expect(whyPanel.textContent).toContain("anthropic/claude-opus-5-5");

    // Links to the one place each fact is edited.
    expect(whyPanel.querySelector('[data-why-link="machines"]')).toHaveAttribute("href", "/admin/harnesses?tab=machines");
    expect(whyPanel.querySelector('[data-why-link="harness"]')).toHaveAttribute("href", "/admin/harnesses/claude");
    expect(whyPanel.querySelector('[data-why-link="pool"]')).toHaveAttribute("href", "/admin/accounts?pool=team-b");
    expect(whyPanel.querySelector('[data-why-link="project-pool"]')).toHaveAttribute("href", "/project/advanced");
    expect(whyPanel.querySelector('[data-why-link="routing"]')).toHaveAttribute("href", "/admin/routing");

    // Collapsing and reopening uses the cached Why result without re-calling routing.test.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(1);

    // Container-query invariant still holds with expanded Why panel: zero viewport breakpoints inside [data-coders-table].
    const table = container.querySelector("[data-coders-table]") as HTMLElement;
    const tableClasses = [...table.querySelectorAll("[class]")].flatMap((el) =>
      (el.getAttribute("class") ?? "").split(/\s+/),
    );
    expect(tableClasses.filter((cls) => /^(sm|md|lg|xl):/.test(cls))).toEqual([]);
  });

  it("shows offline warning, home store, and Machines sign-ins link on a machine-signed-in session without calling harnesses.pool.effective", async () => {
    const getEffectivePool = vi.fn(async () => ({ supported: false as const }));
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return { ok: true, payload: { sessions: [] } };
      }
      if (method === "routing.test") {
        return { ok: true, payload: { route: { source: "default" } } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource({ getEffectivePool })}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Build Coders tab");
    const toggle = container.querySelector('[data-coder-session-toggle="agent:agy-offline:acp:run-3"]') as HTMLElement;
    fireEvent.click(toggle);

    const whyPanel = container.querySelector('[data-coder-session-why="agent:agy-offline:acp:run-3"]') as HTMLElement;
    await waitFor(() => expect(whyPanel.textContent).toContain("workstation-off is offline."));
    expect(whyPanel.textContent).toContain("dev@example.com");
    expect(whyPanel.textContent).toContain("~/agy-d2");
    expect(whyPanel.querySelector('[data-why-link="machines-sign-ins"]')).toHaveAttribute(
      "href",
      "/admin/harnesses?tab=machines",
    );
    expect(getEffectivePool).not.toHaveBeenCalled();
  });

  it("shows a real inline error with Retry when routing.test fails, and reports deleted/unreadable pools fail-closed", async () => {
    let routingAttempts = 0;
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return { ok: true, payload: { sessions: [] } };
      }
      if (method === "routing.test") {
        routingAttempts += 1;
        if (routingAttempts === 1) {
          return { ok: false, error: { message: "gateway busy" } };
        }
        return {
          ok: true,
          payload: {
            activePool: {
              id: "gone-pool",
              name: "gone-pool",
              source: "session_explicit",
              exists: false,
              payerSummary: null,
              inheritedFallback: null,
            },
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Fix auth flow");
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:run-1"]') as HTMLElement);

    const errBox = await waitFor(() => {
      const el = container.querySelector('[data-coder-session-why-error="agent:claude-coder:acp:run-1"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(errBox.textContent).toContain("gateway busy");
    expect(errBox.textContent).not.toContain("All compatible");

    // Clicking Try again retries once and displays the deleted-pool fail-closed message.
    fireEvent.click(within(errBox).getByRole("button", { name: "Try again" }));
    const whyPanel = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:run-1"]') as HTMLElement;
    await waitFor(() =>
      expect(whyPanel.textContent).toContain("The account pool set here (gone-pool) was deleted, so nothing runs on it."),
    );
    expect(routingAttempts).toBe(2);
    expect(whyPanel.querySelector('[data-why-link="pool"]')).toHaveAttribute("href", "/admin/accounts");
  });

  it("filters coders by project without mutating anything, and shows Available for new sessions even when no coder is linked", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return { ok: true, payload: { sessions: [] } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Wren");
    const filterTrigger = container.querySelector("[data-coders-project-filter]") as HTMLElement;
    expect(filterTrigger.textContent).toContain("All projects");

    // Pick Project Beta: keeps Wren, hides Hawk and Antigravity D2, shows Available strip.
    fireEvent.click(filterTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Project Beta" }));

    const strip = container.querySelector('[data-coders-available-for-project="proj-b"]') as HTMLElement;
    expect(strip).not.toBeNull();
    expect(strip.textContent).toContain("Available for new sessions in Project Beta:");
    expect(strip.textContent).toContain("Team B Pool");
    expect(strip.textContent).toContain("2 online computers");
    expect(strip.textContent).toContain("Filter only — changes nothing on the project");
    expect(container.querySelector('[data-coder-row="claude-coder"]')).not.toBeNull();
    expect(container.querySelector('[data-coder-row="codex-idle"]')).toBeNull();

    // Pick Project Empty: 0 linked coders still shows Available strip + reset action.
    fireEvent.click(filterTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Project Empty" }));

    expect(container.querySelector('[data-coders-available-for-project="proj-empty"]')).not.toBeNull();
    const emptyBox = container.querySelector('[data-coders-empty-filter="proj-empty"]') as HTMLElement;
    expect(emptyBox.textContent).toContain("No coding agents linked to Project Empty");

    fireEvent.click(within(emptyBox).getByRole("button", { name: "Show all projects" }));
    await waitFor(() => {
      expect(container.querySelector('[data-coder-row="codex-idle"]')).not.toBeNull();
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "sessions.list").length,
      ).toBeGreaterThanOrEqual(2);
    });

    // Zero write RPCs issued while filtering.
    const writeCalls = state.gateway.request.mock.calls.filter(
      ([m]) => m === "agent.harness.set" || m === "pools.assign" || m === "projects.update",
    );
    expect(writeCalls).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it("fails closed on deleted stored meta.poolId even when routing.test is unsupported, and on storeUnavailableFenced", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return {
          ok: true,
          payload: {
            sessions: [
              {
                key: "agent:claude-coder:acp:run-1",
                status: "running",
                poolId: "deleted-pool-id",
                poolAssignedBy: "operator",
              },
              {
                key: "agent:claude-coder:acp:run-2",
                status: "running",
              },
            ],
          },
        };
      }
      if (method === "routing.test") {
        return { ok: false, error: { message: "unknown method: routing.test" } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Fix auth flow");

    // Collapsed session row names the deleted pool explicitly (not colour-only).
    await waitFor(() =>
      expect(
        container.querySelector('[data-coder-session-pays="agent:claude-coder:acp:run-1"]')?.textContent,
      ).toContain("Pool unavailable (deleted-pool-id)"),
    );

    // Expanding Why with unsupported routing.test still fails closed and links to /admin/accounts.
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:run-1"]') as HTMLElement,
    );
    const whyPanel = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:run-1"]') as HTMLElement;
    await waitFor(() =>
      expect(whyPanel.textContent).toContain("The account pool stored on this session (deleted-pool-id) was deleted"),
    );
    expect(whyPanel.querySelector('[data-why-link="pool"]')).toHaveAttribute("href", "/admin/accounts");
  });

  it("fails closed when routing.test returns storeUnavailableFenced: true instead of showing Default Pool", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return { ok: true, payload: { sessions: [] } };
      }
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            activePool: {
              id: "default",
              name: "Default Pool",
              source: "default",
              exists: true,
              storeUnavailableFenced: true,
              payerSummary: "Default Pool",
            },
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Fix auth flow");
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:run-1"]') as HTMLElement,
    );
    const whyPanel = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:run-1"]') as HTMLElement;
    await waitFor(() =>
      expect(whyPanel.textContent).toContain("Account pool settings could not be read on this fenced install"),
    );
    expect(whyPanel.textContent).not.toContain("Default Pool is in force");
    expect(whyPanel.querySelector('[data-why-link="pool"]')).toHaveAttribute("href", "/admin/accounts");
  });

  it("keeps harnesses.pool.effective authoritative on disagreement, legacy, unreadable, and real errors", async () => {
    const poolsWithPayer = [
      ...POOLS.map((p) =>
        p.id === "team-b" ? { ...p, payerSummary: "Team B billing" } : { ...p, payerSummary: "Default billing" },
      ),
      {
        id: "agent-pool",
        name: "Agent Pool",
        isDefault: false,
        accountOrder: ["anthropic:agent"],
        strategy: { kind: "inherit" },
        accountCount: 1,
        payerSummary: "Agent billing",
      },
    ];

    const getEffectivePool = vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
      if (sessionKey === "agent:claude-coder:acp:run-1") {
        // Disagrees with routing.test (project Team B Pool vs agent Agent Pool)
        return {
          supported: true as const,
          data: {
            sessionKey,
            harness: "claude",
            projectId: "proj-b",
            source: "project" as const,
            poolId: "team-b",
            poolName: "Team B Pool",
            unreadable: false,
          },
        };
      }
      // run-2: legacy account list
      return {
        supported: true as const,
        data: {
          sessionKey,
          harness: "claude",
          projectId: "proj-b",
          source: "legacy" as const,
          poolId: null,
          poolName: null,
          unreadable: false,
        },
      };
    });

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: poolsWithPayer, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return { ok: true, payload: { sessions: [] } };
      }
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            activePool: {
              id: "agent-pool",
              name: "Agent Pool",
              source: "agent",
              exists: true,
              payerSummary: "Agent billing",
            },
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={makeSource({ getEffectivePool })}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Fix auth flow");

    // Disagreement case: heading, reason, payerSummary, and link all agree on Team B Pool (no Agent Pool leak).
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:run-1"]') as HTMLElement,
    );
    const why1 = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:run-1"]') as HTMLElement;
    await waitFor(() =>
      expect(why1.textContent).toContain("Team B Pool is in force: Project Beta's pool."),
    );
    expect(why1.textContent).toContain("Team B billing");
    expect(why1.textContent).not.toContain("Agent Pool");
    expect(why1.textContent).not.toContain("Agent billing");
    expect(why1.querySelector('[data-why-link="pool"]')).toHaveAttribute("href", "/admin/accounts?pool=team-b");

    // Legacy case: renders Legacy account list, never Default Pool.
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:run-2"]') as HTMLElement,
    );
    const why2 = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:run-2"]') as HTMLElement;
    await waitFor(() => expect(why2.textContent).toContain("Legacy account list is in force for Claude Code."));
    expect(why2.textContent).not.toContain("Default Pool");
    expect(why2.querySelector('[data-why-link="pool"]')).toHaveAttribute("href", "/admin/accounts");
  });

  it("handles missing or unreadable coder effectivePool without inventing Default Pool, and surfaces getEffectivePool errors in Notice", async () => {
    const overviewWithProblems: HarnessesOverviewResponse = {
      now: NOW,
      projects: [
        { id: "proj-none", name: "Project Unpooled", defaultPoolId: null, defaultPoolName: null },
        { id: "proj-gone", name: "Project Gone Pool", defaultPoolId: "deleted-proj-pool", defaultPoolName: null },
      ],
      availableMachines: [{ name: "workstation-linux", kind: "sidekick", online: true }],
      coders: [
        {
          agentId: "coder-missing-pool",
          name: "Missing Pool Coder",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-none", name: "Project Unpooled", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          effectivePool: undefined,
          seat: null,
          runningCount: 1,
          runningSessions: [
            {
              sessionKey: "agent:coder-missing-pool:acp:run-missing",
              label: "Mystery pool run",
              projectId: "proj-none",
              lastActivityAt: NOW - 10_000,
            },
          ],
        },
        {
          agentId: "coder-unreadable-idle",
          name: "Broken Pool Coder",
          harnessId: "codex",
          harnessName: "Codex",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [
            { id: "proj-gone", name: "Project Gone Pool", defaultPoolId: "deleted-proj-pool", defaultPoolName: null },
          ],
          agentPoolId: null,
          effectivePool: { poolId: "deleted-proj-pool", poolName: null, source: "project", unreadable: true },
          seat: null,
          runningCount: 0,
          runningSessions: [],
        },
      ],
    };

    const getEffectivePool = vi.fn(async () => {
      throw new Error("pool store offline");
    });

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return { ok: true, payload: { sessions: [] } };
      }
      if (method === "routing.test") {
        return { ok: false, error: { message: "unknown method: routing.test" } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    vi.stubGlobal("PointerEvent", MouseEvent);
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={makeSource({
            getOverview: async () => ({ supported: true, data: overviewWithProblems }),
            getEffectivePool,
          })}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Mystery pool run");

    // Missing effectivePool never invents Default Pool on the session row.
    const paysCell = container.querySelector(
      '[data-coder-session-pays="agent:coder-missing-pool:acp:run-missing"]',
    ) as HTMLElement;
    expect(paysCell.textContent).toBe("Pool unavailable");

    // Idle coder with unreadable pool is excluded from available count, shows Unavailable, and never prints Default Pool.
    expect(container.querySelector("[data-coders-available-count]")).toBeNull();
    const brokenRow = container.querySelector('[data-coder-row="coder-unreadable-idle"]') as HTMLElement;
    expect(brokenRow.textContent).toContain("Unavailable");
    expect(brokenRow.textContent).not.toContain("Default Pool");

    // Expanding Why surfaces the real getEffectivePool error inside a <Notice> and keeps Pool unavailable.
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:coder-missing-pool:acp:run-missing"]') as HTMLElement,
    );
    const notice = await waitFor(() => {
      const el = container.querySelector(
        '[data-coder-session-why-error="agent:coder-missing-pool:acp:run-missing"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(notice.getAttribute("data-notice")).toBe("warning");
    expect(notice.textContent).toContain("pool store offline");
    const whyPanel = container.querySelector(
      '[data-coder-session-why="agent:coder-missing-pool:acp:run-missing"]',
    ) as HTMLElement;
    expect(whyPanel.textContent).not.toContain("Default Pool");

    // Project filter strip: unpooled project avoids claiming Default Pool; deleted project pool warns and links to /admin/accounts.
    const filterTrigger = container.querySelector("[data-coders-project-filter]") as HTMLElement;
    fireEvent.click(filterTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Project Unpooled" }));
    const unpooledStrip = container.querySelector('[data-coders-available-for-project="proj-none"]') as HTMLElement;
    expect(unpooledStrip.textContent).toContain("No project pool (uses coder or harness default)");
    expect(unpooledStrip.textContent).not.toContain("Default Pool");
    expect(unpooledStrip.querySelector("[data-project-filter-settings-link]")?.className).toContain(
      "[@media(pointer:coarse)]:min-h-11",
    );

    fireEvent.click(filterTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Project Gone Pool" }));
    const goneStrip = container.querySelector('[data-coders-available-for-project="proj-gone"]') as HTMLElement;
    expect(goneStrip.textContent).toContain("Pool unavailable (deleted-proj-pool)");
    const goneLink = goneStrip.querySelector("[data-project-filter-pool-link]") as HTMLElement;
    expect(goneLink).toHaveAttribute("href", "/admin/accounts");
    expect(goneLink.className).toContain("[@media(pointer:coarse)]:min-h-11");

    vi.unstubAllGlobals();
  });

  it("strips raw internal via: account ids and never repeats the pool name or prints a pool id beside its name", async () => {
    const claudeCodePool = {
      id: "claude-code-pool",
      name: "Claude Code Pool",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a5"],
      strategy: { kind: "inherit" },
      accountCount: 1,
      payerSummary: "Claude Code Pool (claude-code-pool)",
    };

    const overviewWithVia: HarnessesOverviewResponse = {
      now: NOW,
      projects: [
        {
          id: "proj-p1",
          name: "Player One",
          defaultPoolId: "claude-code-pool",
          defaultPoolName: "Claude Code Pool",
        },
      ],
      availableMachines: [{ name: "workstation-linux", kind: "sidekick", online: true }],
      coders: [
        {
          agentId: "wren",
          name: "Wren",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "anything",
          projects: [
            {
              id: "proj-p1",
              name: "Player One",
              defaultPoolId: "claude-code-pool",
              defaultPoolName: "Claude Code Pool",
            },
          ],
          agentPoolId: null,
          effectivePool: {
            poolId: "claude-code-pool",
            poolName: "Claude Code Pool",
            source: "harness",
            unreadable: false,
          },
          seat: { running: 1, limit: null },
          runningCount: 1,
          runningSessions: [
            {
              sessionKey: "agent:wren:acp:run-via",
              label: "Review PR",
              projectId: "proj-p1",
              lastActivityAt: NOW - 30_000,
            },
          ],
        },
      ],
    };

    const getEffectivePool = vi.fn(async () => ({
      supported: true as const,
      data: {
        sessionKey: "agent:wren:acp:run-via",
        harness: "claude",
        projectId: "proj-p1",
        source: "harness" as const,
        poolId: "claude-code-pool",
        poolName: "Claude Code Pool",
        unreadable: false,
      },
    }));

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return {
          ok: true,
          payload: { defaultPoolId: "default", pools: [POOLS[0], claudeCodePool], agentPools: {} },
        };
      }
      if (method === "sessions.list") {
        return {
          ok: true,
          payload: {
            sessions: [
              {
                key: "agent:wren:acp:run-via",
                status: "running",
                providerAccount: { profileId: "anthropic:via:cliproxy:a5", source: "harness-pin" },
              },
            ],
          },
        };
      }
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            activePool: {
              id: "claude-code-pool",
              name: "Claude Code Pool",
              source: "project",
              exists: true,
              payerSummary: "Claude Code Pool (claude-code-pool)",
            },
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={makeSource({
            getOverview: async () => ({ supported: true, data: overviewWithVia }),
            getEffectivePool,
          })}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Review PR");

    // Collapsed session row must strip internal via:cliproxy:a5 id.
    const paysCell = container.querySelector('[data-coder-session-pays="agent:wren:acp:run-via"]') as HTMLElement;
    await waitFor(() => expect(paysCell.textContent).toContain("Claude"));
    expect(paysCell.textContent).not.toMatch(/via:/i);
    expect(paysCell.textContent).not.toContain("cliproxy:a5");
    expect(paysCell.textContent).toBe("Claude Code Pool · Claude");

    // Expanded Why must not repeat the pool name, must never print (claude-code-pool), and must strip via: ids.
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:wren:acp:run-via"]') as HTMLElement);
    const whyPanel = container.querySelector('[data-coder-session-why="agent:wren:acp:run-via"]') as HTMLElement;
    await waitFor(() => expect(whyPanel.textContent).toContain("Claude Code Pool is in force"));

    expect(whyPanel.textContent).not.toMatch(/via:/i);
    expect(whyPanel.textContent).not.toContain("cliproxy:a5");
    expect(whyPanel.textContent).not.toContain("(claude-code-pool)");
    expect(whyPanel.textContent).not.toContain("Claude Code Pool · Claude Code Pool");
    expect(whyPanel.querySelector('[data-why-account="agent:wren:acp:run-via"]')?.textContent).toBe(
      "Account: Claude (pinned by harness)",
    );

    // Helper coverage: sanitized provider account names, bare via: id -> null, and Default Pool payer note dedup.
    expect(formatProfileLabel("via:cliproxy:a5")).toBeNull();
    expect(
      formatProfileLabel("anthropic:via:cliproxy:a5", {
        byProvider: {},
        byProfile: {
          "anthropic:via:cliproxy:a5": {
            provider: "anthropic",
            profileSource: "oauth",
            fetchedAt: NOW,
            customName: "Studio · via CLIProxyAPI",
          },
        },
        profiles: {
          "anthropic:via:cliproxy:a5": {
            id: "anthropic:via:cliproxy:a5",
            provider: "anthropic",
            customName: "Studio via:cliproxy:a5",
          },
        },
        usageKinds: {},
        providerIds: [],
        switchedOffProviders: [],
        accountOrder: {},
      }),
    ).toBe("Studio");
    expect(formatWhyPayerNote("Claude Code Pool (claude-code-pool)", "Claude Code Pool", "claude-code-pool")).toBeNull();
    expect(formatWhyPayerNote("Default Pool (instance default accounts)", "Default Pool", "default")).toBe(
      "instance default accounts",
    );
  });
});

describe("Admin > Harnesses > Coders: recorded sessionTarget display and mismatch handling (step 5b)", () => {
  const baseSidekickCoder = OVERVIEW.coders[0]; // claude-coder on workstation-linux
  const baseAgyCoder = OVERVIEW.coders[1]; // agy-offline on workstation-off, home:agy-d2

  it("parses sessionTarget strictly from sessions.list rows and fails closed on malformed values", () => {
    expect(parseSessionTarget(undefined)).toBeUndefined();
    expect(parseSessionTarget(null)).toEqual({ kind: "unreadable" });
    expect(parseSessionTarget({ kind: "harness", harness: "claude", place: "gateway" })).toEqual({
      kind: "harness",
      harness: "claude",
      place: "gateway",
    });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "box1", nodeId: "node-1" },
        signInHome: "agy-d2",
      }),
    ).toEqual({
      kind: "harness",
      harness: "antigravity",
      place: "sidekick",
      computer: { name: "box1", nodeId: "node-1" },
      signInHome: "agy-d2",
    });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "box1", nodeId: "node-1" },
      }),
    ).toEqual({
      kind: "harness",
      harness: "antigravity",
      place: "sidekick",
      computer: { name: "box1", nodeId: "node-1" },
    });
    expect(parseSessionTarget({ kind: "native", harness: "arc" })).toEqual({
      kind: "native",
      harness: "arc",
    });
    expect(parseSessionTarget({ kind: "unreadable" })).toEqual({ kind: "unreadable" });

    // Malformed present values must fail closed to unreadable (never absent and never native).
    expect(parseSessionTarget("garbage")).toEqual({ kind: "unreadable" });
    expect(parseSessionTarget({ kind: "harness", harness: "arc", place: "gateway" })).toEqual({
      kind: "unreadable",
    });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "ARC",
        place: "sidekick",
        computer: { name: "box1", nodeId: "node-1" },
      }),
    ).toEqual({ kind: "unreadable" });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "claude",
        place: "gateway",
        computer: { name: "box1", nodeId: "node-1" },
      }),
    ).toEqual({ kind: "unreadable" });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "claude",
        place: "gateway",
        signInHome: "agy-d2",
      }),
    ).toEqual({ kind: "unreadable" });
    expect(parseSessionTarget({ kind: "harness", harness: "claude", place: "sidekick" })).toEqual({
      kind: "unreadable",
    });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "claude",
        place: "sidekick",
        computer: { name: "box1" },
      }),
    ).toEqual({ kind: "unreadable" });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "box1", nodeId: "node-1" },
        signInHome: null,
      }),
    ).toEqual({ kind: "unreadable" });
    expect(
      parseSessionTarget({
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "box1", nodeId: "node-1" },
        signInHome: "   ",
      }),
    ).toEqual({ kind: "unreadable" });
    expect(parseSessionTarget({ kind: "native", harness: "claude" })).toEqual({ kind: "unreadable" });
    expect(parseSessionTarget({ kind: "mystery" })).toEqual({ kind: "unreadable" });
  });

  it("treats absent signInHome as matching default (POSIX) and file (Windows) stores, and treats an offline recorded computer as offline rather than a mismatch", () => {
    const machines = [
      { name: "workstation-posix", kind: "sidekick" as const, online: true, nodeId: "node-posix" },
      { name: "workstation-win", kind: "sidekick" as const, online: true, nodeId: "node-win" },
      { name: "workstation-off", kind: "sidekick" as const, online: false, nodeId: "node-off" },
    ];

    // Edge case 1a: no signInHome matches POSIX storeId "default".
    const posixDefault = resolveSessionTargetDisplay({
      coder: {
        ...baseAgyCoder,
        machine: "workstation-posix",
        machineOnline: true,
        machineSignIn: { storeId: "default", email: "dev@example.com", isolated: true },
      },
      target: {
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "workstation-posix", nodeId: "node-posix" },
      },
      availableMachines: machines,
    });
    expect(posixDefault.mismatched).toBe(false);
    expect(posixDefault.warningBadge).toBeNull();
    expect(posixDefault.warningMessage).toBeNull();
    expect(posixDefault.placeLabel).toBe("workstation-posix");

    // Edge case 1b: no signInHome matches Windows storeId "file".
    const winFile = resolveSessionTargetDisplay({
      coder: {
        ...baseAgyCoder,
        machine: "workstation-win",
        machineOnline: true,
        machineSignIn: { storeId: "file", email: "dev@example.com", isolated: true },
      },
      target: {
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "workstation-win", nodeId: "node-win" },
      },
      availableMachines: machines,
    });
    expect(winFile.mismatched).toBe(false);
    expect(winFile.warningBadge).toBeNull();
    expect(winFile.warningMessage).toBeNull();

    // Home vs default or file IS a mismatch.
    const homeVsDefault = resolveSessionTargetDisplay({
      coder: {
        ...baseAgyCoder,
        machine: "workstation-posix",
        machineOnline: true,
        machineSignIn: { storeId: "default", email: "dev@example.com", isolated: true },
      },
      target: {
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "workstation-posix", nodeId: "node-posix" },
        signInHome: "agy-d2",
      },
      availableMachines: machines,
    });
    expect(homeVsDefault.mismatched).toBe(true);
    expect(homeVsDefault.warningMessage).toContain("~/agy-d2");
    expect(homeVsDefault.warningMessage).toContain("Open a new chat instead.");
    expect(homeVsDefault.warningMessage?.toLowerCase()).not.toContain("gateway");

    const defaultVsHome = resolveSessionTargetDisplay({
      coder: {
        ...baseAgyCoder,
        machine: "workstation-posix",
        machineOnline: true,
        machineSignIn: { storeId: "home:agy-d2", email: "dev@example.com", isolated: true },
      },
      target: {
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "workstation-posix", nodeId: "node-posix" },
      },
      availableMachines: machines,
    });
    expect(defaultVsHome.mismatched).toBe(true);
    expect(defaultVsHome.warningMessage).toContain("default sign-in home");
    expect(defaultVsHome.warningMessage).toContain("~/agy-d2");
    expect(defaultVsHome.warningMessage).toContain("Open a new chat instead.");

    // Edge case 2: offline recorded computer matching the coder is offline, NOT a mismatch.
    const offlineMatch = resolveSessionTargetDisplay({
      coder: baseAgyCoder,
      target: {
        kind: "harness",
        harness: "antigravity",
        place: "sidekick",
        computer: { name: "workstation-off", nodeId: "node-off" },
        signInHome: "agy-d2",
      },
      availableMachines: machines,
    });
    expect(offlineMatch.mismatched).toBe(false);
    expect(offlineMatch.offline).toBe(true);
    expect(offlineMatch.warningBadge).toBeNull();
    expect(offlineMatch.warningMessage).toBeNull();
    expect(offlineMatch.subline).toContain("workstation-off is offline.");
    expect(offlineMatch.subline).not.toContain("Open a new chat");

    // Edge case 3: unknown current signInHome (machineSignIn: null or empty storeId) never raises a false home mismatch.
    for (const unknownSignIn of [
      null,
      { storeId: "", email: "dev@example.com", isolated: true },
      { storeId: "   ", email: "dev@example.com", isolated: true },
    ]) {
      for (const recordedHome of ["agy-d2", undefined]) {
        const res = resolveSessionTargetDisplay({
          coder: {
            ...baseAgyCoder,
            machine: "workstation-posix",
            machineOnline: true,
            machineSignIn: unknownSignIn,
          },
          target: {
            kind: "harness",
            harness: "antigravity",
            place: "sidekick",
            computer: { name: "workstation-posix", nodeId: "node-posix" },
            ...(recordedHome ? { signInHome: recordedHome } : {}),
          },
          availableMachines: machines,
        });
        expect(res.mismatched).toBe(false);
        expect(res.warningBadge).toBeNull();
        expect(res.warningMessage).toBeNull();
      }
    }
  });

  it("detects nodeId mismatch even when machine names match, plus gateway/sidekick, harness, native, and unreadable states without ever saying 'the gateway'", () => {
    // Different nodeId under the same name -> mismatch.
    const sameNameDifferentNode = resolveSessionTargetDisplay({
      coder: baseSidekickCoder,
      target: {
        kind: "harness",
        harness: "claude",
        place: "sidekick",
        computer: { name: "workstation-linux", nodeId: "node-old" },
      },
      availableMachines: [
        { name: "workstation-linux", kind: "sidekick", online: true, nodeId: "node-new" },
      ],
    });
    expect(sameNameDifferentNode.mismatched).toBe(true);
    expect(sameNameDifferentNode.warningMessage).toContain("workstation-linux");
    expect(sameNameDifferentNode.warningMessage).toContain("Open a new chat instead.");
    expect(sameNameDifferentNode.warningMessage?.toLowerCase()).not.toContain("gateway");

    // Recorded gateway on a sidekick coder -> mismatch, says "this installation", never "the gateway".
    const gwOnSidekick = resolveSessionTargetDisplay({
      coder: baseSidekickCoder,
      target: { kind: "harness", harness: "claude", place: "gateway" },
    });
    expect(gwOnSidekick.mismatched).toBe(true);
    expect(gwOnSidekick.placeLabel).toBe("this installation");
    expect(gwOnSidekick.warningMessage).toContain("this installation");
    expect(gwOnSidekick.warningMessage).toContain("workstation-linux");
    expect(gwOnSidekick.warningMessage).toContain("Open a new chat instead.");
    expect(gwOnSidekick.warningMessage?.toLowerCase()).not.toContain("gateway");

    // Recorded sidekick on a local coder -> mismatch, never "the gateway".
    const sidekickOnLocal = resolveSessionTargetDisplay({
      coder: { ...baseSidekickCoder, machine: null, machineKind: "local", machineOnline: true },
      target: {
        kind: "harness",
        harness: "claude",
        place: "sidekick",
        computer: { name: "workstation-linux", nodeId: "node-linux" },
      },
    });
    expect(sidekickOnLocal.mismatched).toBe(true);
    expect(sidekickOnLocal.warningMessage).toContain("workstation-linux");
    expect(sidekickOnLocal.warningMessage).toContain("this installation");
    expect(sidekickOnLocal.warningMessage).toContain("Open a new chat instead.");
    expect(sidekickOnLocal.warningMessage?.toLowerCase()).not.toContain("gateway");

    // Recorded native Arc target under a coder -> mismatch.
    const nativeOnCoder = resolveSessionTargetDisplay({
      coder: baseSidekickCoder,
      target: { kind: "native", harness: "arc" },
    });
    expect(nativeOnCoder.mismatched).toBe(true);
    expect(nativeOnCoder.harnessLabel).toBe("Arc");
    expect(nativeOnCoder.warningMessage).toContain("Open a new chat instead.");

    // Unreadable target -> never mentions Arc or the coder's current harness/computer.
    const unreadable = resolveSessionTargetDisplay({
      coder: baseSidekickCoder,
      target: { kind: "unreadable" },
    });
    expect(unreadable.unreadable).toBe(true);
    expect(unreadable.harnessLabel).toBeNull();
    expect(unreadable.placeLabel).toBeNull();
    expect(unreadable.whereHeading).toBe("Recorded run place can't be read");
    expect(unreadable.whereHeading).not.toContain("Arc");
    expect(unreadable.whereHeading).not.toContain("Claude");
    expect(unreadable.whereHeading).not.toContain("workstation-linux");
    expect(unreadable.warningMessage).toBe("This chat's recorded run place can't be read; open a new chat.");
    expect(unreadable.subline).toBe("This chat's recorded run place can't be read; open a new chat.");
    expect(unreadable.warningMessage).not.toContain("Arc");
    expect(unreadable.warningMessage).not.toContain("Claude");
    expect(unreadable.warningMessage).not.toContain("workstation-linux");
  });

  it("renders recorded gateway, sidekick (+ signInHome), offline match, unreadable, and mismatch states on CodersTab with Open a new chat links and no move offer", async () => {
    const overview: HarnessesOverviewResponse = {
      now: NOW,
      projects: [
        { id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null },
      ],
      availableMachines: [
        { name: "local", kind: "local", online: true },
        { name: "workstation-linux", kind: "sidekick", online: true, nodeId: "node-linux" },
        { name: "workstation-win", kind: "sidekick", online: true, nodeId: "node-win" },
        { name: "workstation-off", kind: "sidekick", online: false, nodeId: "node-off" },
      ],
      coders: [
        {
          agentId: "local-claude",
          name: "Local Wren",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: null,
          machineKind: "local",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          seat: { running: 2, limit: null },
          runningCount: 2,
          runningSessions: [
            {
              sessionKey: "agent:local-claude:acp:gw-match",
              label: "Gateway match",
              projectId: "proj-a",
              lastActivityAt: NOW - 60_000,
            },
            {
              sessionKey: "agent:local-claude:acp:unreadable-target",
              label: "Corrupt target",
              projectId: "proj-a",
              lastActivityAt: NOW - 90_000,
            },
          ],
        },
        {
          agentId: "sidekick-claude",
          name: "Box Wren",
          harnessId: "claude",
          harnessName: "Claude Code",
          transportMode: "endpoint-routed",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "anything",
          projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          effectivePool: { poolId: "default", poolName: "Default Pool", source: "harness", unreadable: false },
          seat: { running: 3, limit: 8 },
          runningCount: 3,
          runningSessions: [
            {
              sessionKey: "agent:sidekick-claude:acp:computer-mismatch",
              label: "Old machine run",
              projectId: "proj-a",
              lastActivityAt: NOW - 30_000,
            },
            {
              sessionKey: "agent:sidekick-claude:acp:harness-mismatch",
              label: "Codex run on Claude",
              projectId: "proj-a",
              lastActivityAt: NOW - 45_000,
            },
            {
              sessionKey: "agent:sidekick-claude:acp:legacy-absent",
              label: "Older session",
              projectId: "proj-a",
              lastActivityAt: NOW - 50_000,
            },
          ],
        },
        {
          agentId: "agy-home",
          name: "Antigravity D2",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          machineSignIn: { storeId: "home:agy-d2", email: "d2@example.com", isolated: true },
          seat: { running: 2, limit: null },
          runningCount: 2,
          runningSessions: [
            {
              sessionKey: "agent:agy-home:acp:home-match",
              label: "Home matched",
              projectId: "proj-a",
              lastActivityAt: NOW - 20_000,
            },
            {
              sessionKey: "agent:agy-home:acp:home-mismatch",
              label: "Home drifted",
              projectId: "proj-a",
              lastActivityAt: NOW - 40_000,
            },
          ],
        },
        {
          agentId: "agy-win",
          name: "Antigravity Win",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "workstation-win",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          machineSignIn: { storeId: "file", email: "win@example.com", isolated: true },
          seat: { running: 1, limit: null },
          runningCount: 1,
          runningSessions: [
            {
              sessionKey: "agent:agy-win:acp:win-default-match",
              label: "Windows own home",
              projectId: "proj-a",
              lastActivityAt: NOW - 25_000,
            },
          ],
        },
        {
          agentId: "agy-off",
          name: "Antigravity Off",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "workstation-off",
          machineKind: "sidekick",
          machineOnline: false,
          mayChange: "folder",
          projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          machineSignIn: { storeId: "default", email: "off@example.com", isolated: true },
          seat: { running: 1, limit: null },
          runningCount: 1,
          runningSessions: [
            {
              sessionKey: "agent:agy-off:acp:offline-match",
              label: "Offline machine run",
              projectId: "proj-a",
              lastActivityAt: NOW - 15_000,
            },
          ],
        },
        {
          agentId: "agy-unknown-signin",
          name: "Antigravity Fallback",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "workstation-linux",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [{ id: "proj-a", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
          agentPoolId: null,
          machineSignIn: null,
          seat: { running: 2, limit: null },
          runningCount: 2,
          runningSessions: [
            {
              sessionKey: "agent:agy-unknown-signin:acp:null-signin-home",
              label: "Fallback with home",
              projectId: "proj-a",
              lastActivityAt: NOW - 12_000,
            },
            {
              sessionKey: "agent:agy-unknown-signin:acp:null-signin-default",
              label: "Fallback default home",
              projectId: "proj-a",
              lastActivityAt: NOW - 11_000,
            },
          ],
        },
      ],
    };

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "sessions.list") {
        return {
          ok: true,
          payload: {
            sessions: [
              {
                key: "agent:local-claude:acp:gw-match",
                status: "running",
                sessionTarget: { kind: "harness", harness: "claude", place: "gateway" },
              },
              {
                key: "agent:local-claude:acp:unreadable-target",
                status: "running",
                sessionTarget: { kind: "unreadable" },
              },
              {
                key: "agent:sidekick-claude:acp:computer-mismatch",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "claude",
                  place: "sidekick",
                  computer: { name: "old-box", nodeId: "node-old" },
                },
              },
              {
                key: "agent:sidekick-claude:acp:harness-mismatch",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "codex",
                  place: "sidekick",
                  computer: { name: "workstation-linux", nodeId: "node-linux" },
                },
              },
              {
                key: "agent:sidekick-claude:acp:legacy-absent",
                status: "running",
              },
              {
                key: "agent:agy-home:acp:home-match",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "antigravity",
                  place: "sidekick",
                  computer: { name: "workstation-linux", nodeId: "node-linux" },
                  signInHome: "agy-d2",
                },
              },
              {
                key: "agent:agy-home:acp:home-mismatch",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "antigravity",
                  place: "sidekick",
                  computer: { name: "workstation-linux", nodeId: "node-linux" },
                  signInHome: "agy-old",
                },
              },
              {
                key: "agent:agy-win:acp:win-default-match",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "antigravity",
                  place: "sidekick",
                  computer: { name: "workstation-win", nodeId: "node-win" },
                },
              },
              {
                key: "agent:agy-off:acp:offline-match",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "antigravity",
                  place: "sidekick",
                  computer: { name: "workstation-off", nodeId: "node-off" },
                },
              },
              {
                key: "agent:agy-unknown-signin:acp:null-signin-home",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "antigravity",
                  place: "sidekick",
                  computer: { name: "workstation-linux", nodeId: "node-linux" },
                  signInHome: "agy-d2",
                },
              },
              {
                key: "agent:agy-unknown-signin:acp:null-signin-default",
                status: "running",
                sessionTarget: {
                  kind: "harness",
                  harness: "antigravity",
                  place: "sidekick",
                  computer: { name: "workstation-linux", nodeId: "node-linux" },
                },
              },
            ],
          },
        };
      }
      if (method === "routing.test") {
        return { ok: true, payload: { route: { source: "default" } } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={makeSource({ getOverview: async () => ({ supported: true, data: overview }) })}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Gateway match");

    // 1. Gateway target: shows harness on "this installation", no mismatch warning, never says "gateway".
    await waitFor(() =>
      expect(
        container.querySelector('[data-coder-session-runs-on="agent:local-claude:acp:gw-match"]')?.textContent,
      ).toContain("this installation"),
    );
    expect(
      container.querySelector('[data-coder-session-target-notice="agent:local-claude:acp:gw-match"]'),
    ).toBeNull();
    // Matching row keeps its normal payer.
    expect(
      container.querySelector('[data-coder-session-pays="agent:local-claude:acp:gw-match"]')?.textContent,
    ).toBe("Default Pool");

    // 2. Unreadable target: plainly unreadable, never shows Arc or agent's current harness/computer.
    const unreadableRunsOn = container.querySelector(
      '[data-coder-session-runs-on="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    expect(unreadableRunsOn.textContent).toBe("Recorded run place can't be read");
    expect(unreadableRunsOn.textContent).not.toContain("Arc");
    expect(unreadableRunsOn.textContent).not.toContain("Claude");
    expect(unreadableRunsOn.textContent).not.toContain("local");
    // Unreadable row never names the agent's current pool as this chat's payer.
    const unreadablePaysCollapsed = container.querySelector(
      '[data-coder-session-pays="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    expect(unreadablePaysCollapsed.textContent).toBe("Won't run here");
    expect(unreadablePaysCollapsed.textContent).not.toContain("Default Pool");
    const unreadableNotice = container.querySelector(
      '[data-coder-session-target-notice="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    expect(unreadableNotice).not.toBeNull();
    expect(unreadableNotice.getAttribute("data-notice")).toBe("warning");
    expect(unreadableNotice.textContent).toContain("This chat's recorded run place can't be read; open a new chat.");
    expect(unreadableNotice.textContent).not.toContain("Arc");
    expect(unreadableNotice.textContent).not.toContain("Claude");
    const unreadablePill = container.querySelector(
      '[data-coder-session-target-warning="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    expect(unreadablePill).not.toBeNull();
    expect(unreadablePill.textContent).toContain("Place unreadable");
    expect(unreadablePill.className).toContain(availabilityToneClasses("automatic"));
    expect(unreadablePill.className).not.toMatch(/\b(bg-black|bg-foreground|bg-primary)\b/);
    expect(
      unreadableNotice.querySelector('[data-coder-session-new-chat="agent:local-claude:acp:unreadable-target"]'),
    ).toHaveAttribute("href", "/chat/local-claude");

    // Expand Why on unreadable: Fact 1 still never mentions Arc or Claude Code; Who pays says chat won't run here; Open a new chat appears only once.
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:local-claude:acp:unreadable-target"]') as HTMLElement,
    );
    const unreadableRow = container.querySelector(
      '[data-coder-session-row="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    const unreadableWhere = container.querySelector(
      '[data-why-where="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    expect(unreadableWhere.textContent).toContain("Recorded run place can't be read");
    expect(unreadableWhere.textContent).toContain("This chat's recorded run place can't be read; open a new chat.");
    expect(unreadableWhere.textContent).not.toContain("Arc");
    expect(unreadableWhere.textContent).not.toContain("Claude");
    const unreadableWhyPays = container.querySelector(
      '[data-why-pays="agent:local-claude:acp:unreadable-target"]',
    ) as HTMLElement;
    expect(unreadableWhyPays).not.toBeNull();
    expect(unreadableWhyPays.textContent).toContain("this chat won't run here");
    expect(unreadableWhyPays.textContent).toContain("A new chat uses Local Wren's current settings.");
    expect(unreadableWhyPays.textContent).not.toContain("Default Pool");
    expect(within(unreadableRow).getAllByRole("link", { name: /Open a new chat/i })).toHaveLength(1);
    expect(
      container.querySelector(
        '[data-coder-session-why="agent:local-claude:acp:unreadable-target"] [data-why-link="new-chat"]',
      ),
    ).toBeNull();
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "routing.test").length,
      ).toBeGreaterThanOrEqual(1),
    );

    // 3. Computer mismatch: shows recorded computer ("old-box"), marks mismatch with Arc wording and Open a new chat.
    const compRunsOn = container.querySelector(
      '[data-coder-session-runs-on="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    expect(compRunsOn.textContent).toContain("Claude Code");
    expect(compRunsOn.textContent).toContain("old-box");
    const compPaysCollapsed = container.querySelector(
      '[data-coder-session-pays="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    expect(compPaysCollapsed.textContent).toBe("Won't run here");
    expect(compPaysCollapsed.textContent).not.toContain("Default Pool");
    const compNotice = container.querySelector(
      '[data-coder-session-target-notice="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    expect(compNotice).not.toBeNull();
    expect(compNotice.getAttribute("data-notice")).toBe("warning");
    const compPill = container.querySelector(
      '[data-coder-session-target-warning="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    expect(compPill).not.toBeNull();
    expect(compPill.textContent).toContain("New chat needed");
    expect(compPill.className).toContain(availabilityToneClasses("automatic"));
    expect(compPill.className).not.toMatch(/\b(bg-black|bg-foreground|bg-primary)\b/);
    expect(compNotice.textContent).toContain("old-box");
    expect(compNotice.textContent).toContain("Open a new chat instead.");
    expect(compNotice.textContent?.toLowerCase()).not.toContain("gateway");
    expect(compNotice.textContent?.toLowerCase()).not.toContain("move this chat");
    const compNewChat = compNotice.querySelector(
      '[data-coder-session-new-chat="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    expect(compNewChat).toHaveAttribute("href", "/chat/sidekick-claude");
    expect(compNewChat.className).toContain("[@media(pointer:coarse)]:min-h-11");

    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:sidekick-claude:acp:computer-mismatch"]') as HTMLElement,
    );
    const compRow = container.querySelector(
      '[data-coder-session-row="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    const compWhyPays = container.querySelector(
      '[data-why-pays="agent:sidekick-claude:acp:computer-mismatch"]',
    ) as HTMLElement;
    expect(compWhyPays).not.toBeNull();
    expect(compWhyPays.textContent).toContain("this chat won't run here");
    expect(compWhyPays.textContent).toContain("A new chat uses Box Wren's current settings.");
    expect(compWhyPays.textContent).not.toContain("Default Pool");
    expect(within(compRow).getAllByRole("link", { name: /Open a new chat/i })).toHaveLength(1);
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "routing.test").length,
      ).toBeGreaterThanOrEqual(2),
    );

    // 4. Harness mismatch: shows recorded Codex, marks mismatch.
    const harnessRunsOn = container.querySelector(
      '[data-coder-session-runs-on="agent:sidekick-claude:acp:harness-mismatch"]',
    ) as HTMLElement;
    expect(harnessRunsOn.textContent).toContain("Codex");
    const harnessNotice = container.querySelector(
      '[data-coder-session-target-notice="agent:sidekick-claude:acp:harness-mismatch"]',
    ) as HTMLElement;
    expect(harnessNotice).not.toBeNull();
    expect(harnessNotice.textContent).toContain("Codex");
    expect(harnessNotice.textContent).toContain("Claude Code");
    expect(harnessNotice.textContent).toContain("Open a new chat instead.");

    // 5. Absent sessionTarget: falls back to current harness and computer with no mismatch notice.
    const legacyRunsOn = container.querySelector(
      '[data-coder-session-runs-on="agent:sidekick-claude:acp:legacy-absent"]',
    ) as HTMLElement;
    expect(legacyRunsOn.textContent).toContain("Claude Code");
    expect(legacyRunsOn.textContent).toContain("workstation-linux");
    expect(
      container.querySelector('[data-coder-session-target-notice="agent:sidekick-claude:acp:legacy-absent"]'),
    ).toBeNull();

    // 6. Sidekick + signInHome match vs mismatch.
    const homeMatchRunsOn = container.querySelector(
      '[data-coder-session-runs-on="agent:agy-home:acp:home-match"]',
    ) as HTMLElement;
    expect(homeMatchRunsOn.textContent).toContain("workstation-linux (~/agy-d2)");
    expect(
      container.querySelector('[data-coder-session-target-notice="agent:agy-home:acp:home-match"]'),
    ).toBeNull();
    // Matching machine-signed-in row keeps its current sign-in as payer in both collapsed row and Why.
    expect(
      container.querySelector('[data-coder-session-pays="agent:agy-home:acp:home-match"]')?.textContent,
    ).toBe("d2@example.com");
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:agy-home:acp:home-match"]') as HTMLElement,
    );
    const homeMatchWhyPays = container.querySelector(
      '[data-why-pays="agent:agy-home:acp:home-match"]',
    ) as HTMLElement;
    expect(homeMatchWhyPays.textContent).toContain("d2@example.com");
    expect(homeMatchWhyPays.textContent).toContain("workstation-linux");
    expect(homeMatchWhyPays.textContent).toContain("~/agy-d2");
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "routing.test").length,
      ).toBeGreaterThanOrEqual(3),
    );

    const homeDriftRunsOn = container.querySelector(
      '[data-coder-session-runs-on="agent:agy-home:acp:home-mismatch"]',
    ) as HTMLElement;
    expect(homeDriftRunsOn.textContent).toContain("workstation-linux (~/agy-old)");
    // Mismatched machine-signed-in row must NOT name the agent's current sign-in as this chat's payer.
    const homeDriftPaysCollapsed = container.querySelector(
      '[data-coder-session-pays="agent:agy-home:acp:home-mismatch"]',
    ) as HTMLElement;
    expect(homeDriftPaysCollapsed.textContent).toBe("Won't run here");
    expect(homeDriftPaysCollapsed.textContent).not.toContain("d2@example.com");
    const homeDriftNotice = container.querySelector(
      '[data-coder-session-target-notice="agent:agy-home:acp:home-mismatch"]',
    ) as HTMLElement;
    expect(homeDriftNotice).not.toBeNull();
    expect(homeDriftNotice.textContent).toContain("~/agy-old");
    expect(homeDriftNotice.textContent).toContain("~/agy-d2");
    expect(homeDriftNotice.textContent).toContain("Open a new chat instead.");
    expect(
      homeDriftNotice.querySelector('[data-coder-session-new-chat="agent:agy-home:acp:home-mismatch"]'),
    ).toHaveAttribute("href", "/chat/agy-home");

    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:agy-home:acp:home-mismatch"]') as HTMLElement,
    );
    const homeDriftRow = container.querySelector(
      '[data-coder-session-row="agent:agy-home:acp:home-mismatch"]',
    ) as HTMLElement;
    const homeDriftWhyPays = container.querySelector(
      '[data-why-pays="agent:agy-home:acp:home-mismatch"]',
    ) as HTMLElement;
    expect(homeDriftWhyPays).not.toBeNull();
    expect(homeDriftWhyPays.textContent).toContain("this chat won't run here");
    expect(homeDriftWhyPays.textContent).toContain("A new chat uses Antigravity D2's current settings.");
    expect(homeDriftWhyPays.textContent).not.toContain("d2@example.com");
    expect(homeDriftWhyPays.textContent).not.toContain("~/agy-d2");
    expect(within(homeDriftRow).getAllByRole("link", { name: /Open a new chat/i })).toHaveLength(1);
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "routing.test").length,
      ).toBeGreaterThanOrEqual(4),
    );

    // 7. Windows own home (`storeId: "file"`) with absent `signInHome` -> NOT a mismatch.
    expect(
      container.querySelector('[data-coder-session-target-notice="agent:agy-win:acp:win-default-match"]'),
    ).toBeNull();

    // 8. Offline recorded computer matching coder -> NOT a mismatch; shows Offline in Why, no Open a new chat warning.
    expect(
      container.querySelector('[data-coder-session-target-notice="agent:agy-off:acp:offline-match"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-coder-session-target-warning="agent:agy-off:acp:offline-match"]'),
    ).toBeNull();
    fireEvent.click(
      container.querySelector('[data-coder-session-toggle="agent:agy-off:acp:offline-match"]') as HTMLElement,
    );
    const offlineWhere = container.querySelector(
      '[data-why-where="agent:agy-off:acp:offline-match"]',
    ) as HTMLElement;
    expect(offlineWhere.textContent).toContain("Offline");
    expect(offlineWhere.textContent).toContain("workstation-off is offline.");
    expect(offlineWhere.textContent).not.toContain("Open a new chat");
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([m]) => m === "routing.test").length,
      ).toBeGreaterThanOrEqual(5),
    );

    // 9. machineSignIn: null (unknown current home) never raises a false home mismatch for recorded or absent signInHome.
    expect(
      container.querySelector(
        '[data-coder-session-runs-on="agent:agy-unknown-signin:acp:null-signin-home"]',
      )?.textContent,
    ).toContain("workstation-linux (~/agy-d2)");
    expect(
      container.querySelector(
        '[data-coder-session-target-notice="agent:agy-unknown-signin:acp:null-signin-home"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-coder-session-target-warning="agent:agy-unknown-signin:acp:null-signin-home"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-coder-session-target-notice="agent:agy-unknown-signin:acp:null-signin-default"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-coder-session-target-warning="agent:agy-unknown-signin:acp:null-signin-default"]',
      ),
    ).toBeNull();

    // Zero viewport breakpoints inside [data-coders-table] even with mismatch notices and expanded Why panels.
    const table = container.querySelector("[data-coders-table]") as HTMLElement;
    const tableClasses = [...table.querySelectorAll("[class]")].flatMap((el) =>
      (el.getAttribute("class") ?? "").split(/\s+/),
    );
    expect(tableClasses.filter((cls) => /^(sm|md|lg|xl):/.test(cls))).toEqual([]);
  });

  describe("a running chat whose project can't be read", () => {
    const coder = OVERVIEW.coders[0]!;
    // As the page read it before the project became unreadable.
    const meta = {
      key: "agent:claude-coder:acp:run-1",
      projectId: "proj-b",
      projectName: "Project Beta",
      poolId: "team-b",
      poolAssignedBy: "inherited" as const,
      providerAccount: { profileId: "anthropic:work", source: "harness-pin" as const },
    };
    const sessionWith = (heldPoolId?: string) => ({
      sessionKey: meta.key,
      projectUnreadable: true,
      lastActivityAt: NOW,
      ...(heldPoolId ? { heldPoolId } : {}),
    });
    const known = { pools: POOLS as AccountPool[], poolsSupported: true };

    it("names no pool or account in its row, whatever was read of it before", () => {
      const payer = (heldPoolId?: string) =>
        resolveSessionPayerSummary({
          coder,
          session: sessionWith(heldPoolId),
          meta,
          projectById: new Map(OVERVIEW.projects.map((project) => [project.id, project])),
          ...known,
        });
      expect(payer()).toEqual({
        label: "Pool unavailable",
        poolId: null,
        poolName: null,
        unreadable: true,
        accountLabel: null,
      });
      expect(payer("team-b")).toMatchObject({ poolId: "team-b", poolName: "Team B Pool", unreadable: false });
    });

    it("names no pool under Why while its live reads haven't answered", () => {
      const why = (heldPoolId?: string) =>
        resolveWhyActivePool({ why: null, coder, session: sessionWith(heldPoolId), meta, ...known });
      expect(why()).toMatchObject({ poolId: null, poolName: "Pool unavailable", unreadable: true });
      expect(why().reasonLine).toContain("project couldn't be read");
      expect(why("team-b")).toMatchObject({ poolId: "team-b", poolName: "Team B Pool", unreadable: false });
    });

    it("shows none of its earlier project, pool or account on the page", async () => {
      state.gateway.request.mockImplementation(async (method: string) => {
        if (method === "pools.list") {
          return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
        }
        if (method === "sessions.list") return { ok: true, payload: { sessions: [meta] } };
        return { ok: false, error: { message: "store busy" } };
      });
      const overview = {
        ...OVERVIEW,
        coders: [{ ...coder, runningCount: 1, runningSessions: [sessionWith()] }],
      };
      const { container } = render(
        <MemoryRouter initialEntries={["/admin/harnesses"]}>
          <HarnessManagerSourceProvider
            value={makeSource({ getOverview: async () => ({ supported: true, data: overview }) })}
          >
            <AdminHarnesses />
          </HarnessManagerSourceProvider>
        </MemoryRouter>,
      );
      const find = (attribute: string) => container.querySelector(`[${attribute}="${meta.key}"]`);
      await waitFor(() => expect(find("data-coder-session-pays")?.textContent).toContain("Pool unavailable"));
      fireEvent.click(find("data-coder-session-toggle")!);
      await waitFor(() => expect(find("data-why-pays")?.textContent).toContain("Pool unavailable"));
      expect(find("data-why-stored-pool")).toBeNull();
      expect(find("data-why-account")).toBeNull();
      expect(find("data-coder-session-row")?.textContent).not.toMatch(/Team B Pool|Project Beta/);
    });
  });

  it("formats harness project-pool reasons without calling the project pool default", () => {
    const coder = {
      agentId: "claude-coder",
      name: "Claude Coder",
      harnessId: "claude",
      harnessName: "Claude Code",
      transportMode: "endpoint-routed" as const,
      machine: null,
      machineKind: "local" as const,
      machineOnline: true,
      mayChange: "folder" as const,
      projects: [],
      agentPoolId: null,
      runningCount: 0,
      runningSessions: [],
    };
    const why = {
      harnessEffective: {
        sessionKey: "agent:claude-coder:acp:1",
        harness: "claude",
        projectId: "proj-b",
        source: "project" as const,
        poolId: "team-b",
        poolName: "Team B Pool",
        unreadable: false,
      },
      poolContext: { activePool: null, sessionPool: null, projectPoolPolicy: null },
      route: null,
      routingSupported: true,
    };
    const unnamed = resolveWhyActivePool({
      why,
      coder,
      pools: [],
      poolsSupported: true,
    });
    expect(unnamed.reasonLine).toBe("Team B Pool is in force: this project's pool.");

    const named = resolveWhyActivePool({
      why,
      coder,
      sessionProject: { id: "proj-b", name: "Project Beta", defaultPoolId: null },
      pools: [],
      poolsSupported: true,
    });
    expect(named.reasonLine).toBe("Team B Pool is in force: Project Beta's pool.");
  });

  it.each([
    ["no pool is set for an ordinary agent", "agent", "default", "no chat, agent or project pool is set", false],
    ["the agent's own pool is the Default Pool", "agent", "agent", "this agent's own pool", false],
    ["the harness falls back to the Default Pool", "harness", "default", "Claude Code's harness default", false],
    ["a coder's own pool is the Default Pool and the route couldn't be read", "agent", null, "Robin's own pool", false],
    ["the agent may be an ordinary one and the route couldn't be read", "agent", null, undefined, true],
  ] as const)("says why the Default Pool is in force when %s", (_name, source, routingSource, reason, ordinary) => {
    const why = resolveWhyActivePool({
      why: {
        harnessEffective: {
          sessionKey: "agent:robin:acp:1",
          harness: "claude",
          projectId: null,
          source,
          poolId: "default",
          poolName: "Default Pool",
          unreadable: false,
        },
        poolContext: {
          activePool: routingSource && {
            id: "default",
            name: "Default Pool",
            source: routingSource,
            exists: true,
            payerSummary: null,
            inheritedFallback: null,
          },
          sessionPool: null,
          projectPoolPolicy: null,
        },
        route: null,
        routingSupported: true,
      },
      coder: { name: "Robin", harnessName: "Claude Code" },
      maybeOrdinaryAgent: ordinary,
      pools: [],
      poolsSupported: true,
    });
    expect(why.poolName).toBe("Default Pool");
    expect(why.poolReason).toBe(reason);
    expect(why.reasonLine).toBe(reason ? `Default Pool is in force: ${reason}.` : "Default Pool is in force.");
  });
});

describe("Admin > Harnesses > Coders: Why panel recorded model and session title precedence", () => {
  function okFrame(payload: unknown): ResponseFrame {
    return { type: "res", id: "req-ok", ok: true, payload };
  }

  function errFrame(message: string): ResponseFrame {
    return { type: "res", id: "req-err", ok: false, error: { code: "UNAVAILABLE", message } };
  }

  const typedPools: AccountPool[] = [
    {
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:main"],
      strategy: { kind: "inherit" },
      accountCount: 1,
    },
    {
      id: "team-b",
      name: "Team B Pool",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      accountCount: 1,
    },
  ];

  const longSessionTitle =
    "Investigate intermittent webhook retry failures across regional workers in the staging environment";

  const modelAndTitleOverview: HarnessesOverviewResponse = {
    now: NOW,
    projects: [
      { id: "proj-alpha", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null },
      { id: "proj-beta", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
    ],
    availableMachines: [
      { name: "workstation-linux", kind: "sidekick", online: true, nodeId: "node-linux" },
    ],
    coders: [
      {
        agentId: "claude-coder",
        name: "Wren",
        harnessId: "claude",
        harnessName: "Claude Code",
        transportMode: "endpoint-routed",
        machine: "workstation-linux",
        machineKind: "sidekick",
        machineOnline: true,
        mayChange: "anything",
        projects: [{ id: "proj-beta", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" }],
        agentPoolId: null,
        effectivePool: {
          poolId: "team-b",
          poolName: "Team B Pool",
          source: "project",
          unreadable: false,
          sourceProjectId: "proj-beta",
          sourceProjectName: "Project Beta",
        },
        seat: { running: 4, limit: 8 },
        runningCount: 3,
        runningSessions: [
          {
            sessionKey: "agent:claude-coder:acp:ep-recorded",
            label: "Fallback overview label",
            projectId: "proj-beta",
            lastActivityAt: NOW - 60_000,
          },
          {
            sessionKey: "agent:claude-coder:acp:ep-no-model",
            label: "Label only session",
            projectId: "proj-beta",
            lastActivityAt: NOW - 90_000,
          },
          {
            sessionKey: "agent:claude-coder:acp:key99z",
            projectId: "proj-beta",
            lastActivityAt: NOW - 120_000,
          },
        ],
      },
      {
        agentId: "agy-coder",
        name: "Antigravity Worker",
        harnessId: "antigravity",
        harnessName: "Antigravity CLI",
        transportMode: "machine-signed-in",
        machine: "workstation-linux",
        machineKind: "sidekick",
        machineOnline: true,
        mayChange: "folder",
        projects: [{ id: "proj-alpha", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null }],
        agentPoolId: null,
        machineSignIn: { storeId: "home:agy-worker", email: "worker@example.com", isolated: true },
        seat: { running: 4, limit: 8 },
        runningCount: 2,
        runningSessions: [
          {
            sessionKey: "agent:agy-coder:acp:agy-recorded",
            projectId: "proj-alpha",
            lastActivityAt: NOW - 30_000,
          },
          {
            sessionKey: "agent:agy-coder:acp:agy-no-model",
            projectId: "proj-alpha",
            lastActivityAt: NOW - 45_000,
          },
        ],
      },
    ],
  };

  it("orders session row names as title, then label, then key ending, with full title on hover", async () => {
    state.gateway.request.mockImplementation(async (method: string): Promise<ResponseFrame> => {
      if (method === "pools.list") {
        return okFrame({ defaultPoolId: "default", pools: typedPools, agentPools: {} });
      }
      if (method === "sessions.list") {
        return okFrame({
          sessions: [
            {
              key: "agent:claude-coder:acp:ep-recorded",
              title: longSessionTitle,
              label: "Stored label overridden by title",
              status: "running",
            },
            {
              key: "agent:claude-coder:acp:ep-no-model",
              label: "Label only session",
              status: "running",
            },
            {
              key: "agent:claude-coder:acp:key99z",
              status: "running",
            },
            {
              key: "agent:agy-coder:acp:agy-recorded",
              title: "Check fleet layout",
              status: "running",
            },
            {
              key: "agent:agy-coder:acp:agy-no-model",
              status: "running",
            },
          ],
        });
      }
      return errFrame(`unknown method: ${method}`);
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={makeSource({
            getOverview: async () => ({ supported: true, data: modelAndTitleOverview }),
          })}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    // Title and label both set -> shows title (wins over both overview label and stored label), with hover title.
    await screen.findByText(longSessionTitle);
    const epRecordedRow = container.querySelector('[data-coder-session-row="agent:claude-coder:acp:ep-recorded"]') as HTMLElement;
    const epRecordedLink = within(epRecordedRow).getByRole("link", { name: longSessionTitle });
    expect(epRecordedLink).toHaveAttribute("title", longSessionTitle);
    expect(epRecordedRow.textContent).not.toContain("Fallback overview label");
    expect(epRecordedRow.textContent).not.toContain("Stored label overridden by title");

    // Label only -> shows label, with hover title.
    const epNoModelRow = container.querySelector('[data-coder-session-row="agent:claude-coder:acp:ep-no-model"]') as HTMLElement;
    const epNoModelLink = within(epNoModelRow).getByRole("link", { name: "Label only session" });
    expect(epNoModelLink).toHaveAttribute("title", "Label only session");

    // Neither title nor label -> shows key ending, with hover title.
    const keyOnlyRow = container.querySelector('[data-coder-session-row="agent:claude-coder:acp:key99z"]') as HTMLElement;
    const keyOnlyLink = within(keyOnlyRow).getByRole("link", { name: "Session 99z" });
    expect(keyOnlyLink).toHaveAttribute("title", "Session 99z");
  });

  it("shows recorded session model without leaking today's routing answer across machine-signed-in, endpoint-routed, no-model, and divergent-routing sessions", async () => {
    const getEffectivePool = vi.fn(async ({ sessionKey }: { sessionKey: string }) => ({
      supported: true as const,
      data: {
        sessionKey,
        harness: "claude",
        projectId: "proj-beta",
        source: "project" as const,
        poolId: "team-b",
        poolName: "Team B Pool",
        unreadable: false,
      },
    }));

    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>): Promise<ResponseFrame> => {
      if (method === "pools.list") {
        return okFrame({ defaultPoolId: "default", pools: typedPools, agentPools: {} });
      }
      if (method === "sessions.list") {
        return okFrame({
          sessions: [
            {
              key: "agent:claude-coder:acp:ep-recorded",
              title: longSessionTitle,
              label: "Stored label overridden by title",
              status: "running",
              model: "claude-opus-5-5",
              modelProvider: "anthropic",
            },
            {
              key: "agent:claude-coder:acp:ep-no-model",
              label: "Label only session",
              status: "running",
            },
            {
              key: "agent:claude-coder:acp:key99z",
              status: "running",
              model: "claude-opus-5-5",
              modelProvider: "anthropic",
            },
            {
              key: "agent:agy-coder:acp:agy-recorded",
              title: "Check fleet layout",
              status: "running",
              model: "gemini-4-neon",
              modelProvider: "google-antigravity",
            },
            {
              key: "agent:agy-coder:acp:agy-no-model",
              status: "running",
            },
          ],
        });
      }
      if (method === "routing.test") {
        const ctx = (params?.context as { chatSessionKey?: string } | undefined) ?? {};
        if (ctx.chatSessionKey === "agent:claude-coder:acp:ep-recorded") {
          // Routing today answers a DIFFERENT model and a rule.
          return okFrame({
            route: {
              primary: { provider: "anthropic", model: "claude-opus-5-6" },
              source: "rule",
              matchedRuleId: "rule-beta",
              chosenBy: { by: "rule", ruleId: "rule-beta", when: [{ provider: "project", value: "proj-beta" }] },
            },
            activePool: {
              id: "team-b",
              name: "Team B Pool",
              source: "project",
              exists: true,
              payerSummary: "Team B",
            },
          });
        }
        if (ctx.chatSessionKey === "agent:claude-coder:acp:key99z") {
          // Routing today answers the SAME model with Default order: still must not claim Default order picked this running session.
          return okFrame({
            route: {
              primary: { provider: "anthropic", model: "claude-opus-5-5" },
              source: "default",
              chosenBy: { by: "default-order" },
            },
          });
        }
        // All other sessions (machine-signed-in and no-model): routing today answers Default order + claude-opus-5-6.
        return okFrame({
          route: {
            primary: { provider: "anthropic", model: "claude-opus-5-6" },
            source: "default",
            chosenBy: { by: "default-order" },
          },
        });
      }
      return errFrame(`unknown method: ${method}`);
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider
          value={makeSource({
            getOverview: async () => ({ supported: true, data: modelAndTitleOverview }),
            getEffectivePool,
          })}
        >
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Label only session");
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "sessions.list")).toHaveLength(1),
    );

    // 1. Endpoint-routed session where routing.test answers a DIFFERENT model and a rule.
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:ep-recorded"]') as HTMLElement);
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(1),
    );
    const epWhy = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:ep-recorded"]') as HTMLElement;
    expect(epWhy.textContent).toContain("Model & rules: anthropic/claude-opus-5-5 · Project: Project Beta");
    expect(epWhy.textContent).not.toContain("claude-opus-5-6");
    expect(epWhy.textContent).not.toContain("Rule:");
    expect(epWhy.textContent).not.toContain("Default order");
    expect(epWhy.querySelector('[data-why-link="routing"]')).toHaveAttribute("href", "/admin/routing");

    // 2. Endpoint-routed session where routing.test answers the SAME model with Default order: still no Default order claim.
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:key99z"]') as HTMLElement);
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(2),
    );
    const keyOnlyWhy = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:key99z"]') as HTMLElement;
    expect(keyOnlyWhy.textContent).toContain("Model & rules: anthropic/claude-opus-5-5 · Project: Project Beta");
    expect(keyOnlyWhy.textContent).not.toContain("Default order");
    expect(keyOnlyWhy.querySelector('[data-why-link="routing"]')).toHaveAttribute("href", "/admin/routing");

    // 3. Endpoint-routed session with NO recorded model: names no model even though routing.test answers claude-opus-5-6.
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:claude-coder:acp:ep-no-model"]') as HTMLElement);
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(3),
    );
    const epNoModelWhy = container.querySelector('[data-coder-session-why="agent:claude-coder:acp:ep-no-model"]') as HTMLElement;
    expect(epNoModelWhy.textContent).toContain("Model & rules: No model recorded · Follows Routing & Models · Project: Project Beta");
    expect(epNoModelWhy.textContent).not.toContain("claude-opus-5-6");
    expect(epNoModelWhy.textContent).not.toContain("Default order");
    expect(epNoModelWhy.querySelector('[data-why-link="routing"]')).toHaveAttribute("href", "/admin/routing");

    // 4. Machine-signed-in session with recorded model: shows recorded model + Computer sign-in, never routing.test's model or Default order.
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:agy-coder:acp:agy-recorded"]') as HTMLElement);
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(4),
    );
    const agyWhy = container.querySelector('[data-coder-session-why="agent:agy-coder:acp:agy-recorded"]') as HTMLElement;
    expect(agyWhy.textContent).toContain("Model & rules: google-antigravity/gemini-4-neon · Computer sign-in · Project: Project Alpha");
    expect(agyWhy.textContent).not.toContain("claude-opus-5-6");
    expect(agyWhy.textContent).not.toContain("Default order");
    expect(agyWhy.textContent).not.toContain("Follows Routing & Models");
    expect(agyWhy.querySelector('[data-why-link="routing"]')).toHaveAttribute("href", "/admin/routing");

    // 5. Machine-signed-in session with NO recorded model: names no model, never Default order or Follows Routing & Models.
    fireEvent.click(container.querySelector('[data-coder-session-toggle="agent:agy-coder:acp:agy-no-model"]') as HTMLElement);
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.test")).toHaveLength(5),
    );
    const agyNoModelWhy = container.querySelector('[data-coder-session-why="agent:agy-coder:acp:agy-no-model"]') as HTMLElement;
    expect(agyNoModelWhy.textContent).toContain("Model & rules: No model recorded · Computer sign-in · Project: Project Alpha");
    expect(agyNoModelWhy.textContent).not.toContain("claude-opus-5-6");
    expect(agyNoModelWhy.textContent).not.toContain("Default order");
    expect(agyNoModelWhy.textContent).not.toContain("Follows Routing & Models");
    expect(agyNoModelWhy.querySelector('[data-why-link="routing"]')).toHaveAttribute("href", "/admin/routing");
  });
});
