/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    toast: { success: vi.fn(), error: vi.fn() },
    providerAccounts: {
      byProvider: {},
      byProfile: {
        "anthropic:via:cliproxy:a2": {
          provider: "anthropic",
          profileId: "anthropic:via:cliproxy:a2",
          customName: "G1 Claude A2",
          profileSource: "oauth" as const,
          fetchedAt: 1,
        },
      },
    },
    selectedProject: null as { id: string; name: string; defaultPoolId?: string; allowedPools?: string[] } | null,
    projects: [] as Array<{ id: string; name: string }>,
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: state.providerAccounts, loading: false, refetch: vi.fn() }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProjectOptional: () =>
    state.selectedProject || state.projects.length > 0
      ? { selectedProject: state.selectedProject, projects: state.projects }
      : null,
}));

import { forgetHarnessPools } from "@/gateway/harnessPool";
import type { AgentHarness } from "@/lib/harness-agents";
import { HarnessAgentPoolRow } from "@/pages/agents/harness/HarnessAgentPoolRow";

const CLAUDE_HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: "workstation-1-wsl",
  mayChange: "anything",
  reach: "computer",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
  routingProfile: null,
  builtInRoutingProfile: "claude-code",
};

const POOLS = [
  {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:via:cliproxy:a7"],
    strategy: { kind: "inherit" },
    accountCount: 1,
    readyCount: 1,
    payerSummary: "Default Pool (1p)",
  },
  {
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:default", "anthropic:via:cliproxy:a2"],
    strategy: { kind: "inherit" },
    accountCount: 2,
    readyCount: 2,
    payerSummary: "G1 (g1)",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    isDefault: false,
    accountOrder: ["anthropic:cc"],
    strategy: { kind: "inherit" },
    accountCount: 1,
    readyCount: 1,
    payerSummary: "Claude Code (claude-code)",
  },
];

type ProjectPolicyMock = {
  projectName: string;
  defaultPoolId?: string | null;
  allowedPools: string[];
  effectiveAllowedPools: string[];
};

let world: {
  agentPools: Record<string, string>;
  /** Every project the agent's chats are in or can be filed in; `memberOf`: those it is a member of (all, unless said). */
  projectIds: string[];
  memberOf?: string[];
  policies: Record<string, ProjectPolicyMock>;
  lastTurnProfileId: string | null;
  harnessView: Record<string, unknown>;
};

function calls(method: string) {
  return state.request.mock.calls.filter(([name]) => name === method);
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetHarnessPools();
  state.selectedProject = null;
  state.projects = [];
  world = {
    agentPools: {},
    projectIds: ["local-one"],
    policies: {
      "local-one": { projectName: "Example Org", allowedPools: ["g1"], effectiveAllowedPools: ["g1"] },
    },
    lastTurnProfileId: "anthropic:via:cliproxy:a2",
    harnessView: { harness: "claude", poolId: "default", poolName: "Default Pool", accounts: [] },
  };
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "pools.list") {
      return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: world.agentPools } };
    }
    if (method === "harnesses.pool.get") {
      return { ok: true, payload: world.harnessView };
    }
    if (method === "sessions.list") {
      return {
        ok: true,
        payload: {
          sessions: world.lastTurnProfileId
            ? [{ key: "agent:claude-g1:acp:1", providerAccount: { profileId: world.lastTurnProfileId, source: "harness-pin" } }]
            : [],
        },
      };
    }
    if (method === "project.membership.get") {
      return { ok: true, payload: { projectIds: world.memberOf ?? world.projectIds } };
    }
    if (method === "project.chatProjects.get") {
      return { ok: true, payload: { projectIds: world.projectIds } };
    }
    if (method === "routing.test") {
      const projectId = (params?.context as { projectId?: string } | undefined)?.projectId ?? "local-one";
      const policy = world.policies[projectId];
      return {
        ok: true,
        payload: {
          route: {},
          projectPoolPolicy: policy
            ? {
                projectId,
                projectName: policy.projectName,
                defaultPoolId: policy.defaultPoolId ?? null,
                allowedPools: policy.allowedPools,
                effectiveAllowedPools: policy.effectiveAllowedPools,
              }
            : null,
        },
      };
    }
    if (method === "pools.assignAgent") {
      const poolId = params?.poolId as string | null;
      if (poolId) {
        world.agentPools[String(params?.agentId)] = poolId;
      } else {
        delete world.agentPools[String(params?.agentId)];
      }
      return { ok: true, payload: { ok: true } };
    }
    return { ok: false, error: { message: `unexpected method: ${method}` } };
  });
});

afterEach(cleanup);

async function pickPool(container: HTMLElement, poolId: string) {
  await waitFor(() => expect(container.querySelector("[data-harness-agent-pool-select]")).toBeTruthy());
  fireEvent.click(container.querySelector("[data-harness-agent-pool-select]")!);
  const option = await waitFor(() => {
    const found = document.querySelector(`[data-pool-option="${poolId}"]`);
    expect(found).toBeTruthy();
    return found as HTMLElement;
  });
  fireEvent.click(option);
}

describe("HarnessAgentPoolRow (editable per-agent pool + last-turn account)", () => {
  it("shows inherited harness pool, links to Admin > Harnesses, and shows the account that served the last turn", async () => {
    render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );

    const lastAccount = await screen.findByText(/Last turn: G1 Claude A2 \(anthropic:via:cliproxy:a2\)/);
    expect(lastAccount).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Claude Code's pool/i }).getAttribute("href")).toBe("/admin/harnesses/claude");
    expect(calls("sessions.list")).toEqual([["sessions.list", { agentId: "claude-g1", limit: 1 }]]);
  });

  it("shows an empty last-turn label when no sessions have run yet", async () => {
    world.lastTurnProfileId = null;
    render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-fresh" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Last turn: none yet")).toBeInTheDocument();
  });

  it("saves immediately via pools.assignAgent when every project allows the chosen pool", async () => {
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );

    await pickPool(container, "g1");
    await waitFor(() =>
      expect(calls("pools.assignAgent")).toEqual([["pools.assignAgent", { agentId: "claude-g1", poolId: "g1" }]]),
    );
    expect(document.querySelector("[data-cross-payer-dialog]")).toBeNull();
  });

  it("opens the cross-payer confirmation dialog when choosing a pool outside the project's allowedPools", async () => {
    world.agentPools = { "claude-g1": "g1" };
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );

    await pickPool(container, "default");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use Default Pool for this agent?");
    expect(dialog.textContent).toContain(
      "Example Org doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(dialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("G1");
    expect(dialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "This agent's chats without a pool of their own, in projects that allow this pool or have no pool settings. Helpers they start can use it too.",
    );
    expect(calls("pools.assignAgent")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Use Default Pool" }));
    await waitFor(() =>
      expect(calls("pools.assignAgent")).toEqual([["pools.assignAgent", { agentId: "claude-g1", poolId: "default" }]]),
    );
  });

  it("asks about a project the agent's chats are filed in though it isn't a member of it", async () => {
    world.memberOf = ["local-one"];
    world.projectIds = ["local-one", "p2"];
    world.policies.p2 = { projectName: "Studio", allowedPools: ["default"], effectiveAllowedPools: ["default"] };
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );

    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "Studio doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(dialog.textContent).not.toContain("Example Org");
    expect(calls("pools.assignAgent")).toEqual([]);
  });

  it("explains projects with settings and projects without settings together in the harness dialog", async () => {
    world.projectIds = ["p1", "p2"];
    world.policies = {
      p1: { projectName: "Example Org", allowedPools: ["default"], effectiveAllowedPools: ["default"] },
      p2: { projectName: "Studio", allowedPools: [], effectiveAllowedPools: ["default"] },
    };
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );

    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "Example Org doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(dialog.textContent).toContain(
      "In Studio, which has no pool settings, this pool's accounts run and pay for this agent's chats.",
    );
    expect(dialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
  });

  it("refuses without saving or opening a dialog when a project's pool settings cannot be read, using stand-alone words", async () => {
    state.projects = [
      { id: "p1", name: "Example Org" },
      { id: "p2", name: "Studio" },
    ];
    world.projectIds = ["p1", "p2"];
    world.policies = {
      p1: { projectName: "Example Org", allowedPools: ["g1"], effectiveAllowedPools: ["g1"] },
    };
    const r1 = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await pickPool(r1.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read Studio's pool settings, so nothing was saved. Try again.",
    );
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    cleanup();

    state.toast.error.mockClear();
    state.projects = [{ id: "p1", name: "Example Org" }];
    world.projectIds = ["p1", "proj-unknown-99"];
    world.policies = {
      p1: { projectName: "Example Org", allowedPools: ["g1"], effectiveAllowedPools: ["g1"] },
    };
    const r2 = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await pickPool(r2.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read a project's pool settings, so nothing was saved. Try again.",
    );
    expect(String(state.toast.error.mock.calls[0][0])).not.toContain("proj-unknown-99");
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("names the project's default pool, else first saved allowed pool, else harness pool on Inherit, and shows the updated help line with link", async () => {
    state.selectedProject = { id: "p1", name: "Example Org", defaultPoolId: "g1", allowedPools: ["claude-code", "g1"] };
    const { container, rerender } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain("G1"));
    // The harness's pool is named once its settings are read.
    await screen.findByRole("link", { name: "Claude Code's pool (Default Pool)" });
    expect(container.textContent).toContain(
      "Used when a chat has no pool of its own, in projects that allow this pool or have no pool settings. Otherwise chats follow the project's pool. If the project has none, chats on a coding harness use Claude Code's pool (Default Pool), and chats on Arc use Default Pool.",
    );
    expect(screen.getByRole("link", { name: "Claude Code's pool (Default Pool)" }).getAttribute("href")).toBe(
      "/admin/harnesses/claude",
    );

    // Allowed pools list without default: saved order (claude-code before g1) wins over POOLS order.
    state.selectedProject = { id: "p1", name: "Example Org", allowedPools: ["claude-code", "g1"] };
    rerender(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain("Claude Code"),
    );

    // Deleted pool stays shown as its id.
    state.selectedProject = { id: "p1", name: "Example Org", allowedPools: ["gone-pool"] };
    rerender(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain("gone-pool"),
    );

    // No project pool settings falls back to the harness pool.
    state.selectedProject = { id: "p1", name: "Example Org" };
    rerender(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain("Default Pool"),
    );
  });

  it.each([
    ["damaged", { state: "damaged", resetKeeps: "nothing" }, "Saved settings are damaged", "Claude Code's saved settings are damaged.", "Choose a pool and reset"],
    ["only its pool damaged", { state: "damaged", resetKeeps: "rest" }, "Saved pool is damaged", "Claude Code's saved pool is damaged.", "Choose a pool and reset"],
    ["unreadable", { state: "unavailable" }, "Settings couldn't be read", "Couldn't read Claude Code's settings.", "Open its settings to try again"],
  ])("names no pool for the harness while its saved settings are %s, and says what to do", async (_name, storedSettings, label, title, action) => {
    world.harnessView = { harness: "claude", transportMode: "endpoint-routed", storedSettings };
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="shop-coder" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    const line = await waitFor(() => {
      const found = container.querySelector<HTMLElement>("[data-harness-agent-pool-fault]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(line.textContent).toContain(title);
    expect(line.textContent).toMatch(/chats of agents set up on Claude Code won't run on a coding harness/i);
    expect(screen.getByRole("link", { name: action })).toHaveAttribute("href", "/admin/harnesses/claude");
    expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain(label);
    // Only for chats on Arc: the harness's own pool isn't guessed.
    expect(container.textContent).toContain("and chats on Arc use Default Pool.");
    expect(container.textContent?.match(/Default Pool/g)).toHaveLength(1);
  });

  it("names no pool for the harness until its settings are read", async () => {
    world.lastTurnProfileId = null;
    const answer = state.request.getMockImplementation()!;
    state.request.mockImplementation((method: string, params?: Record<string, unknown>) =>
      method === "harnesses.pool.get" ? new Promise(() => {}) : answer(method, params),
    );
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="shop-coder" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await screen.findByText("Last turn: none yet");
    expect(screen.getByRole("link", { name: "Claude Code's pool" })).toBeInTheDocument();
    // What pays on Arc is known all the same.
    expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain(
      "Claude Code's pool, or Default Pool on Arc",
    );
    expect(container.textContent).not.toContain("Claude Code's pool (Default Pool)");
  });

  it("names both payers where the harness has a pool of its own, and says so once the agent's pool is cleared", async () => {
    world.harnessView = { harness: "claude", poolId: "claude-code", poolName: "Claude Code", accounts: [] };
    world.agentPools = { "claude-g1": "g1" };
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="claude-g1" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: "Claude Code's pool (Claude Code)" });
    expect(container.textContent).toContain(
      "If the project has none, chats on a coding harness use Claude Code's pool (Claude Code), and chats on Arc use Default Pool.",
    );
    fireEvent.click(container.querySelector("[data-harness-agent-pool-select]")!);
    const inherit = await screen.findByRole("option", { name: /Inherit/ });
    expect(inherit.textContent).toContain("Claude Code's pool, or Default Pool on Arc");
    fireEvent.click(inherit);
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith("This agent no longer has a pool of its own."),
    );
  });

  it("says Pool unavailable and names no Default Pool for the harness when poolUnreadable is true", async () => {
    world.harnessView = {
      harness: "claude",
      transportMode: "endpoint-routed",
      storedSettings: { state: "ok" },
      poolUnreadable: true,
    };
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="shop-coder" harness={CLAUDE_HARNESS} />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(container.querySelector("[data-harness-agent-pool-select]")?.textContent).toContain("Pool unavailable"),
    );
    expect(screen.getByRole("link", { name: "Claude Code's pool" })).toBeInTheDocument();
    expect(container.textContent).not.toContain("Claude Code's pool (Default Pool)");
    expect(container.textContent).toContain("and chats on Arc use Default Pool.");
    expect(container.textContent?.match(/Default Pool/g)).toHaveLength(1);
    expect(container.querySelector("[data-harness-agent-pool]")?.getAttribute("data-harness-agent-pool")).toBe("");
  });

  it("hides completely for machine-signed-in harnesses (ownSignIn)", () => {
    const { container } = render(
      <MemoryRouter>
        <HarnessAgentPoolRow agentId="agy-pc" harness={{ ...CLAUDE_HARNESS, id: "antigravity", ownSignIn: true }} />
      </MemoryRouter>,
    );
    expect(container.firstChild).toBeNull();
  });
});
