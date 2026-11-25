import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

// A sub-agent can be created with its compaction settings, idle included, and
// has them before its first turn (session-compaction-strategies, task 5.3).
// The sessions_spawn tool, the `/subagents spawn` command and a plugin's spawn
// all land on spawnSubagentDirect; here its patches go through the real
// writer's checks and applier against an in-memory store.

const callGatewayMock = vi.fn();

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: { defaults: { workspace: os.tmpdir() } },
    }),
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return { ...actual, countActiveRunsForSession: () => 0, registerSubagentRun: () => {} };
});

vi.mock("./subagent-announce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-announce.js")>();
  return { ...actual, buildSubagentSystemPrompt: () => "system-prompt" };
});

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

/** The operator's own turn, as the embedded run describes it to the tool. */
const OPERATOR_CTX = {
  agentSessionKey: "agent:main:main",
  compactionTurn: {
    sessionKey: "agent:main:main",
    sandboxed: false,
    runId: "run-spawn",
    senderIsOwner: true,
    ownerAuthoritySource: "connection" as const,
  },
};

type GatewayRequest = { method: string; params: Record<string, unknown> };

function gateway() {
  const store: Record<string, SessionEntry> = {};
  const calls: GatewayRequest[] = [];
  let rowAtFirstTurn: SessionEntry | undefined;
  callGatewayMock.mockImplementation(async (request: GatewayRequest) => {
    calls.push(request);
    const named = request.params.key ?? request.params.sessionKey;
    const key = typeof named === "string" ? named : "";
    if (request.method === "sessions.patch") {
      if (!validateSessionsPatchParams(request.params)) {
        throw new Error("invalid sessions.patch params");
      }
      const applied = await applySessionsPatchToStore({
        cfg: {} as PlayerOneConfig,
        store,
        storeKey: key,
        patch: request.params,
      });
      if (!applied.ok) {
        throw new Error(applied.error.message);
      }
      return { ok: true, entry: applied.entry };
    }
    if (request.method === "sessions.delete") {
      delete store[key];
      return { ok: true };
    }
    if (request.method === "agent") {
      rowAtFirstTurn = structuredClone(store[key]);
      return { runId: "run-1" };
    }
    return {};
  });
  return { store, calls, rowAtFirstTurn: () => rowAtFirstTurn };
}

describe("spawnSubagentDirect with compaction settings", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests();
    callGatewayMock.mockReset();
    // The operator's turn, as its run holds it from the start (`agents/turn-origin.ts`).
    resetRunTurnOriginsForTest();
    holdRunTurnOrigin("run-spawn", { origin: "operator", passedOn: false }, "agent:main:main");
  });

  it("gives a sub-agent created with idle on its settings before its first turn", async () => {
    const gw = gateway();

    const result = await spawnSubagentDirect(
      { task: "watch the queue", compaction: { idle: { enabled: true, percent: 30 }, trigger: { percent: 60 } } },
      OPERATOR_CTX,
    );

    expect(result.status).toBe("accepted");
    expect(gw.rowAtFirstTurn()?.compaction).toEqual({ trigger: { percent: 60 }, idle: { enabled: true, percent: 30 } });
    expect(gw.store[result.childSessionKey!]?.compaction).toEqual({
      trigger: { percent: 60 },
      idle: { enabled: true, percent: 30 },
    });
  });

  it("writes them as the agent's, in a patch of their own that names no model", async () => {
    const gw = gateway();

    await spawnSubagentDirect({ task: "watch the queue", compaction: { idle: { enabled: true } } }, OPERATOR_CTX);

    const patches = gw.calls.filter((call) => call.method === "sessions.patch").map((call) => call.params);
    const compactionPatch = patches.find((patch) => "compaction" in patch);
    expect(compactionPatch).toEqual({
      key: expect.stringMatching(/^agent:main:subagent:/),
      compaction: { idle: { enabled: true } },
      initiatedBy: "agent",
    });
    // The first patch keeps its own rule: initiatedBy only for a model the spawn named.
    expect(patches[0]).not.toHaveProperty("initiatedBy");
  });

  it("writes nothing when the spawn names no compaction", async () => {
    const gw = gateway();

    const result = await spawnSubagentDirect({ task: "one job" }, { agentSessionKey: "agent:main:main" });

    expect(result.status).toBe("accepted");
    expect(gw.calls.some((call) => call.method === "sessions.patch" && "compaction" in call.params)).toBe(false);
    expect(gw.rowAtFirstTurn()).not.toHaveProperty("compaction");
  });

  it("leaves no child and starts no run when the writer refuses the settings", async () => {
    const gw = gateway();

    // A plugin's spawn is typed but not checked: the writer is the check.
    const result = await spawnSubagentDirect(
      { task: "watch the queue", compaction: { idle: { enabled: true, percent: 0 } } },
      OPERATOR_CTX,
    );

    expect(result.status).toBe("error");
    expect(gw.calls.some((call) => call.method === "agent")).toBe(false);
    expect(gw.calls.some((call) => call.method === "sessions.delete")).toBe(true);
    expect(gw.store[result.childSessionKey!]).toBeUndefined();
  });

  it("refuses them from a turn from outside this installation, before any session exists", async () => {
    const gw = gateway();
    holdRunTurnOrigin("run-contact", { origin: "contact", passedOn: false }, "agent:main:main");

    const result = await spawnSubagentDirect(
      { task: "watch the queue", compaction: { idle: { enabled: true } } },
      {
        ...OPERATOR_CTX,
        compactionTurn: {
          ...OPERATOR_CTX.compactionTurn,
          runId: "run-contact",
          senderIsOwner: false,
          ownerAuthoritySource: "none",
        },
      },
    );

    expect(result).toMatchObject({ status: "forbidden" });
    expect(result.error).toContain("from outside this installation");
    expect(gw.calls).toEqual([]);
  });

  it("refuses them from a caller that gives no turn facts, as a plugin's spawn does", async () => {
    const gw = gateway();

    const result = await spawnSubagentDirect(
      { task: "watch the queue", compaction: { idle: { enabled: true } } },
      { agentSessionKey: "agent:main:main" },
    );

    expect(result).toMatchObject({ status: "forbidden" });
    expect(gw.calls).toEqual([]);
  });
});
