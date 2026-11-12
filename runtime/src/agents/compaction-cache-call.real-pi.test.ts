import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { describe, expect, it } from "vitest";
import { runCompactionCacheCall } from "./compaction-cache-call.js";
import { findEntryIdForMessage } from "./pi-embedded-runner/run/compaction-cache-call-seam.js";
import { createTestModelRuntime } from "./test-helpers/pi-test-model-runtime.js";

/**
 * The compaction call must be the turn's own request with one message added,
 * or the provider reads the whole conversation afresh instead of from its
 * cache (private-repo/1p/plans/compaction-cache-reuse/sections/01-the-call.md).
 *
 * This drives a real pi session through two turns, then makes the compaction
 * call, and compares what the call sends with what pi's own loop sent for the
 * second turn: the same system prompt, tools, model and options, and the same
 * messages followed by the instruction. A step added to pi's loop that the call
 * does not repeat fails here.
 */

const INSTRUCTION = "player-one-compaction-purpose:cache-call-v1\n\nSummarize the conversation.";
const SUMMARY = "## Goal\n- answer two questions\n\n## Next steps\n- none";

const testModel: Model<"openai-completions"> = {
  id: "cache-call-parity-test",
  name: "Cache call parity test",
  api: "openai-completions",
  provider: "cache-call-test-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4_096,
};

type Call = { model: unknown; context: Parameters<StreamFn>[1]; options: Parameters<StreamFn>[2] };

function scriptedStream(text: string, promptTokens: number) {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    api: testModel.api,
    provider: testModel.provider,
    model: testModel.id,
    usage: {
      input: promptTokens, // secret-scan-ok -- token count
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: promptTokens + 5, // secret-scan-ok -- token count
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  return stream;
}

async function createSession() {
  const calls: Call[] = [];
  const replies = ["first answer", "second answer", SUMMARY];
  const streamFn: StreamFn = (model, context, options) => {
    // A copy: pi may reuse the arrays it hands over.
    calls.push({ model, context: structuredClone(context), options });
    return scriptedStream(replies[calls.length - 1] ?? "unexpected call", 1_000 * calls.length);
  };
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  const sessionManager = SessionManager.inMemory("cache-call-parity");
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(testModel)).runtime,
    model: testModel,
    tools: [],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  session.agent.streamFunction = streamFn;
  return { session, sessionManager, calls };
}

describe("the compaction call against a real pi session", () => {
  it("sends what pi's loop sent for the turn it cuts at, plus the instruction", async () => {
    const { session, sessionManager, calls } = await createSession();
    await session.prompt("first question");
    await session.prompt("second question");
    expect(calls).toHaveLength(2);
    const messagesBefore = session.agent.state.messages.slice();
    const entriesBefore = sessionManager.getBranch().length;

    const result = await runCompactionCacheCall({
      agent: session.agent,
      contextWindowTokens: testModel.contextWindow, // secret-scan-ok -- token count
      instruction: INSTRUCTION,
      estimatedInstructionTokens: 100, // secret-scan-ok -- token count
      replyRoomTokens: 20_000, // secret-scan-ok -- token count
      cacheLifetime: "unknown",
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({ ok: true, summary: SUMMARY, attempts: 1 });
    expect(calls).toHaveLength(3);
    const [, turn, compaction] = calls;
    // The cut is just before the second reply, so the call repeats the second turn's request.
    expect(compaction.model).toBe(turn.model);
    expect(compaction.context.systemPrompt).toBe(turn.context.systemPrompt);
    expect(compaction.context.tools).toEqual(turn.context.tools);
    expect(compaction.context.messages.slice(0, -1)).toEqual(turn.context.messages);
    const last = compaction.context.messages.at(-1);
    expect(last?.role).toBe("user");
    expect(JSON.stringify(last?.content)).toContain("Summarize the conversation.");
    for (const key of ["reasoning", "sessionId", "transport", "thinkingBudgets", "maxRetryDelayMs"] as const) {
      expect(compaction.options?.[key], key).toEqual(turn.options?.[key]);
    }

    // Nothing of the call reaches the session or its transcript.
    expect(session.agent.state.messages).toEqual(messagesBefore);
    expect(sessionManager.getBranch()).toHaveLength(entriesBefore);
  });

  it("ties the first kept message to its transcript entry, where the kept part starts", async () => {
    const { session, sessionManager, calls } = await createSession();
    await session.prompt("first question");
    await session.prompt("second question");

    const result = await runCompactionCacheCall({
      agent: session.agent,
      contextWindowTokens: testModel.contextWindow, // secret-scan-ok -- token count
      instruction: INSTRUCTION,
      estimatedInstructionTokens: 100, // secret-scan-ok -- token count
      replyRoomTokens: 20_000, // secret-scan-ok -- token count
      cacheLifetime: "unknown",
      signal: new AbortController().signal,
    });

    expect(calls).toHaveLength(3);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    const entryId = findEntryIdForMessage(sessionManager.getBranch(), result.firstKeptMessage);
    const entry = sessionManager.getBranch().find((candidate) => candidate.id === entryId);
    expect(entry?.type).toBe("message");
    expect(entry?.type === "message" && entry.message.role).toBe("assistant");
    expect(JSON.stringify(entry)).toContain("second answer");
  });
});
