import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHarnessRow } from "./store.js";

const state = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  offered: vi.fn(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ mcp: { servers: { docs: { url: "https://docs.example.com/mcp" } } } }),
}));
vi.mock("../../machines/store.js", () => ({
  listMachines: () => [
    { name: "runner-host", kind: "sidekick", nodeId: "n1", setup: [], notes: "" },
    {
      name: "web-01",
      kind: "ssh",
      address: { host: "h", port: 22, user: "u", keyRef: "vault:{k}" },
      setup: [],
      notes: "",
    },
  ],
}));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  getAgentHarness: (agentId: string) => state.rows.get(agentId),
  // `pip`'s row names Pi, which Arc no longer runs as a harness (Frank, 22 Nov 2026).
  getAgentHarnessOrUnavailable: (agentId: string) =>
    agentId === "pip" ? { unavailable: "pi" } : state.rows.get(agentId),
}));
vi.mock("./offered-models.js", () => ({ harnessOfferedModels: state.offered }));

import { registerHarnessAgentRpcs } from "./rpc.js";
import { defaultAgentHarnessRow } from "./store.js";

/**
 * The agent page's harness settings, read: the roster's harness block (with the harness's name and mark from its
 * definition), and what the page may offer, including the models each account offers this agent (`choices.models`),
 * which is the chat picker's own function asked about the agent.
 */

type Answer = { ok: boolean; payload: Record<string, unknown> };

async function call(method: string, params: unknown): Promise<Answer> {
  const handlers = new Map<
    string,
    (call: { params?: unknown; respond: (ok: boolean, payload?: unknown) => void }) => unknown
  >();
  registerHarnessAgentRpcs({ registerGatewayMethod: (name, handler) => handlers.set(name, handler) });
  let answer: Answer | undefined;
  await handlers.get(method)?.({
    params,
    respond: (ok, payload) => (answer = { ok, payload: payload as Record<string, unknown> }),
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

beforeEach(() => {
  state.rows.clear();
  state.offered.mockReset();
});

describe("agent.harness.get", () => {
  it("answers the roster's block for the agent, and the choices the page may offer, models included", async () => {
    const row: AgentHarnessRow = { ...defaultAgentHarnessRow("robin", "claude"), models: ["anthropic/opus"] };
    state.rows.set("robin", row);
    state.offered.mockResolvedValue({
      arc: ["anthropic/opus", "anthropic/sonnet"],
      own: ["anthropic/haiku"],
      automatic: "anthropic/sonnet",
    });

    const answer = await call("agent.harness.get", { agentId: " robin " });

    expect(answer.ok).toBe(true);
    expect(answer.payload).toMatchObject({
      agentId: "robin",
      harness: { id: "claude", displayName: "Claude Code", seeded: false, models: ["anthropic/opus"] },
      choices: {
        readOnly: { claude: true },
        // Only the computers paired through Sidekick: an ssh machine is not one the agent may run on.
        machines: ["runner-host"],
        mcpServers: [{ name: "docs", operatorOnly: false }],
        models: {
          arc: ["anthropic/opus", "anthropic/sonnet"],
          own: ["anthropic/haiku"],
          automatic: "anthropic/sonnet",
        },
      },
    });
    // Asked about the agent's own row, with the config the page reads.
    expect(state.offered).toHaveBeenCalledWith(expect.objectContaining({ row }));
  });

  it("says an agent that runs on no harness has no settings, and reads no models for it", async () => {
    const answer = await call("agent.harness.get", { agentId: "scout" });

    expect(answer).toMatchObject({ ok: false, payload: { error: "not_a_harness_agent" } });
    expect(state.offered).not.toHaveBeenCalled();
  });

  it("says an agent on a harness Arc no longer runs is unavailable, with the notice, and reads no models for it", async () => {
    const answer = await call("agent.harness.get", { agentId: "pip" });

    expect(answer).toMatchObject({
      ok: false,
      payload: {
        error: "harness_unavailable",
        message: "This agent uses a coding harness that is no longer supported, so it no longer runs.",
      },
    });
    expect(state.offered).not.toHaveBeenCalled();
  });
});
