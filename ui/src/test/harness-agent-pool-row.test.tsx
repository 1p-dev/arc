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
vi.mock("@/contexts/ProjectContext", () => ({ useProjectOptional: () => null }));

import type { AgentHarness } from "@/lib/harness-agents";
import { HarnessAgentPoolRow } from "@/pages/agents/harness/HarnessAgentPoolRow";

const CLAUDE_HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: "host.example.com-wsl",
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
];

let world: {
  agentPools: Record<string, string>;
  projectIds: string[];
  allowedPools: string[];
  lastTurnProfileId: string | null;
};

function calls(method: string) {
  return state.request.mock.calls.filter(([name]) => name === method);
}

beforeEach(() => {
  vi.clearAllMocks();
  world = {
    agentPools: {},
    projectIds: ["local-one"],
    allowedPools: ["g1"],
    lastTurnProfileId: "anthropic:via:cliproxy:a2",
  };
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "pools.list") {
      return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: world.agentPools } };
    }
    if (method === "harnesses.pool.get") {
      return { ok: true, payload: { harness: "claude", poolId: "default", poolName: "Default Pool", accounts: [] } };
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
      return { ok: true, payload: { projectIds: world.projectIds } };
    }
    if (method === "routing.test") {
      const projectId = (params?.context as { projectId?: string } | undefined)?.projectId ?? "local-one";
      return {
        ok: true,
        payload: {
          route: {},
          projectPoolPolicy: {
            projectId,
            projectName: "Example Org",
            allowedPools: world.allowedPools,
            effectiveAllowedPools: world.allowedPools,
          },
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
    expect(dialog.textContent).toContain("Use Default Pool outside Example Org's allowed pools?");
    expect(calls("pools.assignAgent")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Use Default Pool" }));
    await waitFor(() =>
      expect(calls("pools.assignAgent")).toEqual([["pools.assignAgent", { agentId: "claude-g1", poolId: "default" }]]),
    );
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
