import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

const KNOWN = "anthropic/claude-known-4";

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests, openTeamChatThread } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-model-pin-"));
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
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

function harness(options?: { refuseModel?: string; refuseAuto?: boolean }) {
  const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
    if (request.method === "sessions.patch") {
      // Auto is refused by throwing, as sessions.patch refuses an invalid patch.
      if (options?.refuseAuto && request.params?.autoModel === true) {
        throw new Error("Auto needs a decision model connected (Admin, Decision Models)");
      }
      // The gateway refuses a pin on the RESULT rather than by throwing
      // (#488 and the agent-catalogue arm beside it), which is exactly the
      // shape a caller can miss.
      const named = request.params?.model;
      if (options?.refuseModel && named === options.refuseModel) {
        return {
          modelRefused: {
            candidate: options.refuseModel,
            message: `Model "${options.refuseModel}" is not in this instance's model catalogue, so the agent's pin was refused rather than substituted. Use models(action=list) to pick one that is.`,
          },
        };
      }
      return { ok: true };
    }
    if (request.method === "sessions.create" || request.method === "sessions.delete") {
      return { ok: true };
    }
    throw new Error(`unexpected method ${request.method}`);
  });
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config: config(), callGateway: gateway as never },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  return { gateway, deliverSessionInput, execute };
}

function patchCall(gateway: ReturnType<typeof harness>["gateway"]) {
  const call = gateway.mock.calls.find(([request]) => (request as { method: string }).method === "sessions.patch");
  return (call?.[0] as { params: Record<string, unknown> } | undefined)?.params;
}

/** When the patch ran, in the run's own call order. */
function patchOrder(gateway: ReturnType<typeof harness>["gateway"]) {
  const index = gateway.mock.calls.findIndex(
    ([request]) => (request as { method: string }).method === "sessions.patch",
  );
  return index === -1 ? Number.POSITIVE_INFINITY : gateway.mock.invocationCallOrder[index];
}

describe("teammate action=start — the model and effort the starter names", () => {
  it("pins the new session exactly as the dashboard would, and says the agent chose it", async () => {
    const { gateway, deliverSessionInput, execute } = harness();

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Find the answer",
      model: KNOWN,
      effort: "high",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    // The SAME field and the same handler the operator's picker writes.
    expect(patchCall(gateway)).toMatchObject({
      model: KNOWN,
      thinkingLevel: "high",
      initiatedBy: "agent",
    });
    // And the message still went out on the same call.
    expect(deliverSessionInput).toHaveBeenCalledTimes(1);
    // STARTS pinned, which is the operator's ruling in three words: the pin is
    // written before the first delivery, so the teammate's very first turn
    // already resolves `session-pin` and it never has to switch itself. A pin
    // that landed after delivery would leave the first turn on the wrong model
    // and be invisible in every assertion above.
    expect(patchOrder(gateway)).toBeLessThan(deliverSessionInput.mock.invocationCallOrder[0]);
  });

  it("carries a model on its own, with no effort", async () => {
    const { gateway, execute } = harness();
    await execute({ action: "start", agentId: "researcher", message: "hi", model: KNOWN });
    const patch = patchCall(gateway);
    expect(patch).toMatchObject({ model: KNOWN, initiatedBy: "agent" });
    expect(patch).not.toHaveProperty("thinkingLevel");
  });

  it("carries an effort on its own, with no model", async () => {
    const { gateway, execute } = harness();
    await execute({ action: "start", agentId: "researcher", message: "hi", effort: "minimal" });
    const patch = patchCall(gateway);
    expect(patch).toMatchObject({ thinkingLevel: "minimal", initiatedBy: "agent" });
    expect(patch).not.toHaveProperty("model");
  });

  it("pins nothing when the starter names nothing", async () => {
    const { gateway, execute } = harness();
    await execute({ action: "start", agentId: "researcher", message: "hi" });
    const patch = patchCall(gateway);
    expect(patch).toMatchObject({ spawnedBy: "agent:main:main" });
    expect(patch).not.toHaveProperty("model");
    expect(patch).not.toHaveProperty("thinkingLevel");
    expect(patch).not.toHaveProperty("initiatedBy");
  });

  it("starts the new chat on Auto, pinning nothing itself", async () => {
    const { gateway, deliverSessionInput, execute } = harness();
    const result = await execute({ action: "start", agentId: "researcher", message: "Plan the migration", auto: true });
    expect(result.details).toMatchObject({ status: "accepted" });
    const patch = patchCall(gateway);
    expect(patch).toMatchObject({ autoModel: true });
    expect(patch).not.toHaveProperty("model");
    expect(patch).not.toHaveProperty("thinkingLevel");
    // Marked before the first delivery, so the first turn is the one that asks.
    expect(patchOrder(gateway)).toBeLessThan(deliverSessionInput.mock.invocationCallOrder[0]);
  });

  // The schema takes any word since a harness agent's levels are its harness's (Claude Code's `max`, OpenCode's variants):
  // an Arc agent's start still takes only Arc's levels, refused before anything exists.
  it("refuses an effort that is no level of Arc's before anything is created", async () => {
    const { gateway, execute } = harness();
    const result = await execute({ action: "start", agentId: "researcher", message: "hi", effort: "turbo" });
    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error: string }).error).toContain('Effort level "turbo" is not a level');
    expect(gateway).not.toHaveBeenCalled();
  });

  it("refuses auto beside a model or effort before anything is created", async () => {
    const { gateway, execute } = harness();
    for (const named of [{ model: KNOWN }, { effort: "high" }]) {
      const result = await execute({ action: "start", agentId: "researcher", message: "hi", auto: true, ...named });
      expect(result.details).toMatchObject({ status: "error" });
      expect((result.details as { error: string }).error).toContain("auto chooses the model and the effort");
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it("rolls the session back when Auto is refused, and delivers nothing", async () => {
    const { gateway, deliverSessionInput, execute } = harness({ refuseAuto: true });
    const result = await execute({ action: "start", agentId: "researcher", message: "hi", auto: true });
    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error: string }).error).toContain("decision model");
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway.mock.calls.some(([request]) => (request as { method: string }).method === "sessions.delete")).toBe(
      true,
    );
  });

  it("relays a refused pin BY NAME, delivers nothing, and rolls the session back", async () => {
    const refuseModel = "anthropic/claude-imaginary-9";
    const { gateway, deliverSessionInput, execute } = harness({ refuseModel });

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Find the answer",
      model: refuseModel,
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error: string }).error).toContain("claude-imaginary-9");
    expect((result.details as { error: string }).error).toContain("rather than substituted");
    // The refusal rode the result rather than throwing, so the danger was a
    // teammate started on a model nobody picked. Nothing was delivered, and
    // the half-made session was deleted.
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway.mock.calls.some(([request]) => (request as { method: string }).method === "sessions.delete")).toBe(
      true,
    );
  });

  it("refuses an unreadable effort by name before anything is created", async () => {
    const { gateway, deliverSessionInput, execute } = harness();

    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Find the answer",
      effort: "enormous",
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error: string }).error).toContain("enormous");
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("refuses model and effort on send, naming where they belong instead", async () => {
    const thread = openTeamChatThread({
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      createdBy: "agent:main:main",
    }).thread;
    const { gateway, deliverSessionInput, execute } = harness();

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "second message",
      model: KNOWN,
    });

    expect(result.details).toMatchObject({ status: "error" });
    // Both halves of the sentence: where a model IS chosen, and where a live
    // session changes its own.
    expect((result.details as { error: string }).error).toContain("action=start");
    expect((result.details as { error: string }).error).toContain("models(action=switch)");
    expect(patchCall(gateway)).toBeUndefined();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });
});
