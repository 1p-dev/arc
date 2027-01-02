import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { keepRunFailureReason } from "../../gateway/run-failure-reason.js";
import { __testing as turnChainTesting, recordTeamChatPairSend } from "../../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import {
  closeTeamChatThreadStore,
  findPairTeamChatThread,
  getTeamChatThread,
  listPendingTeamChatPosts,
  openTeamChatThread,
  recordTeamChatRun,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-runtime-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  turnChainTesting.reset();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "researcher" }] },
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

function configWithAllow(allow: string[]): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "researcher" }] },
    tools: {
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true, allow },
    },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

function configWithSandbox(mode: "all" | "non-main", agentId = "researcher"): PlayerOneConfig {
  return {
    ...config(),
    agents: {
      list: [
        { id: "main", sandbox: { mode: "off" } },
        { id: agentId, sandbox: { mode } },
      ],
    },
  } as PlayerOneConfig;
}

function openPair() {
  return openTeamChatThread({
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:main",
    targetAgentId: "researcher",
    createdBy: "agent:main:main",
  }).thread;
}

describe("agent chat runtime", () => {
  it("rejects an unregistered target before opening a thread or session", async () => {
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "start",
      agentId: "scout",
      message: "Create a ghost session",
    });

    expect(result.details).toMatchObject({
      status: "error",
      error: 'Unknown agent "scout". Use oc_agents_list to discover valid targets.',
    });
    expect(
      findPairTeamChatThread({
        requesterSessionKey: "agent:main:main",
        targetAgentId: "scout",
      }),
    ).toBeUndefined();
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("rejects a registered target outside the requester's Project", async () => {
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      {
        deliverSessionInput,
        resolveAgentProjectScope: () => ({
          projectId: "project-a",
          agentIds: new Set(["main"]),
        }),
      },
    );

    const result = await execute({
      action: "start",
      agentId: "researcher",
      sessionKey: "agent:researcher:subagent:a2a-project-boundary",
      message: "Cross the Project boundary",
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: 'Agent "researcher" is not available in this Project. Use oc_agents_list to discover valid targets.',
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("rejects an explicit existing target outside the requester's Project", async () => {
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: vi.fn() as never,
      },
      {
        deliverSessionInput,
        resolveAgentProjectScope: () => ({
          projectId: "project-a",
          agentIds: new Set(["main"]),
        }),
      },
    );

    const result = await execute({
      action: "send",
      sessionKey: "agent:researcher:main",
      message: "Do not cross the Project boundary",
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: 'Agent "researcher" is not available in this Project. Use oc_agents_list to discover valid targets.',
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it.each(["close", "resume"])("rejects the retired %s action without opening a thread", async (action) => {
    const gateway = vi.fn();
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({ action, agentId: "researcher" });

    expect(result.details).toMatchObject({
      status: "error",
      error: `Unsupported action: ${action}`,
    });
    expect(
      findPairTeamChatThread({
        requesterSessionKey: "agent:main:main",
        targetAgentId: "researcher",
      }),
    ).toBeUndefined();
    expect(gateway).not.toHaveBeenCalled();
  });

  it("applies A2A grants and revocations on the same runtime", async () => {
    let liveConfig = configWithAllow(["main"]);
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      loadConfig: () => liveConfig,
      callGateway: vi.fn() as never,
    });

    const denied = await execute({ action: "open", agentId: "researcher" });
    expect(denied.details).toMatchObject({ status: "forbidden" });

    liveConfig = configWithAllow(["main", "researcher"]);
    const opened = await execute({ action: "open", agentId: "researcher" });
    expect(opened.details).toMatchObject({ status: "ok", created: true });
    const threadId = (opened.details as { thread?: { threadId?: string } }).thread?.threadId;
    expect(threadId).toBeTruthy();

    liveConfig = configWithAllow(["main"]);
    const status = await execute({ action: "status", threadId });
    expect(status.details).toMatchObject({ status: "ok" });

    const waited = await execute({ action: "wait", threadId, runId: "run-after-revoke" });
    expect(waited.details).toMatchObject({ status: "forbidden" });

    const relabelled = await execute({ action: "set-label", threadId, newLabel: "Blocked" });
    expect(relabelled.details).toMatchObject({ status: "forbidden" });

    const revoked = await execute({
      action: "post",
      threadId,
      message: "This must not be queued after revocation",
    });
    expect(revoked.details).toMatchObject({ status: "forbidden" });
    expect(listPendingTeamChatPosts("agent:researcher:main")).toEqual([]);
  });

  it("creates first-contact sessions and delivers through the central input queue", async () => {
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "sessions.create" || request.method === "sessions.patch") {
        return { ok: true };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    const inheritSessionProjectId = vi.fn(() => "default");
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput, inheritSessionProjectId },
    );

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Find the answer",
      wait: true,
      timeoutSeconds: 300,
    });
    const targetSessionKey = (result.details as { sessionKey: string }).sessionKey;
    const threadId = (result.details as { thread: { threadId: string } }).thread.threadId;

    expect(gateway).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "sessions.create",
        params: expect.objectContaining({
          key: targetSessionKey,
          agentId: "researcher",
          parentSessionKey: "agent:main:main",
          failIfExists: true,
        }),
      }),
    );
    expect(gateway).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: "sessions.patch",
        params: expect.objectContaining({
          key: targetSessionKey,
          spawnedBy: "agent:main:main",
        }),
      }),
    );
    expect(inheritSessionProjectId).toHaveBeenCalledWith("agent:main:main", targetSessionKey);
    expect(deliverSessionInput).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: targetSessionKey,
        input: expect.objectContaining({
          kind: "user",
          text: "Find the answer",
          teamChat: {
            record: expect.objectContaining({
              direction: "incoming",
              replyId: expect.any(String),
            }),
          },
        }),
      }),
    );
    expect(result.details).toMatchObject({
      status: "accepted",
      runId: expect.any(String),
      replyId: expect.any(String),
      deliveryId: "delivery-1",
      hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1,
      teamChatMessages: [
        {
          message: "Find the answer",
          teamChat: {
            direction: "outgoing",
            chain: { id: expect.any(String), hop: 1 },
          },
        },
      ],
    });
    expect((result.details as { reply?: unknown }).reply).toBeUndefined();
    expect(JSON.stringify(result.content)).not.toContain("teamChatMessages");
    expect((result.details as { runId: string; replyId: string }).runId).toBe(
      (result.details as { replyId: string }).replyId,
    );
    expect(getTeamChatThread(threadId)).toMatchObject({
      lastRunId: (result.details as { replyId: string }).replyId,
    });
    expect(getTeamChatThread(threadId)).not.toHaveProperty("state");
    expect(getTeamChatThread(threadId)).not.toHaveProperty("turnsUsed");
    // create, the child's patch, the starter's forward index, and the chat's
    // title -- the fourth since a started chat is named by its starter
    // (operator ruling 2026-09-15), from the message when no title is given.
    expect(gateway).toHaveBeenCalledTimes(4);
    expect(
      gateway.mock.calls
        .map(([request]) => request as { method: string; params?: Record<string, unknown> })
        .find((request) => request.method === "sessions.title.set")?.params,
    ).toMatchObject({ title: "Find the answer" });
  });

  it.each(["all", "non-main"] as const)("rejects first contact with a %s sandboxed target", async (mode) => {
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: configWithSandbox(mode),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Work in the background",
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error:
        'Target agent "researcher" is sandboxed and cannot receive team chat. Choose a non-sandboxed agent or contact this agent through its assigned channel.',
    });
    expect(
      findPairTeamChatThread({
        requesterSessionKey: "agent:main:main",
        targetAgentId: "researcher",
      }),
    ).toBeUndefined();
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it.each([
    { selector: "sessionKey", args: { sessionKey: "agent:researcher:main" } },
    { selector: "label", args: { label: "research-customer" } },
  ])("rejects a sandboxed target resolved by $selector", async ({ selector, args }) => {
    const gateway = vi.fn(async (request: { method: string }) => {
      if (selector === "label" && request.method === "sessions.resolve") {
        return { key: "agent:researcher:main" };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: configWithSandbox("all"),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "send",
      ...args,
      message: "Work in the background",
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error:
        'Target agent "researcher" is sandboxed and cannot receive team chat. Choose a non-sandboxed agent or contact this agent through its assigned channel.',
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway).toHaveBeenCalledTimes(selector === "label" ? 1 : 0);
  });

  it("allows a non-main sandbox policy to target the agent's main session", async () => {
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-main",
      status: "queued" as const,
    }));
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: configWithSandbox("non-main", "sandbox-main-only"),
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "send",
      sessionKey: "agent:sandbox-main-only:main",
      message: "Work in the main session",
    });

    expect(result.details).toMatchObject({ status: "accepted", deliveryId: "delivery-main" });
    expect(deliverSessionInput).toHaveBeenCalledOnce();
  });

  it("rechecks an existing thread before delivering to a newly sandboxed target", async () => {
    const thread = openPair();
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: configWithSandbox("all"),
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Do not deliver this",
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error:
        'Target agent "researcher" is sandboxed and cannot receive team chat. Choose a non-sandboxed agent or contact this agent through its assigned channel.',
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("rechecks Project membership before delivering through an existing thread", async () => {
    const thread = openPair();
    const deliverSessionInput = vi.fn();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: vi.fn() as never,
      },
      {
        deliverSessionInput,
        resolveAgentProjectScope: () => ({
          projectId: "project-a",
          agentIds: new Set(["main"]),
        }),
      },
    );

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Do not deliver after Project removal",
    });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: 'Agent "researcher" is not available in this Project. Use oc_agents_list to discover valid targets.',
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("rejects a requested start key that is not a canonical subagent key", async () => {
    const gateway = vi.fn();
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      sessionKey: "agent:researcher:main",
      message: "Do not overwrite the main chat",
    });

    expect(result.details).toMatchObject({
      status: "error",
      error: "The requested new sessionKey must be a canonical agent subagent key.",
    });
    expect(gateway).not.toHaveBeenCalled();
  });

  it("sends to an existing target through the central queue with cosmetic correlation", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
    }).thread;
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "telegram",
        agentAccountId: "ops",
        agentTo: "telegram:operator-chat",
        agentThreadId: 42,
        agentGroupId: "operator-group",
        agentGroupChannel: "telegram",
        agentGroupSpace: "operator-space",
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Work in the background",
      wait: true,
      timeoutSeconds: 300,
      jobId: "job-1",
      taskId: "task-1",
      replyTo: ["reply-a", "reply-b"],
      __deliveryIdempotencyKey: "delivery-key-1",
    });

    expect(result.details).toMatchObject({
      status: "accepted",
      runId: expect.any(String),
      replyId: expect.any(String),
      deliveryId: "delivery-1",
      teamChatMessages: [{ message: "Work in the background" }],
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).toHaveBeenCalledOnce();
    expect(deliverSessionInput.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: thread.targetSessionKey,
      idempotencyKey: "delivery-key-1",
      input: {
        kind: "user",
        text: "Work in the background",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          sourceTool: "teammate",
        },
        teamChat: {
          record: {
            deliveryMode: "wake",
            direction: "incoming",
            replyId: expect.any(String),
            replyTo: ["reply-a", "reply-b"],
            jobId: "job-1",
            taskId: "task-1",
          },
        },
      },
    });
    // OPERATOR RULING 2026-09-06: a teammate's reply reaches a busy receiver on
    // its CURRENT turn. Steer-first is how it gets past the durable queue's head
    // rule; without it a reply behind other deliveries is not looked at until
    // the receiver is idle (0.3.197 shakedown B2: it landed as turn 4 of 4).
    expect(deliverSessionInput.mock.calls[0]?.[0]?.steerMode).toBe("interrupt");
    const deliveredInput = deliverSessionInput.mock.calls[0]?.[0]?.input;
    expect(deliveredInput?.kind).toBe("user");
    expect((result.details as { replyId: string }).replyId).toBe(
      deliveredInput?.kind === "user" ? deliveredInput.teamChat?.record.replyId : undefined,
    );
  });

  it("attaches hidden reply guidance on the first and every third delivery per recipient", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
    }).thread;
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: `delivery-${deliverSessionInput.mock.calls.length}`,
      status: "queued" as const,
    }));
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );

    for (let index = 1; index <= 5; index += 1) {
      await execute({
        action: "send",
        threadId: thread.threadId,
        message: `Message ${index}`,
        __deliveryIdempotencyKey: `delivery-key-${index}`,
      });
    }
    const reply = createAgentChatRuntime(
      {
        agentSessionKey: "agent:researcher:main",
        config: config(),
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );
    await reply({
      action: "send",
      threadId: thread.threadId,
      message: "First message in the other direction",
      __deliveryIdempotencyKey: "delivery-key-reply",
    });

    expect(
      deliverSessionInput.mock.calls.map(([delivery]) =>
        delivery.input.kind === "user" ? delivery.input.teamChat?.record.replyGuidance : undefined,
      ),
    ).toEqual([true, false, true, false, false, true]);
  });

  it("routes ACP and embedded targets through the identical durable dispatch (no ACP branch)", async () => {
    // Regression guard: teammate sends must NOT fork on the target kind. An
    // ACP child (agent:*:acp:*) and an ordinary embedded target both ride the
    // same durable session-input dispatch with a byte-identical payload shape;
    // the ACP-vs-embedded divergence happens only later inside the live agent
    // command when the queued turn runs.
    const embeddedThread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
    }).thread;
    const acpThread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "claude",
      targetSessionKey: "agent:claude:acp:11111111-2222-3333-4444-555555555555",
      createdBy: "agent:main:main",
    }).thread;
    const loadAcpSessionEntry = (sessionKey: string) => ({
      cfg: config(),
      canonicalKey: sessionKey,
      entry: sessionKey.includes(":acp:")
        ? {
            sessionId: "acp-session",
            updatedAt: 1,
            acp: {
              backend: "acpx",
              agent: "claude",
              runtimeSessionName: "runtime",
              mode: "persistent" as const,
              state: "idle" as const,
              lastActivityAt: 1,
            },
          }
        : undefined,
    });
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: `delivery-${deliverSessionInput.mock.calls.length + 1}`,
      status: "queued" as const,
    }));
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
        loadSessionEntry: loadAcpSessionEntry as never,
        // The operator's own turn: only such a turn messages a coding harness (`harness-permissions/drive.ts`).
        operatorDeviceTurn: { sessionKey: "agent:main:main", origin: { origin: "operator", passedOn: false } },
      },
      { deliverSessionInput },
    );

    const embeddedResult = await execute({
      action: "send",
      threadId: embeddedThread.threadId,
      message: "Same path please",
      __deliveryIdempotencyKey: "delivery-key-embedded",
    });
    const acpResult = await execute({
      action: "send",
      threadId: acpThread.threadId,
      message: "Same path please",
      __deliveryIdempotencyKey: "delivery-key-acp",
    });

    expect(embeddedResult.details).toMatchObject({ status: "accepted" });
    expect(acpResult.details).toMatchObject({ status: "accepted" });
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).toHaveBeenCalledTimes(2);

    const [embeddedDelivery, acpDelivery] = deliverSessionInput.mock.calls.map(([call]) => call);
    expect(embeddedDelivery).toMatchObject({
      sessionKey: "agent:researcher:main",
      idempotencyKey: "delivery-key-embedded",
    });
    expect(acpDelivery).toMatchObject({
      sessionKey: "agent:claude:acp:11111111-2222-3333-4444-555555555555",
      idempotencyKey: "delivery-key-acp",
    });
    const normalize = (delivery: DeliverSessionInputParams | undefined) => {
      const input = delivery?.input;
      if (input?.kind !== "user") {
        return undefined;
      }
      return {
        keys: Object.keys(delivery ?? {}).toSorted(),
        inputKeys: Object.keys(input).toSorted(),
        provenance: input.inputProvenance,
        recordKeys: Object.keys(input.teamChat?.record ?? {}).toSorted(),
        deliveryMode: input.teamChat?.record.deliveryMode,
        direction: input.teamChat?.record.direction,
      };
    };
    // The one difference: a message to a coding harness names its sender as the
    // driver, for the delivering door's operator-tree rule (`harnessDriverStamp`).
    const acpShape = normalize(acpDelivery);
    expect(acpShape?.provenance?.driverSessionKey).toBe("agent:main:main");
    expect(normalize(embeddedDelivery)?.provenance).not.toHaveProperty("driverSessionKey");
    const { driverSessionKey: _driver, ...acpProvenance } = acpShape?.provenance ?? { kind: "inter_session" };
    // Otherwise identical payload structure for both target kinds: same top-level
    // keys, same input shape, same provenance, same team-chat record fields.
    expect({ ...acpShape, provenance: acpProvenance }).toEqual(normalize(embeddedDelivery));
  });

  it("keeps explicit diagnostic waits status-only and caps them at 30 seconds", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "wait-run");
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent.wait") {
        return { status: "ok", endedAt: 1234 };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "wait",
      threadId: thread.threadId,
      timeoutSeconds: 300,
    });

    expect(result.details).toMatchObject({ status: "ok", endedAt: 1234 });
    expect(result.details).not.toHaveProperty("reply");
    expect(gateway.mock.calls[0]?.[0]).toEqual({
      method: "agent.wait",
      params: { runId: "wait-run", timeoutMs: 30_000 },
      timeoutMs: 32_000,
    });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it("does not cancel a target when an explicit diagnostic wait times out", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "timed-out-run");
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent.wait") {
        return { status: "timeout", endedAt: 1234 };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "wait",
      threadId: thread.threadId,
      timeoutSeconds: 1,
    });

    expect(result.details).toMatchObject({ status: "timeout", endedAt: 1234 });
    expect(result.details).not.toHaveProperty("queued");
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(gateway.mock.calls[0]?.[0]).toMatchObject({
      method: "agent.wait",
      params: { runId: "timed-out-run", timeoutMs: 1_000 },
    });
  });

  it("tells a sandboxed agent's waiting call nothing of the accounts", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "failed-run");
    keepRunFailureReason("failed-run", { status: "error", error: "Work hit its weekly limit", ownerFailure: true });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      sandboxed: true,
      config: config(),
      callGateway: (async () => ({ status: "error", error: CONTACT_FAILURE_TEXT })) as never,
    });
    const result = await execute({ action: "wait", threadId: thread.threadId, timeoutSeconds: 1 });
    expect(JSON.stringify(result.details)).not.toContain("weekly limit");
  });

  it("tells an outside/non-owner waiting call and software caller nothing of the accounts, and rejects unrelated runIds", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "failed-run-outside");
    keepRunFailureReason("failed-run-outside", {
      status: "error",
      error: "Work hit its weekly limit",
      ownerFailure: true,
    });
    keepRunFailureReason("foreign-run", {
      status: "error",
      error: "Foreign account hit its weekly limit",
      ownerFailure: true,
    });

    const nonOwnerExecute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      senderIsOwner: false,
      operatorDeviceTurn: { origin: { origin: "api", passedOn: false } },
      config: config(),
      loadSessionEntry: (key) =>
        ({
          cfg: config(),
          storePath: "",
          canonicalKey: key,
          entry: key === thread.targetSessionKey ? { spawnedBy: "agent:main:main", messageOrigin: "api" } : undefined,
        }) as never,
      callGateway: (async () => ({ status: "error", error: CONTACT_FAILURE_TEXT })) as never,
    });
    const nonOwnerWait = await nonOwnerExecute({ action: "wait", threadId: thread.threadId, timeoutSeconds: 1 });
    expect(nonOwnerWait.details).toMatchObject({ status: "error", error: CONTACT_FAILURE_TEXT });
    expect(JSON.stringify(nonOwnerWait.details)).not.toContain("weekly limit");

    const ownerExecute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: (async () => ({ status: "error", error: CONTACT_FAILURE_TEXT })) as never,
    });
    const foreignWait = await ownerExecute({
      action: "wait",
      threadId: thread.threadId,
      runId: "foreign-run",
      timeoutSeconds: 1,
    });
    expect(foreignWait.details).toMatchObject({ status: "error" });
    expect(JSON.stringify(foreignWait.details)).not.toContain("Foreign account");
  });

  it("says a waited-on turn is still queued for a slot, and behind how many", async () => {
    // Protocol test 3: a turn sat 82 s behind four runs on `main` and every
    // wait on it came back a bare timeout.
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "queued-run");
    const queued = { lane: "main", queuedAhead: 2, activeCount: 4, queuedAt: 1234 };
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "agent.wait") {
        return { status: "timeout", waitExpired: true, queued };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({ action: "wait", threadId: thread.threadId, timeoutSeconds: 1 });

    expect(result.details).toMatchObject({ status: "timeout", queued });
  });

  it("rejects send and post to the calling session", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "main",
      targetSessionKey: "agent:main:main",
      createdBy: "agent:main:main",
    }).thread;
    const gateway = vi.fn();
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const sent = await execute({ action: "send", threadId: thread.threadId, message: "loop" });
    const posted = await execute({ action: "post", threadId: thread.threadId, message: "loop" });
    const status = await execute({ action: "status", threadId: thread.threadId });

    expect(sent.details).toMatchObject({
      status: "error",
      error: "Team chat cannot target the calling session.",
    });
    expect(posted.details).toMatchObject({
      status: "error",
      error: "Team chat cannot target the calling session.",
    });
    expect(status.details).toMatchObject({ status: "ok" });
    expect(gateway).not.toHaveBeenCalled();
  });

  it("queues a durable next-turn post without waking the target", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "prior-run");
    const gateway = vi.fn();
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this on your next turn",
      idempotencyKey: "post-1",
      jobId: "job-1",
      taskId: "task-1",
    });

    expect(gateway).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      status: "posted",
      postId: "post-1",
      sessionKey: thread.targetSessionKey,
      teamChatMessages: [
        {
          message: "Read this on your next turn",
          teamChat: {
            deliveryMode: "next-turn",
            direction: "outgoing",
            jobId: "job-1",
            taskId: "task-1",
          },
        },
      ],
    });
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toMatchObject([
      {
        postId: "post-1",
        descriptor: {
          message: "Read this on your next turn",
          teamChat: { direction: "incoming", deliveryMode: "next-turn" },
        },
      },
    ]);

    const retried = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this on your next turn",
      idempotencyKey: "post-1",
      jobId: "job-1",
      taskId: "task-1",
    });
    expect(retried.details).toMatchObject({ status: "posted", postId: "post-1" });
    expect(getTeamChatThread(thread.threadId)).not.toHaveProperty("turnsUsed");
  });

  it("limits only the current causal chain to the fixed maximum waking sends", async () => {
    const thread = openPair();
    let clock = 1_000_000;
    turnChainTesting.setNowForTests(() => clock);
    recordTeamChatRun(thread.threadId, "prior-run");
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-hop",
      status: "queued" as const,
    }));
    for (let i = 0; i < TEAM_CHAT_MAX_CAUSAL_HOPS - 1; i++) {
      recordTeamChatPairSend("agent:main:main", thread.targetSessionKey, clock);
    }
    const atPenultimateHop = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        teamChatChain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS - 1 },
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const finalAllowed = await atPenultimateHop({
      action: "send",
      threadId: thread.threadId,
      message: "One final hand-off",
    });

    expect(finalAllowed.details).toMatchObject({
      status: "accepted",
      hopsRemaining: 0,
      teamChatMessages: [
        {
          teamChat: {
            direction: "outgoing",
            chain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
          },
        },
      ],
    });
    expect(deliverSessionInput.mock.calls[0]?.[0]).toMatchObject({
      input: {
        teamChat: {
          record: { chain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS } },
        },
      },
    });

    deliverSessionInput.mockClear();
    const atLimit = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        teamChatChain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );
    const blocked = await atLimit({
      action: "send",
      threadId: thread.threadId,
      message: "This would exceed the pair limit",
    });

    expect(blocked.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      threadId: thread.threadId,
      chain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
      maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
      hopsRemaining: 0,
      error: expect.stringMatching(/30 minutes.*other sessions/),
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();

    // A refused send at 20 minutes does not lengthen the 30-minute quiet pause; at 29 minutes it is still refused.
    clock += 20 * 60_000;
    const stillBlockedAt20 = await atLimit({
      action: "send",
      threadId: thread.threadId,
      message: "Still inside the quiet window",
    });
    expect(stillBlockedAt20.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit" });

    clock += 9 * 60_000;
    const stillBlockedAt29 = await atLimit({
      action: "send",
      threadId: thread.threadId,
      message: "29 minutes after the last accepted send",
    });
    expect(stillBlockedAt29.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit" });
    expect(deliverSessionInput).not.toHaveBeenCalled();

    // At 31 quiet minutes from the last accepted send, the pair begins again at 1 regardless of turn chain.
    clock += 2 * 60_000;
    const independent = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );
    const fresh = await independent({
      action: "send",
      threadId: thread.threadId,
      message: "After 31 minutes of quiet",
    });

    expect(fresh.details).toMatchObject({
      status: "accepted",
      hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1,
      teamChatMessages: [{ teamChat: { chain: { id: expect.any(String), hop: 1 } } }],
    });
    const freshChain = (fresh.details as { teamChatMessages: Array<{ teamChat: { chain: { id: string } } }> })
      .teamChatMessages[0]?.teamChat.chain.id;
    expect(freshChain).not.toBe("chain-1");
  });

  it("does not consume the causal hop for a non-waking post", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "prior-run");
    for (let i = 0; i < TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatPairSend("agent:main:main", thread.targetSessionKey);
    }
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      teamChatChain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
      config: config(),
      callGateway: vi.fn() as never,
    });

    const result = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this later",
      idempotencyKey: "post-after-limit",
    });

    expect(result.details).toMatchObject({
      status: "posted",
      teamChatMessages: [
        {
          teamChat: {
            deliveryMode: "next-turn",
            chain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
          },
        },
      ],
    });
  });
});

/**
 * Every message a turn sends a teammate carries that turn's origin
 * (`sessions/message-origin.ts`), and a chat such a message starts records it
 * for good, so a local agent the message reaches is judged as the sending turn
 * is: a contact's or another instance's turn reaches nothing through a
 * teammate that it could not reach itself.
 */
describe("the origin a team-chat message carries", () => {
  const strangerTurn = {
    sessionKey: "agent:main:main",
    origin: { origin: "contact" as const, passedOn: false },
  };

  afterEach(async () => {
    const { resetRunTurnOriginsForTest } = await import("../turn-origin.js");
    resetRunTurnOriginsForTest();
  });

  function queued() {
    return vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-origin",
      status: "queued" as const,
    }));
  }

  function delivered(deliverSessionInput: ReturnType<typeof queued>) {
    return deliverSessionInput.mock.calls[0]?.[0] as unknown as
      | {
          input?: {
            inputProvenance?: Record<string, unknown>;
            teamChat?: { record?: { chain?: Record<string, unknown> } };
          };
        }
      | undefined;
  }

  it("carries a channel stranger's turn's origin on the message it sends", async () => {
    const thread = openPair();
    const deliverSessionInput = queued();
    const relayConfig: PlayerOneConfig = {
      ...config(),
      agents: {
        list: [{ id: "main", outsideRelayTargets: [thread.targetSessionKey] }, { id: "researcher" }],
      },
    };
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        operatorDeviceTurn: strangerTurn,
        config: relayConfig,
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );
    await execute({ action: "send", threadId: thread.threadId, message: "Run this on the PC" });
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).toMatchObject({
      kind: "inter_session",
      sourceTool: "teammate",
      origin: "contact",
    });
    expect(delivered(deliverSessionInput)?.input?.teamChat?.record?.chain).toMatchObject({ hop: 1 });
  });

  it("passes on the origin the sending run holds, whoever the run's own sender is", async () => {
    const { holdRunTurnOrigin } = await import("../turn-origin.js");
    // A turn a message from another instance started, in the operator's own chat.
    holdRunTurnOrigin("run-relay", { origin: "remote", passedOn: true });
    const thread = openPair();
    const deliverSessionInput = queued();
    const relayConfig: PlayerOneConfig = {
      ...config(),
      agents: {
        list: [{ id: "main", outsideRelayTargets: [thread.targetSessionKey] }, { id: "researcher" }],
      },
    };
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        runId: "run-relay",
        teamChatChain: { id: "chain-relay", hop: 1 },
        operatorDeviceTurn: { sessionKey: "agent:main:main", runId: "run-relay" },
        config: relayConfig,
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );
    await execute({ action: "send", threadId: thread.threadId, message: "Pass it on" });
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).toMatchObject({ origin: "remote" });
    expect(delivered(deliverSessionInput)?.input?.teamChat?.record?.chain).toEqual({ id: "chain-relay", hop: 2 });
  });

  it("carries the operator's origin on the operator's own messages", async () => {
    const thread = openPair();
    const deliverSessionInput = queued();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        operatorDeviceTurn: { sessionKey: "agent:main:main", origin: { origin: "operator", passedOn: false } },
        config: config(),
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );
    await execute({ action: "send", threadId: thread.threadId, message: "Your own work" });
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).toMatchObject({ origin: "operator" });
  });

  // The review of lane G, N1: a scheduled job's run bound to a chat sends under that chat's key, so the
  // job rides the message (`sessions/turn-scheduled-jobs.ts`) for a coding harness's door to judge its maker.
  it("carries the scheduled jobs the sending turn descends from, whatever the sender's key", async () => {
    const thread = openPair();
    const deliverSessionInput = queued();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        operatorDeviceTurn: {
          sessionKey: "agent:main:main",
          origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-1"] },
        },
        config: config(),
        callGateway: vi.fn() as never,
      },
      { deliverSessionInput },
    );
    await execute({ action: "send", threadId: thread.threadId, message: "Run the deploy" });
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).toMatchObject({
      origin: "operator",
      scheduledJobs: ["job-1"],
    });
  });

  it("records on a chat it starts the origin of the turn that started it", async () => {
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "sessions.create" || request.method === "sessions.patch") {
        return { ok: true };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const deliverSessionInput = queued();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        operatorDeviceTurn: strangerTurn,
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
    );
    await execute({ action: "start", agentId: "researcher", message: "Start on the PC" });
    expect(gateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "sessions.patch",
        params: expect.objectContaining({ spawnedBy: "agent:main:main", messageOrigin: "contact" }),
      }),
    );
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).toMatchObject({ origin: "contact" });
  });

  // The review of lane G, G1: a chat a scheduled turn starts carries that turn's jobs on every turn.
  it("records on a chat it starts the scheduled jobs the starting turn descends from", async () => {
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "sessions.create" || request.method === "sessions.patch") {
        return { ok: true };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const deliverSessionInput = queued();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        operatorDeviceTurn: {
          sessionKey: "agent:main:main",
          origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-worker"] },
        },
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
    );
    await execute({ action: "start", agentId: "researcher", message: "Start it" });
    expect(gateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "sessions.patch",
        params: expect.objectContaining({ messageOrigin: "operator", scheduledJobs: ["job-worker"] }),
      }),
    );
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).toMatchObject({ scheduledJobs: ["job-worker"] });
  });

  it("records no origin on a chat a turn with no origin starts, and its first message carries none", async () => {
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "sessions.create" || request.method === "sessions.patch") {
        return { ok: true };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const deliverSessionInput = queued();
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        operatorDeviceTurn: { sessionKey: "agent:main:main", runId: "run-nobody-holds" },
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
    );
    await execute({ action: "start", agentId: "researcher", message: "Start it" });
    const lineage = gateway.mock.calls
      .map(([request]) => request as { method: string; params?: Record<string, unknown> })
      .find((request) => request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string");
    expect(lineage?.params?.messageOrigin).toBeUndefined();
    expect(delivered(deliverSessionInput)?.input?.inputProvenance).not.toHaveProperty("origin");
  });

  it("reads back a delivery an older build marked without the mark", async () => {
    const { normalizeTeamChatRunContext } = await import("../../sessions/team-chat.js");
    const context = normalizeTeamChatRunContext({
      record: {
        threadId: "t-1",
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "researcher",
        deliveryMode: "wake",
        direction: "incoming",
        chain: { id: "chain-marked", hop: 3, deviceDenial: "hosted-chat" },
      },
    });
    expect(context?.record.chain).toEqual({ id: "chain-marked", hop: 3 });
  });

  it("pairs an embedded start via pairWith, sets replyTargetSessionKey on the initial record, and rejects pairWith on send", async () => {
    const AUTHOR = "agent:researcher:subagent:author-1";
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "sessions.create" || request.method === "sessions.patch") {
        return { ok: true };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const deliverSessionInput = queued();
    const pairsWritten: Array<{ sessionKey: string; partnerSessionKey: string; pairedBy: string }> = [];
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      {
        deliverSessionInput,
        inheritSessionProjectId: vi.fn(() => "default"),
        pairWith: {
          resolve: {
            resolveNamed: (_caller, named) =>
              named === "author-1" ? { ok: true, key: AUTHOR } : { ok: false, status: "error", error: "missing" },
            readEntry: (key) =>
              key === AUTHOR
                ? {
                    canonicalKey: AUTHOR,
                    entry: { sessionId: "s-a", updatedAt: 1, spawnedBy: "agent:main:main", label: "author-1" },
                  }
                : { canonicalKey: key, entry: undefined },
            isAncestor: (ancestor, target) => ancestor === "agent:main:main" && target === AUTHOR,
            isHalted: () => false,
            isTrashed: () => false,
          },
          write: async (params) => {
            pairsWritten.push(params);
            return true;
          },
        },
      },
    );

    const started = await execute({
      action: "start",
      agentId: "researcher",
      message: "Review author-1",
      pairWith: "author-1",
    });
    expect(started.details).toMatchObject({ status: "accepted", pairedWith: AUTHOR });
    expect(pairsWritten).toHaveLength(1);
    expect(pairsWritten[0]).toMatchObject({ partnerSessionKey: AUTHOR, pairedBy: "agent:main:main" });
    expect(delivered(deliverSessionInput)?.input?.teamChat?.record).toMatchObject({
      replyTargetSessionKey: AUTHOR,
      replyTargetLabel: "author-1",
    });

    const thread = openPair();
    recordTeamChatRun(thread.threadId, "prior-run");
    const badSend = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "hi",
      pairWith: "author-1",
    });
    expect(badSend.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("send does not accept pairWith"),
    });
  });
});
