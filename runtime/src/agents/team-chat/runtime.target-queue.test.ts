import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { registerAgentRunContext, resetAgentRunContextForTest } from "../../infra/agent-events.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import { createSessionInputQueueStore } from "../session-input/store.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { checkOutsideTurnToolCall, isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

const SENDER = "agent:main:main";
const SANDBOXED_CHILD = "agent:researcher:subagent:sandboxed-child";
const TARGET = "agent:researcher:main";
const SUBAGENT_TARGET = "agent:researcher:subagent:worker-1";
const RUN_ORDINARY = "run-send-ordinary";
const RUN_REMOTE_PEER = "run-send-remote-peer";
const RUN_UNHELD = "run-send-unheld";

const config = {
  agents: {
    defaults: { sandbox: { sessionToolsVisibility: "all" } },
    list: [{ id: "main", outsideRelayTargets: [SUBAGENT_TARGET] }, { id: "researcher" }],
  },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-runtime-target-queue-"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  resetAgentRunContextForTest();
  resetRunTurnOriginsForTest();
  registerAgentRunContext(RUN_ORDINARY, {
    inputProvenance: { kind: "inter_session", sourceSessionKey: SENDER, origin: "operator" },
  });
  holdRunTurnOrigin(RUN_ORDINARY, { origin: "operator", passedOn: false }, SENDER);
  registerAgentRunContext(RUN_REMOTE_PEER, {
    inputProvenance: { kind: "remote_peer", origin: "remote" },
  });
  holdRunTurnOrigin(RUN_REMOTE_PEER, { origin: "remote", passedOn: false }, SENDER);
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));

  // Seed two waiting rows on TARGET and SUBAGENT_TARGET so each has a non-trivial backlog.
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const base = Date.now() - 10 * 60_000;
  for (const sessionKey of [TARGET, SUBAGENT_TARGET]) {
    store.enqueue(
      {
        sessionKey,
        idempotencyKey: `seed-1:${sessionKey}`,
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "SEED SECRET 1",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:other:worker", sourceTool: "teammate" },
        },
      },
      { now: base, deliveryId: `del-seed-1:${sessionKey}` },
    );
    store.enqueue(
      {
        sessionKey,
        idempotencyKey: `seed-2:${sessionKey}`,
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "SEED SECRET 2",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:other:worker",
            sourceTool: "teammate",
            origin: "operator",
          },
        },
      },
      { now: base + 60_000, deliveryId: `del-seed-2:${sessionKey}` },
    );
  }

  const unused = async () => {
    throw new Error("unused");
  };
  setGatewaySessionInputRuntime({
    deliver: vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-new",
      status: "queued" as const,
    })),
    ensureTarget: unused,
    cancel: unused,
    deliveryStatus: unused,
  });
});

afterEach(() => {
  resetAgentRunContextForTest();
  resetRunTurnOriginsForTest();
  clearGatewaySessionInputRuntime();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("teammate send targetQueue reach guard", () => {
  it("attaches aggregate targetQueue for an ordinary non-sandboxed sender with a runId", async () => {
    const runtime = createAgentChatRuntime({
      agentSessionKey: SENDER,
      sandboxed: false,
      runId: RUN_ORDINARY,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
    });
    const res = await runtime({
      action: "send",
      sessionKey: TARGET,
      message: "Check in",
      __deliveryIdempotencyKey: "teammate:ordinary-1",
    });
    expect(res.details).toMatchObject({
      status: "accepted",
      targetQueue: {
        count: 2,
        waitingCount: 2,
        origins: { agent: 2 },
      },
    });
    expect(JSON.stringify(res.details)).not.toContain("SEED SECRET");
    expect(JSON.stringify(res.details)).not.toContain("agent:other:worker");
  });

  it("omits targetQueue for a sandboxed sender, a remote_peer turn, or a caller without runId (while keeping the send accepted)", async () => {
    const sandboxed = createAgentChatRuntime({
      agentSessionKey: SANDBOXED_CHILD,
      sandboxed: true,
      runId: RUN_ORDINARY,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
    });
    const sandboxedRes = await sandboxed({
      action: "send",
      sessionKey: TARGET,
      message: "From sandbox to lead",
      __deliveryIdempotencyKey: "teammate:sandbox-1",
    });
    expect(sandboxedRes.details).toMatchObject({ status: "accepted" });
    expect(sandboxedRes.details).not.toHaveProperty("targetQueue");

    const remotePeer = createAgentChatRuntime({
      agentSessionKey: SENDER,
      sandboxed: false,
      runId: RUN_REMOTE_PEER,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
    });
    const remoteRes = await remotePeer({
      action: "send",
      sessionKey: SUBAGENT_TARGET,
      message: "From remote peer turn",
      __deliveryIdempotencyKey: "teammate:remote-1",
    });
    expect(remoteRes.details).toMatchObject({ status: "accepted" });
    expect(remoteRes.details).not.toHaveProperty("targetQueue");

    // Outside remote_peer turn cannot target an operator chat directly.
    const remoteToMain = await remotePeer({
      action: "send",
      sessionKey: TARGET,
      message: "From remote peer to main",
      __deliveryIdempotencyKey: "teammate:remote-main",
    });
    expect(remoteToMain.details).toMatchObject({ status: "forbidden" });

    const noRunId = createAgentChatRuntime({
      agentSessionKey: SENDER,
      sandboxed: false,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
    });
    const noRunRes = await noRunId({
      action: "send",
      sessionKey: TARGET,
      message: "Without runId",
      __deliveryIdempotencyKey: "teammate:norun-1",
    });
    expect(noRunRes.details).toMatchObject({ status: "accepted" });
    expect(noRunRes.details).not.toHaveProperty("targetQueue");
  });

  it("treats a runId with no held turn origin as outside, matching outside-turn-gate", async () => {
    expect(isOutsideTurnForGate({ runId: RUN_UNHELD })).toBe(true);
    expect(checkOutsideTurnToolCall({ toolName: "read", agentId: "main", runId: RUN_UNHELD })).toMatchObject({
      allowed: false,
    });

    const unheld = createAgentChatRuntime({
      agentSessionKey: SENDER,
      sandboxed: false,
      runId: RUN_UNHELD,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
    });
    const res = await unheld({
      action: "send",
      sessionKey: TARGET,
      message: "Unheld run to operator main",
      __deliveryIdempotencyKey: "teammate:unheld-1",
    });
    expect(res.details).toMatchObject({ status: "forbidden" });
  });
});
