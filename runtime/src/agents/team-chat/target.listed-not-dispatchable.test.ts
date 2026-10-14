/**
 * An agent the roster lists is never refused as unknown.
 *
 * v0.3.280 shakedown: a teammate call to an agent `agents_list` shows with
 * `dispatchable: false` was answered `Unknown agent "<id>". Use oc_agents_list
 * to discover valid targets.`, which sends the caller back to the roster that
 * listed it. The refusal now says the agent is listed and why it cannot take
 * messages, in the roster's own words.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { systemAgentDispatchBlock } from "../policy/system-agents.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-listed-"));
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

const cfg = {
  agents: { list: [{ id: "main" }, { id: "engram" }, { id: "passthrough" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

async function startWith(agentId: string) {
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config: cfg, callGateway: (async () => ({})) as never },
    { deliverSessionInput: async () => ({ ok: true }) as never },
  );
  return (await execute({ action: "start", agentId, message: "hello" })).details as { status?: string; error?: string };
}

describe("a listed agent that cannot take messages", () => {
  for (const agentId of ["engram", "passthrough"]) {
    it(`says ${agentId} is on the roster and why it cannot take messages`, async () => {
      const details = await startWith(agentId);

      expect(details.status).toBe("error");
      expect(details.error).toContain(`Agent "${agentId}" is on the roster but cannot take team chat messages.`);
      expect(details.error).toContain(systemAgentDispatchBlock(agentId) ?? "missing reason");
      expect(details.error).not.toContain("Unknown agent");
    });
  }

  it("still calls an agent nobody registered unknown", async () => {
    const details = await startWith("scout");

    expect(details.error).toBe('Unknown agent "scout". Use oc_agents_list to discover valid targets.');
  });
});
