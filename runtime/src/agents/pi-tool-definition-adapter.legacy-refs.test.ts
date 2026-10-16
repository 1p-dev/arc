/**
 * A ref written before the rename reaches the tool as this build writes it.
 *
 * mai, 2026-10-16 08:00 Malta: the morning briefing, a scheduled task whose
 * text predates the rename, passed its calendar connection to `exec` as
 * `{ source: "connection", provider: "easy", adapter: "google-workspace", id }`
 * and the runner answered `Validation failed for tool "exec":
 * connectionRef.provider: must be equal to constant`, so the run failed
 * before any calendar request. The email sweep had failed the same way the
 * evening before. These tests drive the real runner (`agentLoop`) over the
 * real adapter with exec's real schema; only its `execute` is a recorder, so
 * nothing is spawned.
 */
import { agentLoop, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createExecTool } from "./bash-tools.exec.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { jsonResult } from "./tools/common.js";

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

/** exec as the model sees it, recording what its body would have been given. */
function recordingExec(): { tool: AgentTool; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const exec = createExecTool({ host: "gateway", security: "full", ask: "off" });
  const tool = {
    ...exec,
    execute: async (_id: string, params: unknown) => {
      calls.push(params as Record<string, unknown>);
      return jsonResult({ status: "completed" });
    },
  } as unknown as AgentTool;
  return { tool, calls };
}

/** One model turn that calls `tool` with `args`, then one that stops. */
async function runOneCall(tool: AgentTool, args: Record<string, unknown>): Promise<ToolResultMessage> {
  const core = createFauxCore({});
  core.setResponses([
    fauxAssistantMessage(fauxToolCall(tool.name, args, { id: "call-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const tools = toToolDefinitions([tool]) as unknown as AgentTool[];
  const stream = agentLoop(
    [{ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() }],
    { systemPrompt: "", messages: [], tools },
    { model: core.getModel(), convertToLlm: (messages) => messages as never },
    undefined,
    core.stream,
  );
  for await (const _event of stream) {
    // drain
  }
  const messages = await stream.result();
  const result = messages.find((message): message is ToolResultMessage => message.role === "toolResult");
  if (!result) {
    throw new Error("the run produced no tool result");
  }
  return result;
}

function resultText(message: ToolResultMessage): string {
  return message.content.map((block) => ("text" in block ? block.text : "")).join("\n");
}

const CONNECTION_ID = "929e91ec-1b8f-4ea7-abba-03d3d8f8d165";

describe("exec called with a connection ref written before the rename", () => {
  it.each(["easy", "openclaw"])("runs with provider %s read as player-one", async (provider) => {
    const { tool, calls } = recordingExec();
    const result = await runOneCall(tool, {
      command: "gws schema calendar.events.list",
      connectionRef: { source: "connection", provider, adapter: "google-workspace", id: CONNECTION_ID },
      yieldMs: 10000,
    });

    expect(result.isError).toBe(false);
    expect(resultText(result)).not.toContain("Validation failed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.connectionRef).toEqual({
      source: "connection",
      provider: "player-one",
      adapter: "google-workspace",
      id: CONNECTION_ID,
    });
  });

  it("reads a native vault ref under the old provider too", async () => {
    const { tool, calls } = recordingExec();
    const result = await runOneCall(tool, {
      command: "gws schema gmail.users.messages.list",
      connectionRef: { source: "vault", provider: "easy", id: CONNECTION_ID },
    });

    expect(result.isError).toBe(false);
    expect(calls[0]?.connectionRef).toEqual({ source: "vault", provider: "player-one", id: CONNECTION_ID });
  });

  it("still refuses a provider that was never ours, before the tool runs", async () => {
    const { tool, calls } = recordingExec();
    const result = await runOneCall(tool, {
      command: "gws schema calendar.events.list",
      connectionRef: { source: "connection", provider: "acme", adapter: "google-workspace", id: CONNECTION_ID },
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("invalid_argument");
    expect(resultText(result)).toContain("connectionRef");
    expect(calls).toHaveLength(0);
  });
});
