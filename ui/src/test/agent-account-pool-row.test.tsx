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
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ProjectContext", () => ({ useProjectOptional: () => null }));

import { AgentAccountPoolRow } from "@/components/pools/AgentAccountPoolRow";

// The pools of mai, by name. A project's policy is what routing.test says it is: the runtime's own rule.
const POOLS = [
  { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["a:1"], strategy: { kind: "inherit" }, accountCount: 19, readyCount: 19, payerSummary: "Default Pool (instance default accounts)" },
  { id: "g1", name: "G1", isDefault: false, accountOrder: ["anthropic:g1"], strategy: { kind: "inherit" }, accountCount: 1, readyCount: 1, payerSummary: "G1 (g1)" },
  { id: "claude-code", name: "Claude Code", isDefault: false, accountOrder: ["x:1"], strategy: { kind: "inherit" }, accountCount: 5, readyCount: 5, payerSummary: "Claude Code (claude-code)" },
];

type Policy = { projectName: string; effectiveAllowedPools: string[] };

/** The test's world: which projects the agent is in, and what each project's policy says. */
let world: { projectIds: string[]; policies: Record<string, Policy>; membershipFails?: boolean };

function policyPayload(projectId: string) {
  const policy = world.policies[projectId];
  return {
    route: {},
    projectPoolPolicy: policy
      ? { projectId, projectName: policy.projectName, allowedPools: [], effectiveAllowedPools: policy.effectiveAllowedPools }
      : null,
  };
}

function calls(method: string) {
  return state.request.mock.calls.filter(([name]) => name === method);
}

beforeEach(() => {
  vi.clearAllMocks();
  world = {
    projectIds: ["p1"],
    policies: { p1: { projectName: "Example Org", effectiveAllowedPools: ["default"] } },
  };
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
    if (method === "project.membership.get") {
      return world.membershipFails
        ? { ok: false, error: { message: "membership unavailable" } }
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
  it("asks before a pool outside the allowed pools of a project the agent works in, naming the project", async () => {
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 outside Example Org's allowed pools?");
    expect(dialog.querySelector('[data-pool-fact="payer"]')?.textContent).toBe("G1 (g1)");
    expect(dialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    expect(dialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe(
      "Every chat of this agent that has no pool of its own",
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

  it("names every project that leaves the pool out, and only those", async () => {
    world = {
      projectIds: ["p1", "p2", "p3"],
      policies: {
        p1: { projectName: "Example Org", effectiveAllowedPools: ["default"] },
        p2: { projectName: "Studio", effectiveAllowedPools: ["default", "claude-code"] },
        p3: { projectName: "Client X", effectiveAllowedPools: ["default", "g1"] },
      },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 outside the allowed pools of Example Org and Studio?");
    expect(dialog.textContent).not.toContain("Client X");
    const allows = dialog.querySelector('[data-pool-fact="allows"]')!;
    expect(allows.textContent).toContain("Example Org: Default Pool");
    expect(allows.textContent).toContain("Studio: Default Pool, Claude Code");
  });

  it("saves at once when every project of the agent allows the pool", async () => {
    world = {
      projectIds: ["p1", "p2"],
      policies: {
        p1: { projectName: "Example Org", effectiveAllowedPools: ["default", "claude-code"] },
        p2: { projectName: "Studio", effectiveAllowedPools: ["claude-code"] },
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
      projectIds: [],
      policies: { [DEFAULT_PROJECT]: { projectName: "Default Project", effectiveAllowedPools: ["default"] } },
    };
    const { container } = renderRow();
    await pickPool(container, "g1");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 outside Default Project's allowed pools?");
    expect(calls("routing.test")).toEqual([["routing.test", { context: { agentId: "main", projectId: DEFAULT_PROJECT } }]]);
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
    expect(calls("project.membership.get")).toEqual([]);
    expect(calls("routing.test")).toEqual([]);
  });

  it("changes nothing, and says why, when it cannot tell which projects the agent works in", async () => {
    world.membershipFails = true;
    const { container } = renderRow();
    await pickPool(container, "g1");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalled());
    expect(String(state.toast.error.mock.calls[0][0])).toContain("pool was not changed");
    expect(calls("pools.assignAgent")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
