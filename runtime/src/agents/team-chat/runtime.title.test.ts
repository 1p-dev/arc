import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * What `teammate action=start` calls the chat it creates.
 *
 * The same two fields the subagent and ACP spawns take, resolved by the same
 * module, so a chat started by a teammate is named like any other helper chat.
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-title-"));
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

function harness() {
  const gateway = vi.fn(async (_request: { method: string; params?: Record<string, unknown> }) => ({ ok: true }));
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config: config(), callGateway: gateway as never },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  return { gateway, execute };
}

type GatewayCall = { method: string; params?: Record<string, unknown> };

function paramsOf(gateway: ReturnType<typeof harness>["gateway"], method: string): Array<Record<string, unknown>> {
  return gateway.mock.calls
    .map(([request]) => request as GatewayCall)
    .filter((request) => request.method === method)
    .map((request) => request.params ?? {});
}

describe("teammate action=start -- the title and description the starter gives", () => {
  it("writes both on the chat it creates", async () => {
    const { gateway, execute } = harness();
    const result = await execute({
      action: "start",
      agentId: "researcher",
      message: "Have a look at the settings page, it flashes on load.",
      title: "Working on UI",
      description: "Rebuilding the settings page so it loads without a flash.",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(paramsOf(gateway, "sessions.patch")[0]).toMatchObject({
      spawnedBy: "agent:main:main",
      description: "Rebuilding the settings page so it loads without a flash.",
    });
    expect(paramsOf(gateway, "sessions.title.set")).toEqual([
      expect.objectContaining({ title: "Working on UI", source: "auto" }),
    ]);
  });

  it("names an untitled chat after the first line of the message", async () => {
    const { gateway, execute } = harness();
    await execute({
      action: "start",
      agentId: "researcher",
      message: "Chase the login bug\nStart with the session cookie.",
    });
    expect(paramsOf(gateway, "sessions.title.set")).toEqual([
      expect.objectContaining({ title: "Chase the login bug", source: "auto" }),
    ]);
    expect(paramsOf(gateway, "sessions.patch")[0]).not.toHaveProperty("description");
  });

  it("refuses a title on action=send, and says where it belongs", async () => {
    const { execute } = harness();
    const result = await execute({
      action: "send",
      sessionKey: "agent:researcher:chat:one",
      message: "hi",
      title: "Working on UI",
    });
    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("send does not accept title"),
    });
  });
});
