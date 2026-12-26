import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME } from "../../gateway/protocol/client-info.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import type { MachineRecord } from "../../machines/types.js";
import { grantOrdinaryHarnessComputerConsent, hasOrdinaryHarnessComputerConsent } from "./ordinary-computer-consent.js";
import type { AgentHarnessRow } from "./store.js";
import type { HarnessUpdateDeps } from "./update.js";

const state = vi.hoisted(() => ({
  rows: new Map<string, AgentHarnessRow>(),
  offered: vi.fn(),
  announced: [] as string[],
  ended: [] as string[],
  machines: {
    "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "n1", setup: [], notes: "" },
    "lab-mac": { name: "lab-mac", kind: "sidekick", nodeId: "n2", setup: [], notes: "" },
    "web-01": {
      name: "web-01",
      kind: "ssh",
      address: { host: "h", port: 22, user: "u", keyRef: "vault:{k}" },
      setup: [],
      notes: "",
    },
  } as Record<string, MachineRecord>,
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ mcp: { servers: { docs: { url: "https://docs.example.com/mcp" } } } }),
}));
vi.mock("../../machines/store.js", () => ({
  listMachines: () => Object.values(state.machines),
  readMachine: (name: string) => state.machines[name],
}));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  getAgentHarness: (agentId: string) => state.rows.get(agentId),
  // `pip`'s row names Pi, which Arc no longer runs as a harness (Frank, 22 Nov 2026).
  getAgentHarnessOrUnavailable: (agentId: string) =>
    agentId === "pip" ? { unavailable: "pi" } : state.rows.get(agentId),
}));
vi.mock("./offered-models.js", () => ({ harnessOfferedModels: state.offered }));
vi.mock("./update-deps.js", () => ({
  defaultHarnessUpdateDeps: (): HarnessUpdateDeps => ({
    drives: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => false,
    config: () =>
      ({ mcp: { servers: { docs: { url: "https://docs.example.com/mcp" } } } }) as unknown as PlayerOneConfig,
    readMachine: (name) => state.machines[name],
    getHarness: (agentId) => state.rows.get(agentId),
    setHarness: async (row) => {
      state.rows.set(row.agentId, row);
    },
    announce: (agentId) => state.announced.push(agentId),
    endSessions: async (agentId) => {
      state.ended.push(agentId);
      return 1;
    },
  }),
}));

import { registerHarnessAgentRpcs } from "./rpc.js";
import { defaultAgentHarnessRow } from "./store.js";

/**
 * The agent page's harness settings, read: the roster's harness block (with the harness's name and mark from its
 * definition), and what the page may offer, including the models each account offers this agent (`choices.models`),
 * which is the chat picker's own function asked about the agent.
 */

type Answer = { ok: boolean; payload: Record<string, unknown> };
const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: { id: "player-one-ui" },
  },
};

async function call(method: string, params: unknown, ...rest: [unknown?]): Promise<Answer> {
  const client = rest.length > 0 ? rest[0] : OPERATOR_CLIENT;
  const handlers = new Map<
    string,
    (call: {
      params?: unknown;
      client?: GatewayClient | null;
      respond: (ok: boolean, payload?: unknown) => void;
    }) => Promise<void> | void
  >();
  registerHarnessAgentRpcs({ registerGatewayMethod: (name, handler) => handlers.set(name, handler) });
  let answer: Answer | undefined;
  await handlers.get(method)?.({
    params,
    client: client as GatewayClient | null | undefined,
    respond: (ok, payload) => {
      answer = { ok, payload: payload as Record<string, unknown> };
    },
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

beforeEach(() => {
  state.rows.clear();
  state.offered.mockReset();
  state.announced.length = 0;
  state.ended.length = 0;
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
        machines: ["runner-host", "lab-mac"],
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

  it("refuses non-operator app and software callers on agent.harness.get and agent.harness.models", async () => {
    state.rows.set("robin", defaultAgentHarnessRow("robin", "claude"));
    const refusedCallers: unknown[] = [
      null,
      { connect: { client: { id: "player-one-ui" } }, internal: { platformCaller: { actor: "svc" } } },
      {
        connect: { client: { id: "player-one-ui" } },
        internal: { app: { source: "workspace", name: "app-other", mintedByOwner: false } },
      },
    ];
    for (const client of refusedCallers) {
      expect(await call("agent.harness.get", { agentId: "robin" }, client)).toMatchObject({
        ok: false,
        payload: { error: "operator_only" },
      });
      expect(await call("agent.harness.models", { sessionKey: "agent:robin:acp:1" }, client)).toMatchObject({
        ok: false,
        payload: { error: "operator_only" },
      });
    }
    expect(state.offered).not.toHaveBeenCalled();
  });
});

describe("agent.harness.set", () => {
  it("reports scopeNarrowed when moving an anything coder to another paired computer without naming a scope", async () => {
    state.rows.set("robin", { ...defaultAgentHarnessRow("robin", "claude"), reach: "computer" });

    const answer = await call("agent.harness.set", { agentId: "robin", harness: { machine: "runner-host" } });

    expect(answer.ok).toBe(true);
    expect(answer.payload).toMatchObject({
      agentId: "robin",
      changed: ["machine", "reach"],
      harness: { machine: "runner-host", mayChange: "folder", reach: "folder", readOnly: false },
      scopeNarrowed: {
        from: "anything",
        to: "folder",
        machine: "runner-host",
        reason: "moved to runner-host; set anything again to keep it there",
        message: "may change: folder (moved to runner-host; set anything again to keep it there)",
      },
    });
  });

  it("omits scopeNarrowed when the caller names mayChange explicitly on a machine move", async () => {
    state.rows.set("robin", { ...defaultAgentHarnessRow("robin", "claude"), reach: "computer" });

    const answer = await call("agent.harness.set", {
      agentId: "robin",
      harness: { machine: "runner-host", mayChange: "anything" },
    });

    expect(answer.ok).toBe(true);
    expect(answer.payload).toMatchObject({
      agentId: "robin",
      changed: ["machine"],
      harness: { machine: "runner-host", mayChange: "anything", reach: "computer" },
    });
    expect(answer.payload.scopeNarrowed).toBeUndefined();
  });

  it("refuses non-operator connections without changing stored settings", async () => {
    const initial = defaultAgentHarnessRow("robin", "claude");
    state.rows.set("robin", initial);
    const nonOperators: unknown[] = [
      null,
      { connect: { client: { id: "gateway-client" } } },
      { connect: { client: { id: "player-one-ui" } }, internal: { platformCaller: { actor: "svc" } } },
      {
        connect: { client: { id: "player-one-ui" } },
        internal: { app: { source: "workspace", name: "app-other", mintedByOwner: false } },
      },
    ];
    for (const client of nonOperators) {
      const answer = await call(
        "agent.harness.set",
        { agentId: "robin", harness: { model: "anthropic/opus@anthropic:kept" } },
        client,
      );
      expect(answer).toMatchObject({ ok: false, payload: { error: "operator_only" } });
    }
    expect(state.rows.get("robin")).toEqual(initial);
  });
});

describe("agent.harnessComputerConsent.*", () => {
  const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  let tmpStateDir: string | undefined;

  const OWNER_OPERATOR_CLIENT = {
    connect: {
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: "player-one-ui" },
    },
  };

  beforeEach(() => {
    tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-consent-rpc-"));
    process.env.PLAYER_ONE_STATE_DIR = tmpStateDir;
  });

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (tmpStateDir) {
      fs.rmSync(tmpStateDir, { recursive: true, force: true });
      tmpStateDir = undefined;
    }
  });

  it("requires an owner operator connection for both list and revoke", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "n1",
      machine: "runner-host",
      approvedBy: "operator",
    });

    const nonOwners: unknown[] = [
      undefined,
      null,
      { connect: { role: "operator", scopes: ["operator.admin"], client: { id: "gateway-client" } } },
      {
        connect: {
          role: "operator",
          scopes: ["operator.admin"],
          client: { id: "gateway-client", displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME },
        },
      },
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "player-one-ui" } },
        internal: { platformCaller: { actor: "svc" } },
      },
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "player-one-ui" } },
        internal: { localRuntimeCapability: { tokenId: "cap-1" } },
      },
      {
        connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-ui" } },
      },
      {
        connect: { role: "node", scopes: ["operator.admin"], client: { id: "player-one-ui" } },
      },
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "player-one-ui" } },
        internal: { app: { source: "workspace", name: "app-other", mintedByOwner: false } },
      },
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "player-one-ui" } },
        internal: { apiKeyCaller: { keyId: "k1", scopes: ["mcp.read"] } },
      },
    ];

    for (const client of nonOwners) {
      expect(await call("agent.harnessComputerConsent.list", {}, client)).toMatchObject({
        ok: false,
        payload: { error: "operator_only" },
      });
      expect(
        await call("agent.harnessComputerConsent.revoke", { agentId: "scout", nodeId: "n1" }, client),
      ).toMatchObject({
        ok: false,
        payload: { error: "operator_only" },
      });
    }
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "n1" })).toBe(true);

    const listed = await call("agent.harnessComputerConsent.list", {}, OWNER_OPERATOR_CLIENT);
    expect(listed.ok).toBe(true);
    expect(listed.payload.consents).toHaveLength(1);
  });

  it("revokes consents by computer nodeId or machine without agentId and validates targets", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "n1",
      machine: "runner-host",
      approvedBy: "operator",
    });
    grantOrdinaryHarnessComputerConsent({
      agentId: "writer",
      nodeId: "n1",
      machine: "runner-host",
      approvedBy: "operator",
    });
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "n2",
      machine: "lab-mac",
      approvedBy: "operator",
    });

    expect(await call("agent.harnessComputerConsent.revoke", {}, OWNER_OPERATOR_CLIENT)).toMatchObject({
      ok: false,
      payload: { error: "invalid_params" },
    });
    expect(await call("agent.harnessComputerConsent.revoke", { agentId: "!!!" }, OWNER_OPERATOR_CLIENT)).toMatchObject({
      ok: false,
      payload: { error: "invalid_params" },
    });
    expect(
      await call(
        "agent.harnessComputerConsent.revoke",
        { agentId: "scout", nodeId: "n1", machine: "lab-mac" },
        OWNER_OPERATOR_CLIENT,
      ),
    ).toMatchObject({
      ok: false,
      payload: { error: "invalid_params" },
    });
    expect(
      await call("agent.harnessComputerConsent.revoke", { machine: "missing-box" }, OWNER_OPERATOR_CLIENT),
    ).toMatchObject({
      ok: false,
      payload: { error: "machine_not_found" },
    });

    const computerRevoke = await call(
      "agent.harnessComputerConsent.revoke",
      { machine: "runner-host" },
      OWNER_OPERATOR_CLIENT,
    );
    expect(computerRevoke).toEqual({
      ok: true,
      payload: { nodeId: "n1", revoked: 2 },
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "n1" })).toBe(false);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "writer", nodeId: "n1" })).toBe(false);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "n2" })).toBe(true);
  });

  it("lists and revokes consents for renamed or removed computers by stored machine label and rejects ambiguous labels", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "n-old-1",
      machine: "retired-laptop",
      approvedBy: "operator",
    });

    const listed = await call(
      "agent.harnessComputerConsent.list",
      { machine: "retired-laptop" },
      OWNER_OPERATOR_CLIENT,
    );
    expect(listed.ok).toBe(true);
    expect(listed.payload.consents).toHaveLength(1);

    const revoked = await call(
      "agent.harnessComputerConsent.revoke",
      { machine: "retired-laptop" },
      OWNER_OPERATOR_CLIENT,
    );
    expect(revoked).toEqual({
      ok: true,
      payload: { nodeId: "n-old-1", revoked: 1 },
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "n-old-1" })).toBe(false);

    // Two distinct nodeIds recorded under the same retired label require an explicit nodeId.
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "n-old-a",
      machine: "shared-old-name",
      approvedBy: "operator",
    });
    grantOrdinaryHarnessComputerConsent({
      agentId: "writer",
      nodeId: "n-old-b",
      machine: "shared-old-name",
      approvedBy: "operator",
    });
    expect(
      await call("agent.harnessComputerConsent.revoke", { machine: "shared-old-name" }, OWNER_OPERATOR_CLIENT),
    ).toMatchObject({
      ok: false,
      payload: { error: "ambiguous_machine" },
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "n-old-a" })).toBe(true);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "writer", nodeId: "n-old-b" })).toBe(true);

    const byNode = await call("agent.harnessComputerConsent.revoke", { nodeId: "n-old-a" }, OWNER_OPERATOR_CLIENT);
    expect(byNode).toEqual({
      ok: true,
      payload: { nodeId: "n-old-a", revoked: 1 },
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "n-old-a" })).toBe(false);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "writer", nodeId: "n-old-b" })).toBe(true);
  });
});
