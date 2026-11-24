import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

// A spawn makes a new session and nothing else. A key that already has a row
// is refused, and that row is left exactly as it was: never patched, never
// adopted as the caller's child, never deleted by a cleanup. The spawn checks
// the key before its first patch, and the first patch checks it again under
// the store lock (`failIfExists`), for a row made in between.

const callGatewayMock = vi.fn();
const store: Record<string, SessionEntry> = {};
/** Rows the spawn's own check does not see: made between that check and the first patch. */
const madeAfterTheCheck = new Set<string>();

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: (key: string) => ({
      canonicalKey: key,
      entry: madeAfterTheCheck.has(key) ? undefined : store[key],
    }),
  };
});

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

const REQUESTER = "agent:main:main";
const OTHER_LEAD = "agent:main:subagent:other-lead";
/** The operator's own turn, which may give a child compaction settings. */
const OPERATOR_CTX = {
  agentSessionKey: REQUESTER,
  compactionTurn: {
    sessionKey: REQUESTER,
    sandboxed: false,
    runId: "run-spawn",
    senderIsOwner: true,
    ownerAuthoritySource: "connection" as const,
  },
};

type GatewayRequest = { method: string; params: Record<string, unknown> };
const calls: GatewayRequest[] = [];

/** The writer's own checks and applier, refusing as `callGateway` does: the message, code and details. */
async function gateway(request: GatewayRequest): Promise<unknown> {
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
      throw Object.assign(new Error(applied.error.message), {
        gatewayCode: applied.error.code,
        details: applied.error.details,
      });
    }
    return { ok: true, entry: applied.entry };
  }
  if (request.method === "sessions.delete") {
    delete store[key];
    return { ok: true };
  }
  if (request.method === "agent") {
    return { runId: "run-1" };
  }
  return {};
}

function methods(): string[] {
  return calls.map((call) => call.method);
}

describe("spawnSubagentDirect with a named session key", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests();
    // The operator's turn, as its run holds it from the start (`agents/turn-origin.ts`).
    resetRunTurnOriginsForTest();
    holdRunTurnOrigin("run-spawn", { origin: "operator", passedOn: false }, "agent:main:main");
    for (const key of Object.keys(store)) {
      delete store[key];
    }
    madeAfterTheCheck.clear();
    calls.length = 0;
    callGatewayMock.mockReset();
    callGatewayMock.mockImplementation(gateway);
  });

  it("refuses a key that already has a row, and leaves that session as it was", async () => {
    const key = "agent:main:subagent:theirs";
    store[key] = {
      sessionId: "s-theirs",
      updatedAt: 1,
      spawnedBy: OTHER_LEAD,
      spawnDepth: 1,
      description: "Their work.",
      compaction: { trigger: { percent: 80 } },
    } as SessionEntry;
    const before = structuredClone(store[key]);

    const result = await spawnSubagentDirect(
      { task: "take it over", sessionKey: key, description: "Mine now.", compaction: { trigger: { percent: 10 } } },
      OPERATOR_CTX,
    );

    expect(result.status).toBe("error");
    expect(result.error).toContain("already exists");
    expect(store[key]).toEqual(before);
    expect(methods()).not.toContain("sessions.patch");
    expect(methods()).not.toContain("sessions.delete");
    expect(methods()).not.toContain("agent");
  });

  it("refuses a sub-agent row with no lineage, and writes no spawnedBy onto it", async () => {
    // What sessions.reset leaves: a subagent key whose row carries no spawner.
    const key = "agent:main:subagent:reset-one";
    store[key] = { sessionId: "s-reset", updatedAt: 1 } as SessionEntry;

    const result = await spawnSubagentDirect({ task: "adopt it", sessionKey: key }, { agentSessionKey: REQUESTER });

    expect(result.status).toBe("error");
    expect(store[key]).toEqual({ sessionId: "s-reset", updatedAt: 1 });
    expect(store[key]).not.toHaveProperty("spawnedBy");
    expect(methods()).not.toContain("sessions.delete");
  });

  it("refuses a row made between its check and its first patch, and deletes nothing", async () => {
    const key = "agent:main:subagent:raced";
    store[key] = { sessionId: "s-raced", updatedAt: 1, spawnedBy: OTHER_LEAD } as SessionEntry;
    madeAfterTheCheck.add(key);
    const before = structuredClone(store[key]);

    const result = await spawnSubagentDirect({ task: "race it", sessionKey: key }, { agentSessionKey: REQUESTER });

    expect(result.status).toBe("error");
    expect(result.error).toContain("session already exists");
    const patches = calls.filter((call) => call.method === "sessions.patch");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.params.failIfExists).toBe(true);
    expect(store[key]).toEqual(before);
    expect(methods()).not.toContain("sessions.delete");
    expect(methods()).not.toContain("agent");
  });

  it("makes its child under a named key that has no row yet", async () => {
    const key = "agent:main:subagent:job-j1-r1-a1";

    const result = await spawnSubagentDirect({ task: "work the job", sessionKey: key }, { agentSessionKey: REQUESTER });

    expect(result.status).toBe("accepted");
    expect(result.childSessionKey).toBe(key);
    expect(store[key]?.spawnedBy).toBe(REQUESTER);
    expect(calls.find((call) => call.method === "sessions.patch")?.params.failIfExists).toBe(true);
  });

  it("still deletes the row it made when a later patch is refused", async () => {
    const result = await spawnSubagentDirect(
      { task: "watch the queue", compaction: { idle: { enabled: true, percent: 0 } } },
      OPERATOR_CTX,
    );

    expect(result.status).toBe("error");
    expect(methods()).toContain("sessions.delete");
    expect(store[result.childSessionKey!]).toBeUndefined();
  });
});
