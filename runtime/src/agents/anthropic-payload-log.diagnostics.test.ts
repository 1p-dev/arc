import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { createAnthropicPayloadLogger } from "./anthropic-payload-log.js";

const ENV = {
  PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG: "1",
  PLAYER_ONE_ANTHROPIC_CACHE_DIAGNOSIS: "1",
} as NodeJS.ProcessEnv;

const MODEL = { api: "anthropic-messages", provider: "anthropic", id: "claude-opus-5" };

function makeLogger(sessionKey: string) {
  const lines: string[] = [];
  const logger = createAnthropicPayloadLogger({
    env: ENV,
    sessionKey,
    writer: { filePath: "/dev/null", write: (line: string) => lines.push(line) } as never,
  });
  if (!logger) {
    throw new Error("logger disabled despite env");
  }
  return { logger, lines };
}

async function capturePayload(
  logger: NonNullable<ReturnType<typeof createAnthropicPayloadLogger>>,
  payload: Record<string, unknown>,
): Promise<unknown> {
  let sent: unknown;
  const fakeStream = (async (
    _model: unknown,
    _context: unknown,
    options?: { onPayload?: (payload: unknown, model: unknown) => unknown },
  ) => {
    sent = await options?.onPayload?.(payload, MODEL);
    return {} as never;
  }) as unknown as StreamFn;
  await logger.wrapStreamFn(fakeStream)(MODEL as never, { messages: [] } as never, {});
  return sent;
}

describe("payload logger cache diagnostics", () => {
  it("injects previous_message_id null on the first request and threads the id after", async () => {
    const sessionKey = `agent:test:diag-${Math.random().toString(36).slice(2)}`;
    const { logger } = makeLogger(sessionKey);

    const first = (await capturePayload(logger, { model: "claude-opus-5" })) as {
      diagnostics?: { previous_message_id: string | null };
    };
    expect(first.diagnostics).toEqual({ previous_message_id: null });

    logger.recordUsage([
      {
        role: "assistant",
        usage: { input: 1 },
        responseId: "msg_diag_123",
      } as unknown as AgentMessage,
    ]);

    const second = (await capturePayload(logger, { model: "claude-opus-5" })) as {
      diagnostics?: { previous_message_id: string | null };
    };
    expect(second.diagnostics).toEqual({ previous_message_id: "msg_diag_123" });
  });

  it("records cache_miss_reason from the assistant message diagnostics", () => {
    const sessionKey = `agent:test:diag-${Math.random().toString(36).slice(2)}`;
    const { logger, lines } = makeLogger(sessionKey);

    logger.recordUsage([
      {
        role: "assistant",
        usage: { input: 1 },
        responseId: "msg_diag_456",
        cacheDiagnostics: {
          cache_miss_reason: { type: "system_changed", cache_missed_input_tokens: 41850 },
        },
      } as unknown as AgentMessage,
    ]);

    const usageLine = lines.find((line) => line.includes("system_changed"));
    expect(usageLine).toBeDefined();
  });
});
