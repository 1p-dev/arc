import type { AgentEvent, AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { ModelRuntime } from "@earendil-works/pi-coding-agent/core/model-runtime";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { describe, expect, it, vi } from "vitest";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import {
  installAgentReplyTimeContext,
  REPLY_TIME_CONTEXT_CUSTOM_TYPE,
} from "./reply-time-context.js";

const minuteStart = Date.UTC(2026, 6, 6, 13, 30, 0, 0);
const statementContext = "[system] time: 1:30:00pm 6/Jul/2026 UTC [/system]";
const openingReplyContext = "[system] time: 1:30:20pm 6/Jul/2026 UTC [/system]";

function customMessage(customType: string, content: string, timestamp = minuteStart): AgentMessage {
  return {
    role: "custom",
    customType,
    content,
    display: false,
    timestamp,
  } as AgentMessage;
}

function userMessage(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: minuteStart,
  } as AgentMessage;
}

function createHarness(params?: {
  messages?: AgentMessage[];
  steering?: AgentMessage[];
  followUps?: AgentMessage[];
  now?: number;
}) {
  const messages = [...(params?.messages ?? [])];
  let steering = [...(params?.steering ?? [])];
  let followUps = [...(params?.followUps ?? [])];
  let now = params?.now ?? minuteStart;
  const listeners = new Set<(event: AgentEvent) => void>();
  const agent = {
    state: { messages },
    subscribe: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // pi 0.8x shape: the loop drains PendingMessageQueue objects on stable
    // instance fields instead of calling dequeue* methods.
    steeringQueue: {
      drain: () => {
        const result = steering;
        steering = [];
        return result;
      },
    },
    followUpQueue: {
      drain: () => {
        const result = followUps;
        followUps = [];
        return result;
      },
    },
  };
  const remove = installAgentReplyTimeContext({ agent, now: () => now });
  return {
    agent,
    messages,
    remove,
    emit: (event: AgentEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
    accept: (queued: AgentMessage[]) => messages.push(...queued),
    setNow: (value: number) => {
      now = value;
    },
  };
}

function agentStartEvent(): AgentEvent {
  return { type: "agent_start" } as AgentEvent;
}

function turnEndEvent(toolResultCount: number): AgentEvent {
  return {
    type: "turn_end",
    message: { role: "assistant" },
    toolResults: Array.from({ length: toolResultCount }, () => ({ role: "toolResult" })),
  } as AgentEvent;
}

function readContext(message: AgentMessage | undefined): string | undefined {
  return message?.role === "custom" && typeof message.content === "string"
    ? message.content
    : undefined;
}

describe("agent reply time context", () => {
  it("always queues the opening reply stamp after the user input", () => {
    const harness = createHarness({
      messages: [customMessage("openclaw.inbound_context", statementContext), userMessage("hello")],
      now: minuteStart + 20_000,
    });

    harness.emit(agentStartEvent());
    const queued = harness.agent.steeringQueue.drain();

    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      role: "custom",
      customType: REPLY_TIME_CONTEXT_CUSTOM_TYPE,
      content: openingReplyContext,
      display: false,
      details: { source: "reply_time" },
      timestamp: minuteStart + 20_000,
    });
    harness.remove();
  });

  it("suppresses a later reply stamp in the same UTC minute", () => {
    const harness = createHarness({
      messages: [
        { role: "assistant" } as AgentMessage,
        customMessage("openclaw.inbound_context", statementContext),
        userMessage("next"),
      ],
      now: minuteStart + 40_000,
    });

    harness.emit(agentStartEvent());
    expect(harness.agent.steeringQueue.drain()).toEqual([]);
    harness.remove();
  });

  it("adds a new stamp before a tool-loop reply when the minute changes", () => {
    const harness = createHarness({
      messages: [
        { role: "assistant" } as AgentMessage,
        customMessage("openclaw.inbound_context", statementContext),
        userMessage("use a tool"),
      ],
      now: minuteStart + 60_000,
    });

    harness.emit(agentStartEvent());
    const firstReply = harness.agent.steeringQueue.drain();
    expect(readContext(firstReply.at(-1))).toBe(
      "[system] time: 1:31:00pm 6/Jul/2026 UTC [/system]",
    );
    harness.accept(firstReply);

    harness.setNow(minuteStart + 120_000);
    harness.emit(turnEndEvent(1));
    const toolLoopReply = harness.agent.steeringQueue.drain();
    expect(readContext(toolLoopReply.at(-1))).toBe(
      "[system] time: 1:32:00pm 6/Jul/2026 UTC [/system]",
    );
    harness.remove();
  });

  it("does not create an extra agent turn after a final response", () => {
    const harness = createHarness({
      messages: [
        { role: "assistant" } as AgentMessage,
        customMessage(REPLY_TIME_CONTEXT_CUSTOM_TYPE, statementContext),
      ],
      now: minuteStart + 120_000,
    });

    harness.emit(turnEndEvent(0));
    expect(harness.agent.steeringQueue.drain()).toEqual([]);
    harness.remove();
  });

  it("uses a pending mid-turn user stamp before deciding on the reply stamp", () => {
    const nextMinuteContext = "[system] time: 1:31:00pm 6/Jul/2026 UTC [/system]";
    const pendingUser = customMessage(
      "openclaw.mid_turn_message",
      `A later user turn\n\n${nextMinuteContext}\n\ncontinue`,
      minuteStart + 60_000,
    );
    const harness = createHarness({
      messages: [
        { role: "assistant" } as AgentMessage,
        customMessage(REPLY_TIME_CONTEXT_CUSTOM_TYPE, statementContext),
      ],
      steering: [pendingUser],
      now: minuteStart + 75_000,
    });

    expect(harness.agent.steeringQueue.drain()).toEqual([pendingUser]);
    harness.remove();
  });

  it("places a crossing-minute stamp after pending follow-up input", () => {
    const pendingUser = customMessage(
      "openclaw.mid_turn_message",
      `A later user turn\n\n${statementContext}\n\ncontinue`,
    );
    const harness = createHarness({
      messages: [
        { role: "assistant" } as AgentMessage,
        customMessage(REPLY_TIME_CONTEXT_CUSTOM_TYPE, statementContext),
      ],
      followUps: [pendingUser],
      now: minuteStart + 60_000,
    });

    const queued = harness.agent.followUpQueue.drain();
    expect(queued[0]).toBe(pendingUser);
    expect(readContext(queued[1])).toBe("[system] time: 1:31:00pm 6/Jul/2026 UTC [/system]");
    harness.remove();
  });
});

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const testModel: Model<"openai-completions"> = {
  id: "reply-time-test",
  name: "Reply time test",
  api: "openai-completions",
  provider: "reply-time-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function completedStream(text: string) {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    api: testModel.api,
    provider: testModel.provider,
    model: testModel.id,
    usage,
    timestamp: minuteStart + 21_000,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  return stream;
}

describe("agent reply time context with the real Pi loop", () => {
  it("reaches the current provider call and persists in hidden transcript order", async () => {
    const contexts: Parameters<StreamFn>[1][] = [];
    const streamFn = vi.fn<StreamFn>((_model, context) => {
      contexts.push(context);
      return completedStream("hi");
    });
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
    const sessionManager = SessionManager.inMemory("reply-time-context");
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
    await session.sendCustomMessage(
      {
        customType: "openclaw.inbound_context",
        content: statementContext,
        display: false,
        details: { source: "request_context" },
      },
      { triggerTurn: false },
    );
    const remove = installAgentReplyTimeContext({
      agent: session.agent,
      now: () => minuteStart + 20_000,
    });

    try {
      await session.prompt("hello");

      expect(streamFn).toHaveBeenCalledOnce();
      expect(contexts[0]?.systemPrompt).not.toContain("[system] time:");
      expect(JSON.stringify(contexts[0]?.messages)).toContain(openingReplyContext);
      expect(
        sessionManager
          .getBranch()
          .map((entry) => {
            if (entry.type === "message") {
              return entry.message.role;
            }
            if (entry.type === "custom_message") {
              return `${entry.type}:${entry.customType}`;
            }
            return entry.type;
          })
          .slice(-4),
      ).toEqual([
        "custom_message:openclaw.inbound_context",
        "user",
        `custom_message:${REPLY_TIME_CONTEXT_CUSTOM_TYPE}`,
        "assistant",
      ]);
      const replyEntry = sessionManager
        .getBranch()
        .find(
          (entry) =>
            entry.type === "custom_message" && entry.customType === REPLY_TIME_CONTEXT_CUSTOM_TYPE,
        );
      expect(replyEntry).toMatchObject({ display: false, content: openingReplyContext });
    } finally {
      remove();
      session.dispose();
    }
  });
});
