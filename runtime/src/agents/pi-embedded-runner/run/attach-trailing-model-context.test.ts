import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../../../infra/agent-events.js";
import { AUDIO_SAY_TOOL_NAME } from "../../../voice/audio-say-tool.js";
import { SPEAK_BACK_STANDING_CONTEXT } from "../../../voice/conversation-modes.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";

// #748: with Speak back on, one reply came back with dozens of identical
// clips. The "call audio_say first" block rides the trailing context of EVERY
// model call, so after the audio_say result the model was told to call it
// again. Once audio_say has spoken in a run, the calls after it go without the
// block; the next run asks for its clip again. These drive the real Pi agent
// loop, so the calls and the tool result are the ones production makes.

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "speak-back-model",
  name: "Speak back model",
  api: "openai-completions",
  provider: "speak-back-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const SURFACE_LINE = "[Active surfaces: webchat]";
const TRAILING = [SURFACE_LINE, SPEAK_BACK_STANDING_CONTEXT].join("\n\n");

const SPOKEN = { provider: "elevenlabs", workspaceUrl: "workspace://ws/audio/hello.mp3", compact: true };
const FAILED = { error: "tts_failed", message: "ElevenLabs TTS failed: 500" };

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    timestamp: 1,
  };
}

function completed(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
  stream.end();
  return stream;
}

/** The trailing text of one model call: the last, model-only message. */
function trailingOf(messages: readonly unknown[]): string {
  return JSON.stringify(messages.at(-1));
}

/**
 * One attempt: the model calls audio_say, gets `toolResult`, then answers.
 * Returns the trailing text each model call carried.
 */
async function runAttempt(runId: string, toolResult: Record<string, unknown>, opts: { speakFirst?: boolean } = {}) {
  const seen: string[] = [];
  let calls = 0;
  const streamFn = vi.fn<StreamFn>((_model, context) => {
    seen.push(trailingOf(context.messages));
    calls += 1;
    if (calls === 1 && opts.speakFirst !== false) {
      return completed(
        assistant(
          [{ type: "toolCall", id: `say-${runId}-${calls}`, name: AUDIO_SAY_TOOL_NAME, arguments: { text: "Hello." } }],
          "toolUse",
        ),
      );
    }
    return completed(assistant([{ type: "text", text: "Hello." }], "stop"));
  });
  const audioSay = {
    name: AUDIO_SAY_TOOL_NAME,
    label: "Speak Inline",
    description: "Speak the reply.",
    parameters: Type.Object({ text: Type.String() }),
    execute: vi.fn(async () => ({
      content: [{ type: "text" as const, text: JSON.stringify(toolResult) }],
      details: {},
    })),
  } satisfies AgentTool;
  const agent = new Agent({ initialState: { model, tools: [audioSay], messages: [] }, streamFn });
  attachTrailingModelContext(agent, { runId, trailingModelContext: TRAILING });
  await agent.prompt("Say hello.");
  return { seen, audioSay };
}

afterEach(() => {
  for (const runId of ["run-1", "run-2", "run-fallback", "run-failed"]) {
    clearAgentRunContext(runId);
  }
});

describe("the Speak back block in the per-call trailing context (#748)", () => {
  it("rides the first call, and leaves every call after audio_say has spoken", async () => {
    const { seen, audioSay } = await runAttempt("run-1", SPOKEN);

    expect(audioSay.execute).toHaveBeenCalledOnce();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("Call audio_say once, first");
    expect(seen[1]).not.toContain("Call audio_say once, first");
    expect(seen[1]).not.toContain("[Active conversation mode: Speak back]");
    // The rest of the trailing context is untouched.
    expect(seen[1]).toContain(SURFACE_LINE);
  });

  it("comes back for the next run", async () => {
    await runAttempt("run-1", SPOKEN);
    const next = await runAttempt("run-2", SPOKEN);

    expect(next.seen[0]).toContain("Call audio_say once, first");
    expect(next.seen[1]).not.toContain("Call audio_say once, first");
  });

  it("stays after a failed audio_say, so the model can try again", async () => {
    const { seen } = await runAttempt("run-failed", FAILED);

    expect(seen[1]).toContain("Call audio_say once, first");
  });

  it("stays out of a fallback attempt of the same run once the reply was spoken", async () => {
    registerAgentRunContext("run-fallback", { sessionKey: "agent:main:web:speak-back" });
    await runAttempt("run-fallback", SPOKEN);

    // The next model continues the same run: it answers without speaking.
    const fallback = await runAttempt("run-fallback", SPOKEN, { speakFirst: false });

    expect(fallback.seen[0]).not.toContain("Call audio_say once, first");
    expect(fallback.seen[0]).toContain(SURFACE_LINE);
    expect(fallback.audioSay.execute).not.toHaveBeenCalled();
  });

  it("leaves a trailing context without the block exactly as it was", async () => {
    const seen: string[] = [];
    const streamFn = vi.fn<StreamFn>((_model, context) => {
      seen.push(trailingOf(context.messages));
      return completed(assistant([{ type: "text", text: "ok" }], "stop"));
    });
    const agent = new Agent({ initialState: { model, tools: [], messages: [] }, streamFn });
    const subscribe = vi.spyOn(agent, "subscribe");
    attachTrailingModelContext(agent, { runId: "run-1", trailingModelContext: SURFACE_LINE });
    await agent.prompt("hi");

    expect(seen[0]).toContain(SURFACE_LINE);
    // Nothing to drop, so nothing listens for audio_say.
    expect(subscribe).not.toHaveBeenCalled();
  });
});
