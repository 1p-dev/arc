import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../../../infra/agent-events.js";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import { AUDIO_SAY_TOOL_NAME } from "../../../voice/audio-say-tool.js";
import { SPEAK_BACK_STANDING_CONTEXT } from "../../../voice/conversation-modes.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";

// #748: with Speak back on, one reply came back with dozens of identical
// clips. The "call audio_say first" block was re-sent after the audio_say
// result, so the model was told to call it again. Once audio_say has spoken in
// a run, the next copy of the trailing context goes without the block; the
// copy already sent stays byte-identical in front of the call that obeyed it
// (#888, the context is append-only); the next run asks for its clip again.
// These drive the real Pi agent loop, so the calls and the tool result are the
// ones production makes.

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

function isContextCopy(message: unknown): boolean {
  return (message as { playerOneSystem?: { type?: unknown } }).playerOneSystem?.type === "agent-turn-context";
}

/** The trailing context one model call reads: the newest copy in front of it. */
function trailingOf(messages: readonly unknown[]): string {
  return JSON.stringify(messages.findLast(isContextCopy));
}

/**
 * One attempt: the model calls audio_say, gets `toolResult`, then answers.
 * Returns the trailing context each model call read, and every call's messages.
 */
async function runAttempt(runId: string, toolResult: Record<string, unknown>, opts: { speakFirst?: boolean } = {}) {
  const seen: string[] = [];
  const requests: string[][] = [];
  let calls = 0;
  const streamFn = vi.fn<StreamFn>((_model, context) => {
    seen.push(trailingOf(context.messages));
    requests.push(context.messages.map((message) => JSON.stringify(message)));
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
  return { seen, requests, audioSay };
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

  it("keeps the copy the first call read byte-identical, and puts the new one after the audio_say result", async () => {
    const { requests } = await runAttempt("run-1", SPOKEN);

    // Call 2 is call 1 with messages appended: nothing sent is edited.
    expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0]);
    const appended = requests[1].slice(requests[0].length).map((message) => JSON.parse(message) as { role?: string });
    expect(appended.map((message) => message.role)).toEqual(["assistant", "toolResult", "user"]);
    expect(isContextCopy(appended[2])).toBe(true);
  });

  it("comes back for the next run", async () => {
    await runAttempt("run-1", SPOKEN);
    const next = await runAttempt("run-2", SPOKEN);

    expect(next.seen[0]).toContain("Call audio_say once, first");
    expect(next.seen[1]).not.toContain("Call audio_say once, first");
  });

  it("stays after a failed audio_say, so the model can try again", async () => {
    const { seen, requests } = await runAttempt("run-failed", FAILED);

    expect(seen[1]).toContain("Call audio_say once, first");
    // Nothing changed, so no second copy was written.
    expect(requests[1].filter((message) => isContextCopy(JSON.parse(message)))).toHaveLength(1);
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
    attachTrailingModelContext(agent, { runId: "run-1", trailingModelContext: SURFACE_LINE });
    await agent.prompt("hi");

    const copy = JSON.parse(seen[0]) as { content?: unknown };
    expect(copy.content).toBe(`[system] ${SURFACE_LINE}`);
  });

  it("says once that nothing is left of a part whose text is gone, of one or of both", async () => {
    const messages: AgentMessage[] = [];
    const ask = async (trailingModelContext: string, trailingQuotedContext: string) => {
      const streamFn = vi.fn<StreamFn>(() => completed(assistant([{ type: "text", text: "ok" }], "stop")));
      const agent = new Agent({ initialState: { model, tools: [], messages: [...messages] }, streamFn });
      const detach = attachTrailingModelContext(agent, { runId: "run-1", trailingModelContext, trailingQuotedContext });
      await agent.prompt("hi");
      detach();
      const written = agent.state.messages.slice(messages.length).filter(isContextCopy);
      messages.splice(0, messages.length, ...agent.state.messages);
      return written.map((message) => String((message as { content?: unknown }).content));
    };
    const noTabs = expect.stringContaining("Nothing is open, shared or waiting");
    const noRules = expect.stringContaining("None of the runtime's notes");
    // Neither text, and no earlier copy to take back.
    expect(await ask("", "")).toEqual([]);
    expect(await ask("Rules.", SURFACE_LINE)).toEqual([`[system] ${SURFACE_LINE}`, "[system] Rules."]);
    expect(await ask("Rules.", "")).toEqual([noTabs]);
    expect(await ask("Rules.", "")).toEqual([]);
    expect(await ask("", SURFACE_LINE)).toEqual([`[system] ${SURFACE_LINE}`, noRules]);
    expect(await ask("Rules.", SURFACE_LINE)).toEqual(["[system] Rules."]);
    expect(await ask("", "")).toEqual([noTabs, noRules]);
    expect(await ask("", "")).toEqual([]);
  });

  it("puts the quoted copy in front of the runtime's own entry in the input, and behind any other", async () => {
    const orderAfter = async (type: "worker-cancelled" | "system-notice") => {
      const streamFn = vi.fn<StreamFn>(() => completed(assistant([{ type: "text", text: "ok" }], "stop")));
      const agent = new Agent({ initialState: { model, tools: [], messages: [] }, streamFn });
      attachTrailingModelContext(agent, {
        runId: "run-1",
        trailingModelContext: "Rules.",
        trailingQuotedContext: SURFACE_LINE,
      });
      agent.steer(buildSystemEntryMessage({ type, text: "Entry." }));
      await agent.prompt("hi");
      return agent.state.messages.slice(1, 4).map((message) => (message as { content?: unknown }).content);
    };
    const [tabs, entry, rules] = [`[system] ${SURFACE_LINE}`, "[system] Entry.", "[system] Rules."];
    expect(await orderAfter("worker-cancelled")).toEqual([tabs, entry, rules]);
    expect(await orderAfter("system-notice")).toEqual([entry, tabs, rules]);
  });

  it("writes both parts after a copy from before there were two, which can hold both", async () => {
    const older = buildSystemEntryMessage({ type: "agent-turn-context", text: `${SURFACE_LINE}\n\nRules.` });
    const streamFn = vi.fn<StreamFn>(() => completed(assistant([{ type: "text", text: "ok" }], "stop")));
    const agent = new Agent({ initialState: { model, tools: [], messages: [older] }, streamFn });
    attachTrailingModelContext(agent, {
      runId: "run-1",
      trailingModelContext: "Rules.",
      trailingQuotedContext: SURFACE_LINE,
    });
    await agent.prompt("hi");
    expect(agent.state.messages.filter(isContextCopy)).toHaveLength(3);
  });

  it("writes the current notification mode again after a compaction and adds no second copy when unchanged", async () => {
    const modeLine = "Notification mode: Sleep (set by Assistant, until 08:00).";
    const postCompactionHistory = [
      { role: "compactionSummary", summary: "Earlier work summarised.", tokensBefore: 50_000, timestamp: 1_000 },
    ] as unknown as AgentMessage[];
    const streamFn = vi.fn<StreamFn>(() => completed(assistant([{ type: "text", text: "ok" }], "stop")));
    const agent = new Agent({ initialState: { model, tools: [], messages: [...postCompactionHistory] }, streamFn });
    const detach = attachTrailingModelContext(agent, { runId: "run-compact-1", trailingModelContext: modeLine });
    await agent.prompt("after compaction");
    detach();
    expect(agent.state.messages.filter(isContextCopy)).toHaveLength(1);
    expect(String((agent.state.messages.filter(isContextCopy)[0] as { content?: unknown }).content)).toContain(
      modeLine,
    );

    // Next turn with the same mode writes no second copy.
    const nextAgent = new Agent({ initialState: { model, tools: [], messages: [...agent.state.messages] }, streamFn });
    const detachNext = attachTrailingModelContext(nextAgent, {
      runId: "run-compact-2",
      trailingModelContext: modeLine,
    });
    await nextAgent.prompt("unchanged turn");
    detachNext();
    expect(nextAgent.state.messages.filter(isContextCopy)).toHaveLength(1);
  });

  it("restores the queues it wrapped when the attempt ends", async () => {
    const agent = new Agent({ initialState: { model, tools: [], messages: [] }, streamFn: vi.fn<StreamFn>() });
    const queues = agent as unknown as { steeringQueue: { drain: unknown }; followUpQueue: { drain: unknown } };
    const steeringDrain = queues.steeringQueue.drain;
    const followUpDrain = queues.followUpQueue.drain;
    const detach = attachTrailingModelContext(agent, { runId: "run-1", trailingModelContext: SURFACE_LINE });
    expect(queues.steeringQueue.drain).not.toBe(steeringDrain);

    detach();

    expect(queues.steeringQueue.drain).toBe(steeringDrain);
    expect(queues.followUpQueue.drain).toBe(followUpDrain);
  });
});
