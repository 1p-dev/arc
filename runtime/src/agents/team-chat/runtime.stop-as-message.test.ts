import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/** A teammate message that is only `/stop` is refused, with the way to stop a session, and never delivered as text. */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-stop-"));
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

async function send(message: string) {
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    {
      agentSessionKey: "agent:main:main",
      config: {
        agents: { list: [{ id: "main" }, { id: "researcher" }] },
        tools: { sessions: { visibility: "all" } },
      } as PlayerOneConfig,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
    },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  const result = await execute({ action: "send", sessionKey: "agent:researcher:main", message });
  return { details: result.details, deliverSessionInput };
}

describe("a teammate message that is only /stop", () => {
  it.each(["/stop", "  /STOP \n", "/stop."])("is refused and not delivered: %j", async (message) => {
    const { details, deliverSessionInput } = await send(message);
    expect(details).toMatchObject({ status: "error", error: expect.stringContaining("oc_subagents") });
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it.each(["Please stop the roll now.", "The /stop command is broken.", "/stop the roll"])(
    "is sent when it says more: %j",
    async (message) => {
      const { details, deliverSessionInput } = await send(message);
      expect(details).toMatchObject({ status: "accepted" });
      expect(deliverSessionInput).toHaveBeenCalledTimes(1);
    },
  );
});
