import type { StreamFn } from "@earendil-works/pi-agent-core";

/**
 * A prompt dry run: the run goes through the whole assembly of a real turn
 * (system prompt build, bootstrap files, skills, channel block, the per-turn
 * tool plan, MCP and LSP tools, the deferred tool universe, every stream
 * wrapper) and stops where the provider request would leave. The attempt puts
 * this stream function in place of the provider transport, at the bottom of
 * the wrapper chain, so what it records is the context every wrapper above it
 * has already transformed: the request the model would have received.
 *
 * It answers with an empty, completed assistant message, so pi's loop ends
 * after one call without a tool round and nothing reaches a provider. What the
 * run leaves behind (hooks, auth bookkeeping, usage) is suppressed by the
 * attempt and by `run.ts`, which return as soon as the attempt does. Used by
 * `prompt-config.assemble` (`agents/prompt-config/assemble.ts`).
 */

export type AssembledPromptTool = {
  name: string;
  description: string;
  /** The tool's JSON schema as the request carries it. */
  parameters: unknown;
};

export type AssembledPromptInput = {
  provider: string;
  model: string;
  api?: string;
  sessionKey?: string;
  systemPrompt: string;
  /** Every tool on the request, deferred ones included, in request order. */
  tools: AssembledPromptTool[];
  /** The tools that ride as deferred definitions (`defer_loading`), for a model that takes them. */
  deferredToolNames: string[];
  /** How many messages the request carried (on a fresh session: the turn's hidden entries and its message). */
  messageCount: number;
};

export type PromptDryRunCapture = {
  streamFn: StreamFn;
  result: () => AssembledPromptInput | undefined;
};

export function createPromptDryRunCapture(params: {
  provider: string;
  modelId: string;
  sessionKey?: string;
  deferredToolNames: readonly string[];
}): PromptDryRunCapture {
  let captured: AssembledPromptInput | undefined;
  const streamFn: StreamFn = (model, context) => {
    // The first call is the turn's request; there is no second, because the
    // answer below has no tool calls.
    if (!captured) {
      captured = {
        provider: params.provider,
        model: params.modelId,
        ...(model.api ? { api: model.api } : {}),
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        systemPrompt: context.systemPrompt ?? "",
        tools: (context.tools ?? []).map((tool) => ({
          name: tool.name,
          description: tool.description,
          // As the request serializes it: a TypeBox schema carries symbol
          // keys that never reach the wire.
          parameters: tool.parameters === undefined ? undefined : JSON.parse(JSON.stringify(tool.parameters)),
        })),
        deferredToolNames: [...params.deferredToolNames],
        messageCount: context.messages.length,
      };
    }
    return createCompletedEmptyResponse(model) as unknown as Awaited<ReturnType<StreamFn>>;
  };
  return { streamFn, result: () => captured };
}

/** An empty, completed assistant reply with zero usage, read by pi through `result()`. */
function createCompletedEmptyResponse(model: { api?: string; provider?: string; id?: string }) {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const message = {
    role: "assistant" as const,
    content: [] as never[],
    stopReason: "stop" as const,
    api: model.api ?? "",
    provider: model.provider ?? "",
    model: model.id ?? "",
    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {},
    result: async () => message,
  };
}
