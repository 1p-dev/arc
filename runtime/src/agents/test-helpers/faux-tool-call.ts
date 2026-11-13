import { agentLoop, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";

export type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

/**
 * One scripted model turn that calls `tool` with `args`, then one that stops,
 * through the real runner (`agentLoop`) over the real adapter
 * (`toToolDefinitions`): the path a model's call takes, argument checks and
 * the runner's own schema check included. Resolves to the tool result.
 */
export async function runOneToolCall(tool: AgentTool, args: Record<string, unknown>): Promise<ToolResultMessage> {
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

/** The text blocks of a tool result, joined. */
export function toolResultText(message: ToolResultMessage): string {
  return message.content.map((block) => ("text" in block ? block.text : "")).join("\n");
}
