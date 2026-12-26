/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DEFAULT_PROJECT = "00000000-0000-0000-0000-000000000000";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    toast: { success: vi.fn(), error: vi.fn() },
    selectedProject: null as { id: string; name: string; defaultPoolId?: string; allowedPools?: string[] } | null,
    projects: [] as Array<{ id: string; name: string }>,
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProjectOptional: () =>
    state.selectedProject || state.projects.length > 0
      ? { selectedProject: state.selectedProject, projects: state.projects }
      : null,
}));

import { AgentAccountPoolRow } from "@/components/pools/AgentAccountPoolRow";
import { PoolPayerFacts } from "@/components/pools/PoolPayerFacts";
import { usePoolPick } from "@/components/pools/usePoolPick";
import type { AccountPool } from "@/gateway/accountPools";

// The pools of mai, by name. A project's policy is what routing.test says it is: the runtime's own rule.
const POOLS: AccountPool[] = [
  { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["a:1"], strategy: { kind: "inherit" }, accountCount: 19, readyCount: 19, payerSummary: "Default Pool (instance default accounts)" },
  { id: "g1", name: "G1", isDefault: false, accountOrder: ["anthropic:g1"], strategy: { kind: "inherit" }, accountCount: 1, readyCount: 1, payerSummary: "G1 (g1)" },
  { id: "claude-code", name: "Claude Code", isDefault: false, accountOrder: ["x:1"], strategy: { kind: "inherit" }, accountCount: 5, readyCount: 5, payerSummary: "Claude Code (claude-code)" },
];

type Policy = {
  projectName: string;
  defaultPoolId?: string | null;
  allowedPools?: string[];
  effectiveAllowedPools: string[];
};

/**
 * The test's world: which projects the agent's chats are in or can be filed in, which of them it is a member of (all,
 * unless said), and what each project's policy says.
 */
let world: {
  agentPools?: Record<string, string>;
  projectIds: string[];
  memberOf?: string[];
  policies: Record<string, Policy>;
  chatProjectsFail?: boolean;
};

function policyPayload(projectId: string) {
  const policy = world.policies[projectId];
  return {
    route: {},
    projectPoolPolicy: policy
      ? {
          projectId,
          projectName: policy.projectName,
          defaultPoolId: policy.defaultPoolId ?? null,
          allowedPools: policy.allowedPools ?? [],
          effectiveAllowedPools: policy.effectiveAllowedPools,
        }
      : null,
  };
}

function calls(method: string) {
  return state.request.mock.calls.filter(([name]) => name === method);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.selectedProject = null;
  state.projects = [];
  world = {
    agentPools: {},
    projectIds: ["p1"],
    policies: {
      p1: { projectName: "Example Org", allowedPools: ["default"], effectiveAllowedPools: ["default"] },
    },
  };
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "pools.list") {
      return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: world.agentPools ?? {} } };
    }
    if (method === "project.membership.get") {
      return { ok: true, payload: { projectIds: world.memberOf ?? world.projectIds } };
    }
    if (method === "project.chatProjects.get") {
      return world.chatProjectsFail
        ? { ok: false, error: { message: "sessions store unavailable" } }
        : { ok: true, payload: { projectIds: world.projectIds } };
    }
    if (method === "routing.test") {
      const projectId = (params?.context as { projectId?: string } | undefined)?.projectId ?? "";
      return { ok: true, payload: policyPayload(projectId) };
    }
    if (method === "pools.assignAgent") return { ok: true, payload: { ok: true } };
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
});
afterEach(cleanup);

async function pickPool(container: HTMLElement, poolId: string) {
  await waitFor(() => expect(container.querySelector("[data-agent-pool-select]")).toBeTruthy());
  fireEvent.click(container.querySelector("[data-agent-pool-select]")!);
  const option = await waitFor(() => {
    const found = document.querySelector(`[data-pool-option="${poolId}"]`);
    expect(found).toBeTruthy();
    return found as HTMLElement;
  });
  fireEvent.click(option);
}

function renderRow() {
  return render(
    <MemoryRouter>
      <AgentAccountPoolRow agentId="main" />
    </MemoryRouter>,
  );
}

describe("Agent > Settings > Models, the agent's default pool", () => {
  it("asks before a pool outside the allowed pools of a project with pool settings", async () => {
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 for this agent?");
    expect(dialog.textContent).toContain(
      "Example Org doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(dialog.textContent).not.toContain("Switching pools changes whose accounts run and pay");
    expect(dialog.querySelector('[data-pool-fact="payer"]')?.textContent).toBe("G1 (g1)");
    expect(dialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    expect(dialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "This agent's chats without a pool of their own, in projects that allow this pool or have no pool settings. Helpers they start can use it too.",
    );
    // It asked the runtime about the project, as this agent, and wrote nothing.
    expect(calls("routing.test")).toEqual([["routing.test", { context: { agentId: "main", projectId: "p1" } }]]);
    expect(calls("pools.assignAgent")).toEqual([]);
  });

  it("changes nothing on Cancel, and writes the pick on Use", async () => {
    const { container } = renderRow();
    await pickPool(container, "g1");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("pools.assignAgent")).toEqual([]);

    await pickPool(container, "g1");
    fireEvent.click(await screen.findByRole("button", { name: "Use G1" }));
    await waitFor(() => expect(calls("pools.assignAgent")).toEqual([["pools.assignAgent", { agentId: "main", poolId: "g1" }]]));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("names every project with pool settings that leaves the pool out, and only those", async () => {
    world = {
      projectIds: ["p1", "p2", "p3"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["default"], effectiveAllowedPools: ["default"] },
        p2: { projectName: "Studio", allowedPools: ["default", "claude-code"], effectiveAllowedPools: ["default", "claude-code"] },
        p3: { projectName: "Client X", allowedPools: ["default", "g1"], effectiveAllowedPools: ["default", "g1"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 for this agent?");
    expect(dialog.textContent).toContain(
      "Example Org and Studio don't allow this pool, so this agent's chats there use each project's own pool.",
    );
    expect(dialog.textContent).not.toContain("Client X");
    const allows = dialog.querySelector('[data-pool-fact="allows"]')!;
    expect(allows.textContent).toContain("Example Org: Default Pool");
    expect(allows.textContent).toContain("Studio: Default Pool, Claude Code");
  });

  it("explains projects with no pool settings and omits Project allows when none have settings", async () => {
    world = {
      projectIds: ["p1", "p2"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: [], effectiveAllowedPools: ["default"] },
        p2: { projectName: "Studio", allowedPools: [], effectiveAllowedPools: ["default"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 for this agent?");
    expect(dialog.textContent).toContain(
      "In Example Org and Studio, which have no pool settings, this pool's accounts run and pay for this agent's chats.",
    );
    expect(dialog.querySelector('[data-pool-fact="allows"]')).toBeNull();
    expect(dialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "This agent's chats without a pool of their own, in projects that allow this pool or have no pool settings. Helpers they start can use it too.",
    );
  });

  it("shows both sentences in order and lists only projects with settings in Project allows when both kinds are present", async () => {
    world = {
      projectIds: ["p1", "p2"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["default", "claude-code"], effectiveAllowedPools: ["default", "claude-code"] },
        p2: { projectName: "Studio", allowedPools: [], effectiveAllowedPools: ["default"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    const text = dialog.textContent ?? "";
    const withSettingsSentence =
      "Example Org doesn't allow this pool, so this agent's chats there use the project's pool.";
    const withoutSettingsSentence =
      "In Studio, which has no pool settings, this pool's accounts run and pay for this agent's chats.";
    expect(text).toContain(withSettingsSentence);
    expect(text).toContain(withoutSettingsSentence);
    expect(text.indexOf(withSettingsSentence)).toBeLessThan(text.indexOf(withoutSettingsSentence));
    const allows = dialog.querySelector('[data-pool-fact="allows"]')!;
    expect(allows.textContent).toBe("Default Pool, Claude Code");
    expect(allows.textContent).not.toContain("Studio");
  });

  it("does not say chats stay when moving an agent from an allowed pool to a disallowed pool", async () => {
    world = {
      agentPools: { main: "claude-code" },
      projectIds: ["p1"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["default", "claude-code"], effectiveAllowedPools: ["default", "claude-code"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "Example Org doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(dialog.textContent?.toLowerCase()).not.toContain("stay");
  });

  it("explains when the picked pool is a project's own default pool outside its allowed list (single, multiple, mixed, and uppercase default)", async () => {
    // 1. Single project whose defaultPoolId is the picked pool but not in allowedPools.
    world = {
      projectIds: ["p1"],
      policies: {
        p1: {
          projectName: "Example Org",
          defaultPoolId: "g1",
          allowedPools: ["default"],
          effectiveAllowedPools: ["default"],
        },
      },
    };
    const r1 = renderRow();
    await pickPool(r1.container, "g1");
    const d1 = await screen.findByRole("alertdialog");
    expect(d1.textContent).toContain(
      "Example Org doesn't list this pool as allowed, but it's the project's own pool, so this pool's accounts run and pay for this agent's chats there.",
    );
    expect(d1.textContent).not.toContain("doesn't allow this pool");
    expect(d1.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    cleanup();

    // 2. Multiple such projects.
    world = {
      projectIds: ["p1", "p2"],
      policies: {
        p1: {
          projectName: "Example Org",
          defaultPoolId: "g1",
          allowedPools: ["default"],
          effectiveAllowedPools: ["default"],
        },
        p2: {
          projectName: "Studio",
          defaultPoolId: "g1",
          allowedPools: ["claude-code"],
          effectiveAllowedPools: ["claude-code"],
        },
      },
    };
    const r2 = renderRow();
    await pickPool(r2.container, "g1");
    const d2 = await screen.findByRole("alertdialog");
    expect(d2.textContent).toContain(
      "Example Org and Studio don't list this pool as allowed, but it's each project's own pool, so this pool's accounts run and pay for this agent's chats there.",
    );
    expect(d2.textContent).not.toContain("don't allow this pool");
    const allows2 = d2.querySelector('[data-pool-fact="allows"]')!;
    expect(allows2.textContent).toContain("Example Org: Default Pool");
    expect(allows2.textContent).toContain("Studio: Claude Code");
    cleanup();

    // 3. Mixed: disallowed project, project whose own default is the picked pool, and project with no pool settings.
    world = {
      projectIds: ["p1", "p2", "p3"],
      policies: {
        p1: {
          projectName: "Alpha",
          allowedPools: ["default"],
          effectiveAllowedPools: ["default"],
        },
        p2: {
          projectName: "Beta",
          defaultPoolId: "g1",
          allowedPools: ["claude-code"],
          effectiveAllowedPools: ["claude-code"],
        },
        p3: {
          projectName: "Gamma",
          allowedPools: [],
          effectiveAllowedPools: ["default"],
        },
      },
    };
    const r3 = renderRow();
    await pickPool(r3.container, "g1");
    const d3 = await screen.findByRole("alertdialog");
    const text3 = d3.textContent ?? "";
    const disallowedSentence =
      "Alpha doesn't allow this pool, so this agent's chats there use the project's pool.";
    const ownDefaultSentence =
      "Beta doesn't list this pool as allowed, but it's the project's own pool, so this pool's accounts run and pay for this agent's chats there.";
    const noSettingsSentence =
      "In Gamma, which has no pool settings, this pool's accounts run and pay for this agent's chats.";
    expect(text3).toContain(disallowedSentence);
    expect(text3).toContain(ownDefaultSentence);
    expect(text3).toContain(noSettingsSentence);
    expect(text3.indexOf(disallowedSentence)).toBeLessThan(text3.indexOf(ownDefaultSentence));
    expect(text3.indexOf(ownDefaultSentence)).toBeLessThan(text3.indexOf(noSettingsSentence));
    const allows3 = d3.querySelector('[data-pool-fact="allows"]')!;
    expect(allows3.textContent).toContain("Alpha: Default Pool");
    expect(allows3.textContent).toContain("Beta: Claude Code");
    expect(allows3.textContent).not.toContain("Gamma");
    cleanup();

    // 4. Case-insensitive + trimmed match when defaultPoolId is saved as "G1".
    world = {
      projectIds: ["p1"],
      policies: {
        p1: {
          projectName: "Example Org",
          defaultPoolId: " G1 ",
          allowedPools: ["default"],
          effectiveAllowedPools: ["default"],
        },
      },
    };
    const r4 = renderRow();
    await pickPool(r4.container, "g1");
    const d4 = await screen.findByRole("alertdialog");
    expect(d4.textContent).toContain(
      "Example Org doesn't list this pool as allowed, but it's the project's own pool, so this pool's accounts run and pay for this agent's chats there.",
    );
  });

  it("asks about a project the agent's chats are filed in though it isn't a member of it", async () => {
    world = {
      memberOf: ["p1"],
      projectIds: ["p1", "p2"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["g1"], effectiveAllowedPools: ["g1"] },
        p2: { projectName: "Studio", allowedPools: ["claude-code"], effectiveAllowedPools: ["claude-code"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "Studio doesn't allow this pool, so this agent's chats there use the project's pool.",
    );
    expect(dialog.textContent).not.toContain("Example Org");
    expect(calls("project.chatProjects.get")).toEqual([["project.chatProjects.get", { agentId: "main" }]]);
    expect(calls("pools.assignAgent")).toEqual([]);
  });

  it("saves at once when every project of the agent allows the pool", async () => {
    world = {
      projectIds: ["p1", "p2"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["default", "claude-code"], effectiveAllowedPools: ["default", "claude-code"] },
        p2: { projectName: "Studio", allowedPools: ["claude-code"], effectiveAllowedPools: ["claude-code"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "claude-code");
    await waitFor(() =>
      expect(calls("pools.assignAgent")).toEqual([["pools.assignAgent", { agentId: "main", poolId: "claude-code" }]]),
    );
    expect(document.querySelector("[data-cross-payer-dialog]")).toBeNull();
  });

  it("reads an agent in no project as working in the Default Project", async () => {
    world = {
      projectIds: [DEFAULT_PROJECT],
      policies: { [DEFAULT_PROJECT]: { projectName: "Default Project", allowedPools: [], effectiveAllowedPools: ["default"] } },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 for this agent?");
    expect(dialog.textContent).toContain(
      "In Default Project, which has no pool settings, this pool's accounts run and pay for this agent's chats.",
    );
    expect(dialog.querySelector('[data-pool-fact="allows"]')).toBeNull();
    expect(calls("routing.test")).toEqual([["routing.test", { context: { agentId: "main", projectId: DEFAULT_PROJECT } }]]);
  });

  it("names the project's default pool, else first saved allowed pool, else Default Pool on Inherit, and updates help wording", async () => {
    state.selectedProject = { id: "p1", name: "Example Org", defaultPoolId: "g1", allowedPools: ["claude-code", "g1"] };
    const { container, rerender } = renderRow();
    await waitFor(() => expect(container.querySelector("[data-agent-pool-select]")?.textContent).toContain("G1"));
    expect(container.textContent).toContain(
      "Used when a chat has no pool of its own, in projects that allow this pool or have no pool settings.",
    );

    // Allowed pools list with no default: saved order (claude-code first) wins over POOLS display order (g1 before claude-code).
    state.selectedProject = { id: "p1", name: "Example Org", allowedPools: ["claude-code", "g1"] };
    rerender(
      <MemoryRouter>
        <AgentAccountPoolRow agentId="main" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector("[data-agent-pool-select]")?.textContent).toContain("Claude Code"));

    // Deleted pool id stays shown as its id rather than falling back to Default Pool.
    state.selectedProject = { id: "p1", name: "Example Org", allowedPools: ["deleted-pool"] };
    rerender(
      <MemoryRouter>
        <AgentAccountPoolRow agentId="main" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector("[data-agent-pool-select]")?.textContent).toContain("deleted-pool"));

    // No pool settings falls back to Default Pool.
    state.selectedProject = { id: "p1", name: "Example Org" };
    rerender(
      <MemoryRouter>
        <AgentAccountPoolRow agentId="main" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector("[data-agent-pool-select]")?.textContent).toContain("Default Pool"));
  });

  it("keeps the chat's own cross-payer dialog and PoolPayerFacts unchanged", async () => {
    function ChatPickHarness() {
      const { pick, dialog } = usePoolPick({
        chatKey: null,
        readNow: null,
        pools: POOLS,
        value: null,
        context: {
          activePool: null,
          sessionPool: null,
          projectPoolPolicy: {
            projectId: "p1",
            projectName: "Example Org",
            defaultPoolId: null,
            allowedPools: ["default"],
            effectiveAllowedPools: ["default"],
          },
        },
        coversChildren: true,
        apply: async () => true,
      });
      return (
        <>
          <button type="button" onClick={() => pick("g1")}>
            Pick chat pool
          </button>
          {dialog}
          <PoolPayerFacts
            poolName="G1"
            payerSummary="G1 (g1)"
            projectAllows={["Default Pool"]}
            appliesTo="This chat and helpers it starts"
          />
        </>
      );
    }

    const { container } = render(<ChatPickHarness />);
    expect(container.querySelector('[data-pool-payer-facts] [data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    fireEvent.click(screen.getByRole("button", { name: "Pick chat pool" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 outside Example Org's allowed pools?");
    expect(dialog.textContent).toContain("Switching pools changes whose accounts run and pay for turns in this scope.");
    expect(dialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe("This chat and helpers it starts");
  });

  it("does not ask to clear the agent's pool: that adds no payer beyond what each project says", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: { main: "g1" } } };
      if (method === "pools.assignAgent") return { ok: true, payload: { ok: true } };
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });
    const { container } = renderRow();
    await pickPool(container, "inherit");
    await waitFor(() => expect(calls("pools.assignAgent")).toEqual([["pools.assignAgent", { agentId: "main", poolId: null }]]));
    expect(calls("project.chatProjects.get")).toEqual([]);
    expect(calls("routing.test")).toEqual([]);
    expect(state.toast.success).toHaveBeenCalledWith("This agent no longer has a pool of its own.");
  });

  it("refuses without saving or opening a dialog when any project's pool settings cannot be read, using stand-alone words", async () => {
    // 1. One unreadable project (known name from loaded projects) beside one that allows the pool.
    state.projects = [
      { id: "p1", name: "Example Org" },
      { id: "p2", name: "Studio" },
    ];
    world = {
      projectIds: ["p1", "p2"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["g1"], effectiveAllowedPools: ["g1"] },
        // p2 omits projectPoolPolicy -> unreadable
      },
    };
    const r1 = renderRow();
    await pickPool(r1.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read Studio's pool settings, so nothing was saved. Try again.",
    );
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    cleanup();

    // 2. Unreadable project whose name is unknown to the page -> generic message with no raw id.
    state.toast.error.mockClear();
    state.projects = [{ id: "p1", name: "Example Org" }];
    world = {
      projectIds: ["p1", "proj-raw-secret-id"],
      policies: {
        p1: { projectName: "Example Org", allowedPools: ["g1"], effectiveAllowedPools: ["g1"] },
      },
    };
    const r2 = renderRow();
    await pickPool(r2.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read a project's pool settings, so nothing was saved. Try again.",
    );
    expect(String(state.toast.error.mock.calls[0][0])).not.toContain("proj-raw-secret-id");
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    cleanup();

    // 3. Default Project unreadable -> always named "Default Project".
    state.toast.error.mockClear();
    state.projects = [];
    world = { projectIds: [DEFAULT_PROJECT], policies: {} };
    const r3 = renderRow();
    await pickPool(r3.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read Default Project's pool settings, so nothing was saved. Try again.",
    );
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("changes nothing for an empty answer, or for more projects than it can check", async () => {
    world = { projectIds: [], policies: {} };
    const empty = renderRow();
    await pickPool(empty.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Couldn't read a project's pool settings, so nothing was saved. Try again.",
    );
    cleanup();

    state.toast.error.mockClear();
    world = { projectIds: Array.from({ length: 51 }, (_, index) => `p${index}`), policies: {} };
    const tooMany = renderRow();
    await pickPool(tooMany.container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(String(state.toast.error.mock.calls[0][0])).toContain("works in too many projects to check");
    expect(calls("routing.test")).toEqual([]);
    expect(calls("pools.assignAgent")).toEqual([]);
  });

  it("changes nothing, and says why, when it cannot tell which projects the agent works in", async () => {
    world.chatProjectsFail = true;
    const { container } = renderRow();
    await pickPool(container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalled());
    expect(String(state.toast.error.mock.calls[0][0])).toContain("pool was not changed");
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
