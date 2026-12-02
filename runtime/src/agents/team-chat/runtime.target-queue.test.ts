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
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

const SENDER = "agent:main:main";
const SANDBOXED_CHILD = "agent:researcher:subagent:sandboxed-child";
const TARGET = "agent:researcher:main";
const RUN_ORDINARY = "run-send-ordinary";
const RUN_REMOTE_PEER = "run-send-remote-peer";

const config = {
  agents: {
    defaults: { sandbox: { sessionToolsVisibility: "all" } },
    list: [{ id: "main" }, { id: "researcher" }],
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
  registerAgentRunContext(RUN_ORDINARY, {
    inputProvenance: { kind: "inter_session", sourceSessionKey: SENDER, origin: "operator" },
  });
  registerAgentRunContext(RUN_REMOTE_PEER, {
    inputProvenance: { kind: "remote_peer", origin: "remote" },
  });
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));

  // Seed two waiting rows on TARGET so TARGET has a non-trivial backlog.
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const base = Date.now() - 10 * 60_000;
  store.enqueue(
    {
      sessionKey: TARGET,
      idempotencyKey: "seed-1",
      steerMode: "interrupt",
      input: {
        kind: "user",
        text: "SEED SECRET 1",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:other:worker", sourceTool: "teammate" },
      },
    },
    { now: base, deliveryId: "del-seed-1" },
  );
  store.enqueue(
    {
      sessionKey: TARGET,
      idempotencyKey: "seed-2",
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
    { now: base + 60_000, deliveryId: "del-seed-2" },
  );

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
        origins: { none: 1, operator: 1 },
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
      sessionKey: TARGET,
      message: "From remote peer turn",
      __deliveryIdempotencyKey: "teammate:remote-1",
    });
    expect(remoteRes.details).toMatchObject({ status: "accepted" });
    expect(remoteRes.details).not.toHaveProperty("targetQueue");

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
});
