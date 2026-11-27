import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { validateSessionsPatchParams } from "../../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../../gateway/sessions-patch.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";

// teammate action=start can give the session it creates its compaction
// settings, idle included, and the session has them before its first message
// (session-compaction-strategies, task 5.3). The gateway here runs the real
// writer's checks and applier against an in-memory store.

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");

let tempDir = "";

beforeEach(() => {
  // The operator's turn and a channel contact's, as their runs hold them from
  // the start (`agents/turn-origin.ts`).
  resetRunTurnOriginsForTest();
  holdRunTurnOrigin("run-start", { origin: "operator", passedOn: false });
  holdRunTurnOrigin("run-contact", { origin: "contact", passedOn: false });
  // A lead's turn woken by a teammate message from a turn that a customer ticket woke: the outside label passed on.
  holdRunTurnOrigin("run-relayed", { origin: "contact", passedOn: true });
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-compaction-"));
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
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "researcher" }] },
    tools: { sessions: { visibility: "all" } },
  } as PlayerOneConfig;
}

type TurnFacts = {
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
};

/** The operator's own turn in the web chat, as the embedded run describes it. */
const OPERATOR_TURN: TurnFacts = {
  sandboxed: false,
  runId: "run-start",
  senderIsOwner: true,
  ownerAuthoritySource: "connection",
};

function harness(options?: { refuseCompaction?: boolean; turn?: TurnFacts; sessionKey?: string }) {
  const store: Record<string, SessionEntry> = {};
  const gateway = vi.fn(async (request: { method: string; params: Record<string, unknown> }) => {
    const key = typeof request.params.key === "string" ? request.params.key : "";
    if (request.method === "sessions.create") {
      store[key] = { sessionId: `s-${Object.keys(store).length + 1}`, updatedAt: 1 };
      return { ok: true };
    }
    if (request.method === "sessions.patch") {
      if (options?.refuseCompaction && request.params.compaction !== undefined) {
        throw new Error("the store refused the write");
      }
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
      return { ok: true };
    }
    if (request.method === "sessions.delete") {
      delete store[key];
      return { ok: true };
    }
    return { ok: true };
  });
  const rowsAtDelivery: Array<SessionEntry | undefined> = [];
  const deliverSessionInput = vi.fn(async (params: DeliverSessionInputParams) => {
    rowsAtDelivery.push(structuredClone(store[params.sessionKey]));
    return { deliveryId: "delivery-1", status: "queued" as const };
  });
  const execute = createAgentChatRuntime(
    {
      agentSessionKey: options?.sessionKey ?? "agent:main:main",
      config: config(),
      callGateway: gateway as never,
      ...OPERATOR_TURN,
      ...options?.turn,
    },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  return { store, gateway, deliverSessionInput, rowsAtDelivery, execute };
}

const methods = (gateway: ReturnType<typeof harness>["gateway"]) =>
  gateway.mock.calls.map(([request]) => (request as { method: string }).method);

describe("teammate action=start with compaction settings", () => {
  it("gives a session started with idle on its settings before its first message", async () => {
    const { deliverSessionInput, rowsAtDelivery, execute } = harness();

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Keep the index current",
      compaction: { idle: { enabled: true }, summary: { percent: 20 } },
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(deliverSessionInput).toHaveBeenCalledTimes(1);
    expect(rowsAtDelivery[0]?.compaction).toEqual({ summary: { percent: 20 }, idle: { enabled: true } });
  });

  it("writes them as the agent's, on the patch that records the parentage", async () => {
    const { gateway, execute } = harness();

    await execute({ action: "start", agentId: "researcher", message: "hi", compaction: { trigger: "full" } });

    const patch = gateway.mock.calls
      .map(([request]) => request as { method: string; params: Record<string, unknown> })
      .find((request) => request.method === "sessions.patch" && "spawnedBy" in request.params);
    expect(patch?.params).toMatchObject({
      spawnedBy: "agent:main:main",
      compaction: { trigger: "full" },
      initiatedBy: "agent",
    });
  });

  it("refuses a value out of range before any session exists", async () => {
    const { gateway, deliverSessionInput, execute } = harness();

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "hi",
      compaction: { idle: { enabled: true, percent: 101 } },
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toContain("compaction.idle.percent");
    expect(methods(gateway)).not.toContain("sessions.create");
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("rolls the new session back when the settings cannot be written", async () => {
    const { store, gateway, deliverSessionInput, execute } = harness({ refuseCompaction: true });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "hi",
      compaction: { idle: { enabled: true } },
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect(methods(gateway)).toContain("sessions.delete");
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(Object.keys(store).filter((key) => key.includes("researcher"))).toEqual([]);
  });

  it("refuses them for a turn from outside this installation, before any session exists", async () => {
    // A channel contact's turn: not the owner's, by the owner-authority resolver.
    const { gateway, deliverSessionInput, execute } = harness({
      turn: { runId: "run-contact", senderIsOwner: false, ownerAuthoritySource: "none" },
    });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "hi",
      compaction: { idle: { enabled: true } },
    });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(String((result.details as { error?: string }).error)).toContain("from outside this installation");
    expect(methods(gateway)).not.toContain("sessions.create");
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  // T-7b765b4d77f5: a teammate message stamps the sending turn's origin, so a lead woken from a chain that began
  // outside could not set its helper's compaction. What a helper costs follows whoever may start it.
  it("lets an inside agent set them in a turn a teammate message passed an outside label on to", async () => {
    const { store, execute } = harness({
      turn: { runId: "run-relayed", senderIsOwner: false, ownerAuthoritySource: "none" },
    });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "hi",
      compaction: { idle: { enabled: true, percent: 35 } },
    });

    expect((result.details as { status?: string }).status).not.toBe("forbidden");
    const started = Object.values(store).find((row) => row.compaction !== undefined);
    expect(started?.compaction).toMatchObject({ idle: { enabled: true, percent: 35 } });
  });

  it("still refuses them in a contact's own chat, even with the label passed on", async () => {
    const { gateway, execute } = harness({
      sessionKey: "agent:main:telegram:direct:555",
      turn: { runId: "run-relayed", senderIsOwner: false, ownerAuthoritySource: "none" },
    });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "hi",
      compaction: { idle: { enabled: true } },
    });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(methods(gateway)).not.toContain("sessions.create");
  });

  it("refuses them for a turn that cannot show its run's facts", async () => {
    const { gateway, execute } = harness({ turn: { runId: undefined } });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "hi",
      compaction: { idle: { enabled: true } },
    });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(methods(gateway)).not.toContain("sessions.create");
  });

  it("is refused on send, which creates no session", async () => {
    const { execute } = harness();

    const result = await execute({
      action: "send",
      sessionKey: "agent:researcher:subagent:existing",
      message: "hi",
      compaction: { idle: { enabled: true } },
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toContain("does not accept compaction");
  });
});
