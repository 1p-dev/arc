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
import { shareMemberProvenance } from "../../../sharing/labels.js";
import { makeAbortReason } from "../../abort-reason.js";
import type { ModelFallbackTransition } from "../../model-fallback.js";
import { subscribeEmbeddedPiSession } from "../../pi-embedded-subscribe.js";
import { resetShareMemberTurnsForTest, shareMemberWordsInTurn } from "../../share-member-turn.js";
import { __testingArmedSteers } from "../../steering-armed.js";
import {
  __testingPendingSteers,
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
} from "../../steering-pending.js";
import { steerIntoActiveRun, steerSystemEntryIntoActiveRun } from "../../steering.js";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { __testing, clearActiveEmbeddedRun, setActiveEmbeddedRun, type EmbeddedRunSteeringClosure } from "../runs.js";
import { appendFallbackTransitionSystemEntry, continueFailedTurn } from "./fallback-continuation.js";
import { runInputSystemEntryTurn } from "./input-system-entry.js";
import {
  createEmbeddedRunQueueHandle,
  resolveRunSteeringClosure,
  settleStoppedRunPrompt,
  stopEmbeddedRun,
} from "./queue-handle.js";
import { guardStreamAfterRefusalForSize } from "./refusal-for-size-stream-guard.js";
import { guardStreamAfterRunAbort } from "./run-abort-stream-guard.js";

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

/**
 * A turn whose first model call is held until the test ends it with
 * `outcome`, or until the run is aborted; any later call answers. An abort
 * ends the held call as `abortedAs`: pi-ai's providers report it as
 * "aborted", while the OpenAI WebSocket stream (`openai-ws-stream.ts`) reports
 * it as "error".
 */
function createHeldCallTurn(abortedAs: "aborted" | "error" = "aborted") {
  let markCallStarted!: () => void;
  const callStarted = new Promise<void>((resolve) => {
    markCallStarted = resolve;
  });
  let finishFirstCall: (outcome: "stop" | "error" | "aborted", errorMessage?: string) => void = () => {};
  const calls: string[][] = [];
  const streamFn: StreamFn = (_model, context, options) => {
    calls.push(context.messages.map(messageText));
    const stream = createAssistantMessageEventStream();
    if (calls.length > 1) {
      const message = assistant([{ type: "text", text: "FINAL_OK" }], "stop");
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    }
    let finished = false;
    finishFirstCall = (outcome, errorMessage) => {
      if (finished) {
        return;
      }
      finished = true;
      if (outcome === "stop") {
        stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "FIRST_OK" }], "stop") });
      } else {
        stream.push({
          type: "error",
          reason: outcome,
          error: { ...assistant([], outcome), errorMessage: errorMessage ?? outcome },
        });
      }
      stream.end();
    };
    options?.signal?.addEventListener("abort", () => finishFirstCall(abortedAs), { once: true });
    markCallStarted();
    return stream;
  };
  const finish = (outcome: "stop" | "error" | "aborted", errorMessage?: string) =>
    finishFirstCall(outcome, errorMessage);
  return { streamFn, callStarted, finish, calls };
}

const sessions: AgentSession[] = [];

async function createSession(turn: { streamFn: StreamFn; probeTool?: ToolDefinition }, sessionManager: SessionManager) {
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
    customTools: turn.probeTool ? [turn.probeTool] : [],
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
function registerRun(
  session: AgentSession,
  isCompacting: () => boolean = () => false,
  options: { closedToSteering?: EmbeddedRunSteeringClosure; provider?: string; runAbortSignal?: AbortSignal } = {},
) {
  const handle = createEmbeddedRunQueueHandle({
    session,
    isCompacting,
    abort: () => {},
    origin: { provider: options.provider ?? "webchat" },
    closedToSteering: options.closedToSteering,
    runAbortSignal: options.runAbortSignal ?? new AbortController().signal,
    // As the attempt names its run (`attempt.ts`), whose origin the run holds before pi starts it (`run.ts`,
    // `holdRunTurnOrigin`): the push-time steer check reads it (T-inside-rule).
    runId: REAL_PI_RUN,
  });
  heldRunReleases.push(holdRunTurnOrigin(REAL_PI_RUN, { origin: "operator", passedOn: false }, SESSION_KEY));
  setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "general");
  return handle;
}

/** The run these tests register: the operator's own turn. */
const REAL_PI_RUN = "run-real-pi-operator";
const heldRunReleases: Array<() => void> = [];

/** A teammate's reply as team chat stamps it with its sender's inside origin (`team-chat/runtime.ts:508`). */
const TEAMMATE_STAMP = {
  kind: "inter_session",
  sourceSessionKey: "agent:main:main",
  sourceTool: "teammate",
  origin: "operator",
} as const;

/** The operator's own webchat message, stamped by agent-runner through the owner check (`steer-origin.ts`). */
const OPERATOR_WEBCHAT_STAMP = { kind: "external_user", origin: "operator" } as const;

/** A teammate reply that is armed for the next run when no run takes it now. */
function sendArmedReply(text: string, onQueued: () => void): boolean {
  return steerIntoActiveRun(SESSION_ID, text, {
    source: "inter_session",
    steerId: `steer-${text}`,
    teamChat: incoming,
    inputProvenance: TEAMMATE_STAMP,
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
    inputProvenance: TEAMMATE_STAMP,
    displayText: text,
    onRejected: (reason) => {
      refusal = reason;
    },
  });
  return pushed ? "pushed" : refusal;
}

/** A runtime steer (subagent announce, disk safeguard): untracked, with no fallback once accepted. */
function sendRuntimeSteer(text: string): boolean {
  return steerIntoActiveRun(SESSION_ID, text, { source: "runtime" });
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

/** A webchat message from the same chat, as chat.ts's mid-turn steer sends it: refused reason or "pushed". */
function offerWebchatMessage(text: string): string | undefined {
  let refusal: string | undefined;
  const pushed = steerIntoActiveRun(SESSION_ID, text, {
    source: "user",
    steerId: `user-${text}`,
    displayText: text,
    inputProvenance: OPERATOR_WEBCHAT_STAMP,
    origin: { provider: "webchat" },
    sessionKey: SESSION_KEY,
    onRejected: (reason) => {
      refusal = reason;
    },
  });
  return pushed ? "pushed" : refusal;
}

/** A webchat message accepted mid-turn and tracked to its drain: how it settled is pushed onto `settled`. */
function sendTrackedWebchatMessage(text: string, settled: string[]): boolean {
  return steerIntoActiveRun(SESSION_ID, text, {
    source: "user",
    steerId: `user-${text}`,
    displayText: text,
    inputProvenance: OPERATOR_WEBCHAT_STAMP,
    origin: { provider: "webchat" },
    sessionKey: SESSION_KEY,
    onDrained: () => {
      settled.push("drained");
    },
    onLost: (reason) => {
      settled.push(`lost:${reason}`);
    },
  });
}

/** A work-bearing timer callback from the session-input drain: refused reason or "pushed". */
function offerTimerCallback(text: string): string | undefined {
  let refusal: string | undefined;
  const pushed = steerSystemEntryIntoActiveRun(
    SESSION_ID,
    { type: "timer-callback", text, idempotencyKey: `timer:${text}` },
    {
      sessionKey: SESSION_KEY,
      // A timer the operator's turn set carries that turn's origin (`server-cron.ts`, `deliverSessionInput`).
      messageOrigin: "operator",
      onRejected: (reason) => {
        refusal = reason;
      },
    },
  );
  return pushed ? "pushed" : refusal;
}

afterEach(() => {
  for (const release of heldRunReleases.splice(0)) {
    release();
  }
  resetRunTurnOriginsForTest();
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

  describe("a typed system-entry turn run without tools or with its reply hidden", () => {
    it.each<[string, { disableTools?: boolean; suppressAssistantDisplay?: boolean }]>([
      ["without tools", { disableTools: true }],
      ["with its reply hidden, as the voice prime is", { suppressAssistantDisplay: true }],
    ])("is closed to mid-turn messages when it runs %s, so each keeps a turn of its own", async (_label, passive) => {
      const sessionManager = SessionManager.inMemory("queue-handle-passive");
      const turn = createScriptedTurn();
      const session = await createSession(turn, sessionManager);
      const input = {
        type: "mode-change" as const,
        text: "Voice call started.",
        idempotencyKey: "queue-handle:passive",
      };
      const closure = resolveRunSteeringClosure({ inputSystemEntry: input, ...passive });
      // Registered as the voice prime is: its own origin, on the chat's session key.
      const handle = registerRun(session, () => false, { closedToSteering: closure, provider: "voice" });

      const run = runInputSystemEntryTurn({ session, sessionManager, input, disableTools: passive.disableTools });
      await turn.toolStarted;
      // Before the closure each was pushed into this turn: the user's text and
      // the callback reached a model call with no tools, or a hidden reply.
      expect(closure).toBe("passive-system-entry");
      expect(offerWebchatMessage("USER_MESSAGE")).toBe("origin_mismatch");
      expect(offerTimerCallback("TIMER_WORK")).toBe("origin_mismatch");
      expect(offerNow("TEAMMATE_REPLY")).toBe("origin_mismatch");
      turn.releaseTool();
      await run;

      expect(turn.calls.flat().some((text) => /USER_MESSAGE|TIMER_WORK|TEAMMATE_REPLY/u.test(text))).toBe(false);
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    });

    it("leaves a system-entry turn with tools and a visible reply, and a fallback continuation, open", () => {
      const input = { type: "timer-callback" as const, text: "Check the build.", idempotencyKey: "queue-handle:open" };
      expect(resolveRunSteeringClosure({ inputSystemEntry: input })).toBeUndefined();
      expect(resolveRunSteeringClosure({ inputSystemEntries: [input] })).toBeUndefined();
      // An ordinary turn's fallback continuation carries no system-entry input.
      expect(resolveRunSteeringClosure({ disableTools: true })).toBeUndefined();
      expect(resolveRunSteeringClosure({ suppressAssistantDisplay: true })).toBeUndefined();
      expect(resolveRunSteeringClosure({ inputSystemEntries: [input], disableTools: true })).toBe(
        "passive-system-entry",
      );
      expect(
        resolveRunSteeringClosure({ inputSystemEntry: input, disableTools: true, ownerAuthoritySource: "owner-turn" }),
      ).toBe("owner-turn");
      expect(
        resolveRunSteeringClosure({
          inputSystemEntry: input,
          suppressAssistantDisplay: true,
          closedToSteering: "scheduled-task",
        }),
      ).toBe("scheduled-task");
    });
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

  describe("a steer still queued when a continue() run ends reaches the model", () => {
    const startContinuation = (session: AgentSession, sessionManager: SessionManager) => {
      const entry = seedFailedTurn(session, sessionManager);
      return () => continueFailedTurn(session, entry.idempotencyKey);
    };
    const startSystemEntryTurn = (session: AgentSession, sessionManager: SessionManager) => () =>
      runInputSystemEntryTurn({
        session,
        sessionManager,
        input: { type: "mode-change", text: "Voice call started.", idempotencyKey: "queue-handle:held" },
      });

    it.each([
      ["a model-fallback continuation", startContinuation],
      ["a typed system-entry turn", startSystemEntryTurn],
    ])("when %s's final model call ends in an error", async (_label, prepare) => {
      const sessionManager = SessionManager.inMemory("queue-handle-error-end");
      const turn = createHeldCallTurn();
      const session = await createSession(turn, sessionManager);
      const start = prepare(session, sessionManager);
      const handle = registerRun(session);

      const run = start();
      await turn.callStarted;
      // Accepted during the model call, after the loop's last steering read.
      expect(sendRuntimeSteer("ANNOUNCE_FROM_CHILD")).toBe(true);
      turn.finish("error");
      await run;

      // pi's loop returns on the error without reading the queue again.
      expect(turn.calls).toHaveLength(2);
      expect(turn.calls[0]?.some((text) => text.includes("ANNOUNCE_FROM_CHILD"))).toBe(false);
      expect(turn.calls[1]?.some((text) => text.includes("ANNOUNCE_FROM_CHILD"))).toBe(true);
      expect(session.agent.hasQueuedMessages()).toBe(false);
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    });

    it.each([
      ["a model-fallback continuation", startContinuation],
      ["a typed system-entry turn", startSystemEntryTurn],
    ])("but not when %s's final model call is refused as too long", async (_label, prepare) => {
      const refusal = "400 prompt is too long: 1006581 tokens > 1000000 maximum";
      const sessionManager = SessionManager.inMemory("queue-handle-refused-for-size");
      const turn = createHeldCallTurn();
      const session = await createSession(turn, sessionManager);
      // As the attempt installs it: no call passes, since no compaction call is in flight.
      session.agent.streamFunction = guardStreamAfterRefusalForSize(session.agent.streamFunction, {
        passes: () => false,
      });
      const start = prepare(session, sessionManager);
      const handle = registerRun(session);

      const run = start();
      await turn.callStarted;
      expect(sendRuntimeSteer("ANNOUNCE_FROM_CHILD")).toBe(true);
      turn.finish("error", refusal);
      await run;

      // The history goes to the provider once; resending it could only be refused again.
      expect(turn.calls).toHaveLength(1);
      // The steer is in the transcript, as Pi stores a runtime steer (a custom
      // message), for the turn resumed after compaction.
      const steer = sessionManager.getBranch().find((entry) => entry.type === "custom_message");
      expect(JSON.stringify(steer)).toContain("ANNOUNCE_FROM_CHILD");
      expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: refusal });
      expect(session.agent.hasQueuedMessages()).toBe(false);
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    });

    it("when the steer is pushed while pi's agent_end listeners run", async () => {
      const sessionManager = SessionManager.inMemory("queue-handle-agent-end");
      const turn = createHeldCallTurn();
      const session = await createSession(turn, sessionManager);
      const start = startContinuation(session, sessionManager);
      const handle = registerRun(session);
      let accepted: boolean | undefined;
      const unsubscribe = session.agent.subscribe((event) => {
        if (event.type === "agent_end" && accepted === undefined) {
          accepted = sendRuntimeSteer("ANNOUNCE_AT_AGENT_END");
        }
      });

      const run = start();
      await turn.callStarted;
      turn.finish("stop");
      await run;
      unsubscribe();

      expect(accepted).toBe(true);
      expect(turn.calls).toHaveLength(2);
      expect(turn.calls[1]?.some((text) => text.includes("ANNOUNCE_AT_AGENT_END"))).toBe(true);
      expect(session.agent.hasQueuedMessages()).toBe(false);
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    });

    it.each([
      [
        "a model-fallback continuation",
        (session: AgentSession, sessionManager: SessionManager, runAbortSignal: AbortSignal) => {
          const entry = seedFailedTurn(session, sessionManager);
          return () => continueFailedTurn(session, entry.idempotencyKey, runAbortSignal);
        },
      ],
      [
        "a typed system-entry turn",
        (session: AgentSession, sessionManager: SessionManager, runAbortSignal: AbortSignal) => () =>
          runInputSystemEntryTurn({
            session,
            sessionManager,
            input: { type: "mode-change", text: "Voice call started.", idempotencyKey: "queue-handle:stopped" },
            runAbortSignal,
          }),
      ],
    ])(
      "nor %s stopped while its provider reports the abort as an error, as the OpenAI WebSocket stream does: the user's message is kept for them",
      async (_label, prepare) => {
        const sessionManager = SessionManager.inMemory("queue-handle-aborted-as-error");
        const turn = createHeldCallTurn("error");
        const session = await createSession(turn, sessionManager);
        const runAbort = new AbortController();
        // Behind the guard the attempt installs: once the run's signal has
        // aborted, a model call is answered as aborted and never sent.
        session.agent.streamFunction = guardStreamAfterRunAbort(turn.streamFn, runAbort.signal);
        const start = prepare(session, sessionManager, runAbort.signal);
        const handle = registerRun(session);
        const settled: string[] = [];

        const run = start();
        await turn.callStarted;
        expect(sendTrackedWebchatMessage("USER_BEFORE_STOP", settled)).toBe(true);
        // The run's signal, then the session, without the queue release
        // `stopEmbeddedRun` adds on Stop: this pins continueAgentRun's own
        // check, which is all a yield (the signal alone) has.
        runAbort.abort(new Error("stopped"));
        session.agent.abort();
        await run;
        // The attempt's teardown: a steer the run never took is lost, as aborted.
        flushPendingMidTurnSteersForSession(
          SESSION_ID,
          (ref) => session.messages.includes(ref as (typeof session.messages)[number]),
          true,
        );

        // Run again, pi drained the message into an empty aborted turn and it
        // was settled as delivered, so Stop's paused queue never got it back.
        // The guard kept that turn's call from the provider either way.
        expect(settled).toEqual(["lost:aborted"]);
        expect(session.agent.hasQueuedMessages()).toBe(true);
        expect(session.messages.some((message) => messageText(message).includes("USER_BEFORE_STOP"))).toBe(false);
        expect(turn.calls).toHaveLength(1);
        // The held call ended as an error, not as aborted, and nothing followed it.
        expect(session.agent.state.messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "error",
        });
        clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
      },
    );

    it("but not once the run has been aborted", async () => {
      const sessionManager = SessionManager.inMemory("queue-handle-aborted");
      const turn = createHeldCallTurn();
      const session = await createSession(turn, sessionManager);
      const start = startContinuation(session, sessionManager);
      const handle = registerRun(session);

      const run = start();
      await turn.callStarted;
      expect(sendRuntimeSteer("ANNOUNCE_BEFORE_STOP")).toBe(true);
      session.agent.abort();
      await run;

      expect(turn.calls).toHaveLength(1);
      expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    });
  });
});

/**
 * A share member's words count for the turn from the moment the run reads them (`share-member-turn.ts`), so the first
 * tool the agent calls after them already meets the rule. The real pi session, and the run's real subscriber: nothing
 * here reports a message read by hand.
 */
describe("a share member's words in an ordinary prompt run", () => {
  const joins = {
    "a message": () =>
      steerIntoActiveRun(SESSION_ID, "MEMBER_WORDS", {
        source: "remote_peer",
        sessionKey: SESSION_KEY,
        inputProvenance: shareMemberProvenance("11111111-1111-4111-8111-111111111111", {
          participantId: "22222222-2222-4222-8222-222222222222",
          profile: { displayName: "Jake", installation: "Horizon" },
          agent: { name: "Counsel" },
        }),
        shareMember: true,
      }),
    "a note about a file": () =>
      steerSystemEntryIntoActiveRun(
        SESSION_ID,
        { type: "share-announcement", text: "MEMBER_WORDS", idempotencyKey: "share-file" },
        { sessionKey: SESSION_KEY, messageOrigin: "remote", shareMember: true },
      ),
  };

  it.each(["a message", "a note about a file"] as const)("count once the run has read %s", async (kind) => {
    resetShareMemberTurnsForTest();
    const { streamFn, toolStarted, releaseTool, probeTool } = createScriptedTurn();
    const counted: boolean[] = [];
    let calls = 0;
    const session = await createSession(
      {
        // Two tool calls, one after the other: the words join while the first one runs.
        streamFn: (streamModel, context, options) => {
          calls += 1;
          if (calls !== 2) {
            return streamFn(streamModel, context, options);
          }
          expect(context.messages.map(messageText).join("\n")).toContain("MEMBER_WORDS");
          const stream = createAssistantMessageEventStream();
          const message = assistant([{ type: "toolCall", id: "probe-2", name: "probe", arguments: {} }], "toolUse");
          stream.push({ type: "done", reason: "toolUse", message });
          stream.end();
          return stream;
        },
        probeTool: {
          ...probeTool,
          execute: async () => {
            counted.push(shareMemberWordsInTurn(SESSION_ID));
            return await probeTool.execute();
          },
        },
      },
      SessionManager.inMemory("queue-handle-share-member"),
    );
    const handle = registerRun(session);
    const subscription = subscribeEmbeddedPiSession({ session, runId: REAL_PI_RUN });

    const run = session.prompt("original task");
    await toolStarted;
    expect(joins[kind]()).toBe(true);
    expect(shareMemberWordsInTurn(SESSION_ID)).toBe(false);
    releaseTool();
    await run;

    expect(counted).toEqual([false, true]);
    subscription.unsubscribe();
    clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
  });
});

/**
 * Stop on an ordinary run, started through `AgentSession.prompt`, while a
 * user's mid-turn message is queued for it (#71).
 *
 * pi's own loop runs the agent again after any run while a message is queued
 * (the tail of `_handlePostAgentRun`), an aborted one included. Behind the
 * attempt's stream guard that turn's call is answered as aborted, so the
 * message was drained into an empty aborted turn and settled as delivered:
 * taken, never answered, and never returned. These stop the run with the
 * attempt's own `stopEmbeddedRun`, behind its guard, report a drain the way
 * the run's subscriber does (`handleMessageEnd`), and tear down either before
 * pi has unwound (the attempt's `abortable` stops waiting at once) or after.
 */
describe("an ordinary prompt run stopped while a user's message is queued for it", () => {
  async function startStoppablePromptRun(turn: { streamFn: StreamFn; probeTool?: ToolDefinition }) {
    const sessionManager = SessionManager.inMemory("queue-handle-stopped-prompt");
    const session = await createSession(turn, sessionManager);
    const runAbortController = new AbortController();
    const guarded = guardStreamAfterRunAbort(turn.streamFn, runAbortController.signal);
    // Every model call pi makes, the ones the guard answers included.
    let modelCalls = 0;
    session.agent.streamFunction = (streamModel, context, options) => {
      modelCalls += 1;
      return guarded(streamModel, context, options);
    };
    const handle = registerRun(session, () => false, { runAbortSignal: runAbortController.signal });
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_end") {
        const message = event.message;
        queueMicrotask(() => notifyMidTurnSteerDrained(message));
      }
    });
    const run = session.prompt("original task");
    return {
      session,
      run,
      modelCalls: () => modelCalls,
      stop: () => stopEmbeddedRun({ session, runAbortController, reason: new Error("stopped") }),
      /** The attempt's teardown: a steer the run never took is lost, as aborted. */
      teardown: () => {
        unsubscribe();
        clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
        flushPendingMidTurnSteersForSession(
          SESSION_ID,
          (ref) => session.messages.includes(ref as (typeof session.messages)[number]),
          true,
        );
      },
      transcriptHas: (text: string) =>
        session.messages.some((message) => messageText(message).includes(text)) ||
        JSON.stringify(sessionManager.getEntries()).includes(text),
    };
  }

  it.each([
    ["aborted, as pi-ai's providers do", "after pi has unwound", "aborted"],
    ["aborted, as pi-ai's providers do", "before pi has unwound", "aborted"],
    ["an error, as the OpenAI WebSocket stream does", "after pi has unwound", "error"],
    ["an error, as the OpenAI WebSocket stream does", "before pi has unwound", "error"],
  ] as const)(
    "makes no further model call and returns the message lost:aborted when the provider reports the abort as %s and the attempt tears down %s",
    async (_shape, order, abortedAs) => {
      const turn = createHeldCallTurn(abortedAs);
      const run = await startStoppablePromptRun(turn);
      const settled: string[] = [];

      await turn.callStarted;
      expect(sendTrackedWebchatMessage("USER_BEFORE_STOP", settled)).toBe(true);
      expect(run.stop()).toBe(true);
      if (order === "before pi has unwound") {
        run.teardown();
        await run.run;
      } else {
        await run.run;
        run.teardown();
      }

      // pi ran the agent again for the queued message: a second call, answered by the guard.
      expect(run.modelCalls()).toBe(1);
      expect(turn.calls).toHaveLength(1);
      expect(settled).toEqual(["lost:aborted"]);
      expect(run.transcriptHas("USER_BEFORE_STOP")).toBe(false);
      expect(run.session.agent.hasQueuedMessages()).toBe(false);
      // The held call ended as the provider reported it, and nothing followed it.
      expect(run.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: abortedAs });
    },
  );

  it("refuses a message sent once the run is stopped, so the sender's fallback gives it a turn of its own", async () => {
    const turn = createHeldCallTurn("error");
    const run = await startStoppablePromptRun(turn);

    await turn.callStarted;
    expect(run.stop()).toBe(false);
    // pi is still unwinding, and both its streaming flags are still set.
    expect(run.session.isStreaming).toBe(true);
    expect(run.session.agent.state.isStreaming).toBe(true);
    expect(offerWebchatMessage("USER_AFTER_STOP")).toBe("not_streaming");
    await run.run;
    run.teardown();

    expect(run.modelCalls()).toBe(1);
    expect(run.transcriptHas("USER_AFTER_STOP")).toBe(false);
  });

  it("does not drain the message into the stopped run at the tool seam when Stop lands while a tool runs", async () => {
    const turn = createScriptedTurn();
    const run = await startStoppablePromptRun(turn);
    const settled: string[] = [];

    await turn.toolStarted;
    expect(sendTrackedWebchatMessage("USER_DURING_TOOL", settled)).toBe(true);
    expect(run.stop()).toBe(true);
    turn.releaseTool();
    await run.run;
    run.teardown();

    expect(settled).toEqual(["lost:aborted"]);
    // pi's loop still asks for the call after the tool, and the guard answers it.
    expect(turn.calls).toHaveLength(1);
    expect(run.transcriptHas("USER_DURING_TOOL")).toBe(false);
    expect(run.session.agent.hasQueuedMessages()).toBe(false);
  });
});

/**
 * A browser voice call's turn whose caller left. A barge-in cancels the voice
 * tunnel's request, the endpoint's disconnect handler aborts the run with
 * connection_lost (gateway/openai-http.ts), and the attempt stops it with
 * stopEmbeddedRun. The voice-bot sends only the newest utterance, so a
 * sentence split by a pause reaches the model whole only through the
 * transcript: the caller's words must stay there (mai, 2026-11-13). These
 * drive the real pi session behind the guard the attempt installs.
 */
describe("a voice turn whose caller left", () => {
  const callerLeft = () => makeAbortReason("connection_lost", "caller disconnected before the turn finished");

  it("keeps the caller's words when the turn is stopped mid-call, so the next turn's model sees both halves", async () => {
    const turn = createHeldCallTurn();
    const sessionManager = SessionManager.inMemory("voice-caller-left-mid-call");
    const session = await createSession(turn, sessionManager);
    const first = new AbortController();
    session.agent.streamFunction = guardStreamAfterRunAbort(turn.streamFn, first.signal);
    const firstRun = session.prompt("FIRST_HALF");
    await turn.callStarted;
    stopEmbeddedRun({ session, runAbortController: first, reason: callerLeft() });
    await firstRun;

    // The caller's next turn runs on an attempt of its own.
    const second = new AbortController();
    session.agent.streamFunction = guardStreamAfterRunAbort(turn.streamFn, second.signal);
    await session.prompt("SECOND_HALF");

    expect(turn.calls).toHaveLength(2);
    expect(turn.calls[1]).toEqual(expect.arrayContaining(["FIRST_HALF", "SECOND_HALF"]));
    expect(JSON.stringify(sessionManager.getEntries())).toContain("FIRST_HALF");
  });

  it("writes the caller's words before the attempt lets go, and never reaches the provider, when its prompt runs after the stop", async () => {
    // A turn whose caller left while it waited in the session lane starts with
    // its abort signal already fired: the attempt stops the run, then prompts,
    // and waits for that prompt (settleStoppedRunPrompt) before its teardown.
    const turn = createHeldCallTurn();
    const sessionManager = SessionManager.inMemory("voice-caller-left-queued");
    const session = await createSession(turn, sessionManager);
    const runAbortController = new AbortController();
    session.agent.streamFunction = guardStreamAfterRunAbort(turn.streamFn, runAbortController.signal);
    stopEmbeddedRun({ session, runAbortController, reason: callerLeft() });

    const prompting = session.prompt("QUEUED_WORDS");
    // pi appends the words a few async steps in: a teardown that did not wait
    // could dispose the session before they land.
    expect(JSON.stringify(sessionManager.getEntries())).not.toContain("QUEUED_WORDS");
    await settleStoppedRunPrompt(prompting);

    expect(turn.calls).toHaveLength(0);
    expect(session.messages.map(messageText)).toContain("QUEUED_WORDS");
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
    expect(JSON.stringify(sessionManager.getEntries())).toContain("QUEUED_WORDS");
  });
});
