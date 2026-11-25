/**
 * A coding harness's `teammate` headline on its session MCP (`session-agent-tools.ts`): a line another session and
 * its model read, so it is masked of the stored secrets the harness may have read as its message is, by the VALUE
 * (a secret with no shape a pattern would catch), and not only by a secret's shape.
 * The fixtures are `session-agent-tools.test.ts`'s.
 */

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentToolDoorInput } from "../../gateway/agent-tool-door.js";
import type { McpSessionActor } from "../session-actor.js";
import { runMcpSessionTool } from "../tool-runner.js";
import { buildSessionAgentTools, type SessionAgentToolDeps } from "./session-agent-tools.js";

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const cfg = { agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;
const RESERVED = new Set(["manager_respond", "journal", "lock", "context_search"]);
const operatorTurn = { runId: "run-1", origin: { origin: "operator" as const, passedOn: false } };

// A stored secret with no shape to catch: only its exact value gives it away.
const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere

function actorFor(): McpSessionActor {
  return {
    logId: "credential=hs_test",
    sessionKey: HARNESS,
    starterSessionKey: "agent:main:main",
    agentId: "main",
    speakerKey: HARNESS,
    requireStanding: () => "lc-harness",
    turn: () => operatorTurn,
  };
}

function teammateTool(execute: AnyAgentTool["execute"]): AnyAgentTool {
  return {
    name: "teammate",
    label: "teammate",
    description: "the teammate tool",
    parameters: {
      type: "object",
      properties: { message: { type: "string" }, headline: { type: "string" }, sessionKey: { type: "string" } },
      required: ["message"],
    },
    execute,
  } as AnyAgentTool;
}

function depsServing(tool: AnyAgentTool): SessionAgentToolDeps {
  return {
    loadConfig: () => cfg,
    openDoor: (_input: AgentToolDoorInput) => ({ ok: true, agentId: "claude", tools: [tool] }),
    invoke: async (call) => ({ ok: true, result: await call.tool.execute(call.toolCallId, call.args) }),
    sandboxed: () => false,
    chainOf: () => undefined,
    halted: () => false,
    vaultTool: () => null,
    harnessOf: () => ({ readOnly: false }),
    secretValues: async (key) => (key === HARNESS ? [STORED] : []),
  };
}

async function sendThrough(args: Record<string, unknown>) {
  const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "sent" }], details: {} }));
  const actor = actorFor();
  const tools = buildSessionAgentTools(actor, RESERVED, depsServing(teammateTool(execute)));
  const tool = tools.find((entry) => entry.name === "teammate");
  if (!tool) {
    throw new Error("teammate is not served");
  }
  await runMcpSessionTool({ tool, actor, args: z.object(tool.inputSchema).parse(args) });
  return execute;
}

describe("a harness's teammate headline on its session MCP", () => {
  it("is masked of a stored secret's value, beside its message", async () => {
    const execute = await sendThrough({
      message: `The key is ${STORED}.`,
      headline: `Key ${STORED} is live`,
      sessionKey: "agent:main:main",
    });
    expect(execute).toHaveBeenCalledWith(expect.any(String), {
      message: "The key is [masked].",
      headline: "Key [masked] is live",
      sessionKey: "agent:main:main",
    });
  });

  it("is masked when the message holds no secret at all", async () => {
    const execute = await sendThrough({ message: "Done.", headline: `Rotated ${STORED}` });
    expect(execute).toHaveBeenCalledWith(expect.any(String), { message: "Done.", headline: "Rotated [masked]" });
  });
});
