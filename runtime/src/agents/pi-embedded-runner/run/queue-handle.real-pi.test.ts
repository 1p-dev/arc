import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../../sessions/team-chat.js";
import type { ModelFallbackTransition } from "../../model-fallback.js";
import { __testingArmedSteers } from "../../steering-armed.js";
import { __testingPendingSteers } from "../../steering-pending.js";
import { steerIntoActiveRun } from "../../steering.js";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import { __testing, clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../runs.js";
import { appendFallbackTransitionSystemEntry, continueFailedTurn } from "./fallback-continuation.js";
import { runInputSystemEntryTurn } from "./input-system-entry.js";
import { createEmbeddedRunQueueHandle } from "./queue-handle.js";

/**
 * A run pi starts through `agent.continue()` takes a mid-turn steer like any
 * other run.
 *
 * A model-fallback continuation and a typed system-entry turn start that way,
 * and pi then sets only its agent-loop flag, never `AgentSession.isStreaming`.
 * The run's handle read the session flag alone, so a teammate reply armed for
 * such a run was refused `not_streaming` for the whole run: on mai on
 * 2026-10-18 one ran tools for about 14 minutes while the replies sent to it
 * waited. These drive the real pi session, the handle the attempt registers,
 * the real run registry and the real armed-steer queue.
 */

const SESSION_ID = "session-queue-handle";
const SESSION_KEY = "agent:general:subagent:queue-handle";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "fallback-model",
  name: "Fallback model",
  api: "openai-completions",
  provider: "fallback-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const userMessage = {
  role: "user",
  content: [{ type: "text", text: "original task" }],
  timestamp: 1,
} as AgentMessage;

const failedAssistant = {
  role: "assistant",
  content: [],
  stopReason: "error",
  errorMessage: "primary model failed",
  api: "openai-completions",
  provider: "primary-provider",
  model: "primary-model",
  usage,
  timestamp: 2,
} as AgentMessage;

const transition: ModelFallbackTransition = {
  fromProvider: "primary-provider",
  fromModel: "primary-model",
  toProvider: model.provider,
  toModel: model.id,
  reason: "primary model failed",
  attempt: 1,
};

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:dashboard:parent",
  toAgentId: "general",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    stopReason,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: 3,
  };
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
    .join("\n");
}

/** A turn whose first model call asks for a tool that holds until released, then answers. */
function createScriptedTurn() {
  let markToolStarted!: () => void;
  let releaseTool!: () => void;
  const toolStarted = new Promise<void>((resolve) => {
    markToolStarted = resolve;
  });
  const toolCanFinish = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  const probeTool = {
    name: "probe",
    label: "probe",
    description: "Return a deterministic probe result",
    parameters: Type.Object({}),
    execute: async () => {
      markToolStarted();
      await toolCanFinish;
      return { content: [{ type: "text" as const, text: "PROBE_OK" }], details: {} };
    },
  } satisfies ToolDefinition;
  /** What each model call was sent, as text per message. */
  const calls: string[][] = [];
  const streamFn: StreamFn = (_model, context) => {
    calls.push(context.messages.map(messageText));
    const message =
      calls.length === 1
        ? assistant([{ type: "toolCall", id: "probe-call", name: "probe", arguments: {} }], "toolUse")
        : assistant([{ type: "text", text: "FINAL_OK" }], "stop");
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    stream.end();
    return stream;
  };
  return { probeTool, streamFn, toolStarted, releaseTool, calls };
}

const sessions: AgentSession[] = [];

async function createSession(turn: ReturnType<typeof createScriptedTurn>, sessionManager: SessionManager) {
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
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    noTools: "builtin",
    customTools: [turn.probeTool],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  session.agent.streamFunction = turn.streamFn;
  // As the attempt sets it: every queued steer lands at the first seam.
  session.agent.steeringMode = "all";
  sessions.push(session);
  return session;
}

/** A failed turn with its model-fallback entry, ready for `continueFailedTurn`. */
function seedFailedTurn(session: AgentSession, sessionManager: SessionManager) {
  type PersistableMessage = Parameters<SessionManager["appendMessage"]>[0];
  sessionManager.appendMessage(userMessage as PersistableMessage);
  sessionManager.appendMessage(failedAssistant as PersistableMessage);
  session.agent.state.messages = [userMessage, failedAssistant];
  return appendFallbackTransitionSystemEntry({
    session,
    sessionManager,
    transition,
    runId: "queue-handle-run",
    resumeFailedTurn: true,
    now: 3,
  });
}

/** Register the run the way the attempt does, before pi starts it. */
function registerRun(session: AgentSession, isCompacting: () => boolean = () => false) {
  const handle = createEmbeddedRunQueueHandle({
    session,
    isCompacting,
    abort: () => {},
    origin: { provider: "webchat" },
  });
  setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "general");
  return handle;
}

/** A teammate reply that is armed for the next run when no run takes it now. */
function sendArmedReply(text: string, onQueued: () => void): boolean {
  return steerIntoActiveRun(SESSION_ID, text, {
    source: "inter_session",
    steerId: `steer-${text}`,
    teamChat: incoming,
    displayText: text,
    onQueued,
    nextRun: { sessionKey: SESSION_KEY },
  });
}

/** Offer a teammate reply to the run now, without arming it: "pushed" or the refusal. */
function offerNow(text: string): string | undefined {
  let refusal: string | undefined;
  const pushed = steerIntoActiveRun(SESSION_ID, text, {
    source: "inter_session",
    steerId: `steer-${text}`,
    teamChat: incoming,
    displayText: text,
    onRejected: (reason) => {
      refusal = reason;
    },
  });
  return pushed ? "pushed" : refusal;
}

/**
 * Arm a reply before the run starts, start it, and sweep the armed queue while
 * the run's tool is executing. Returns what the model was sent.
 */
async function armedReplyAcrossRun(
  turn: ReturnType<typeof createScriptedTurn>,
  session: AgentSession,
  startRun: () => Promise<unknown>,
  expectSessionFlag: boolean,
) {
  const handle = registerRun(session);
  const queued = vi.fn();
  expect(sendArmedReply("REPLY_FROM_MAIN", queued)).toBe(true);
  expect(queued).not.toHaveBeenCalled();
  expect(__testingArmedSteers.size()).toBe(1);

  const run = startRun();
  await turn.toolStarted;
  // pi's two flags for this run: the session flag only for AgentSession.prompt.
  expect(session.isStreaming).toBe(expectSessionFlag);
  expect(session.agent.state.isStreaming).toBe(true);
  __testingArmedSteers.sweep();
  expect(queued).toHaveBeenCalledOnce();
  expect(__testingArmedSteers.size()).toBe(0);

  turn.releaseTool();
  await run;
  clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
  return turn.calls;
}

afterEach(() => {
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  for (const session of sessions.splice(0)) {
    session.dispose();
  }
});

describe("a run's queue handle with the real pi session", () => {
  it("lets an armed teammate reply into a model-fallback continuation run at its tool seam", async () => {
    const sessionManager = SessionManager.inMemory("queue-handle-fallback");
    const turn = createScriptedTurn();
    const session = await createSession(turn, sessionManager);
    const entry = seedFailedTurn(session, sessionManager);

    const calls = await armedReplyAcrossRun(
      turn,
      session,
      () => continueFailedTurn(session, entry.idempotencyKey),
      false,
    );

    expect(calls).toHaveLength(2);
    expect(calls[1]?.some((text) => text.includes("REPLY_FROM_MAIN"))).toBe(true);
  });

  it("lets an armed teammate reply into a typed system-entry turn at its tool seam", async () => {
    const sessionManager = SessionManager.inMemory("queue-handle-system-entry");
    const turn = createScriptedTurn();
    const session = await createSession(turn, sessionManager);

    const calls = await armedReplyAcrossRun(
      turn,
      session,
      () =>
        runInputSystemEntryTurn({
          session,
          sessionManager,
          input: { type: "mode-change", text: "Voice call started.", idempotencyKey: "queue-handle:system-entry" },
        }),
      false,
    );

    expect(calls).toHaveLength(2);
    expect(calls[1]?.some((text) => text.includes("REPLY_FROM_MAIN"))).toBe(true);
  });

  it("still lets an armed teammate reply into an ordinary prompt run", async () => {
    const sessionManager = SessionManager.inMemory("queue-handle-prompt");
    const turn = createScriptedTurn();
    const session = await createSession(turn, sessionManager);

    const calls = await armedReplyAcrossRun(turn, session, () => session.prompt("original task"), true);

    expect(calls).toHaveLength(2);
    expect(calls[1]?.some((text) => text.includes("REPLY_FROM_MAIN"))).toBe(true);
  });

  it("refuses a steer before a continuation run starts, while it compacts and once it has ended", async () => {
    const sessionManager = SessionManager.inMemory("queue-handle-refusals");
    const turn = createScriptedTurn();
    const session = await createSession(turn, sessionManager);
    const entry = seedFailedTurn(session, sessionManager);
    let compacting = false;
    const handle = registerRun(session, () => compacting);

    expect(offerNow("before")).toBe("not_streaming");

    const run = continueFailedTurn(session, entry.idempotencyKey);
    await turn.toolStarted;
    compacting = true;
    expect(offerNow("compacting")).toBe("compacting");
    compacting = false;
    expect(offerNow("mid-run")).toBe("pushed");

    turn.releaseTool();
    await run;
    expect(session.agent.state.isStreaming).toBe(false);
    expect(offerNow("after")).toBe("not_streaming");
    clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
  });
});
