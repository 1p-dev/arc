import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { afterEach, describe, expect, it } from "vitest";
import { __testing as turnChainTesting, teamChatTurnChain } from "../../sessions/team-chat-turn-chain.js";
import { __testing as turnSendersTesting } from "../../sessions/team-chat-turn-senders.js";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "../pi-embedded-runner/run/attempt.js";
import { installIncomingTeamChatRunInputRecord } from "../pi-embedded-runner/run/team-chat-run-input.js";
import { __testing, clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "../pi-embedded-runner/team-chat-model-context.js";
import {
  __testingPendingSteers,
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
} from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { finalizeSystemMessagesForModel } from "../system-message-context.js";
import { resolveJobCreatedBySession } from "../tools/jobs/job-create.js";

/**
 * A teammate `send` that lands while the target is mid-turn takes the steer
 * route: `steerIntoActiveRun` queues the hidden mid-turn record plus the typed
 * guidance, and pi drains both at the next seam. The shakedown of 0.3.188
 * reported that body arriving EMPTY (finding F1), so this drives the real pi
 * loop with the real steer and reads the exact provider-bound payload.
 */

const SESSION_ID = "session-mid-turn";
const BODY = "STAND DOWN: stop the essay and quote this sentence back to me verbatim.";
const MARKER = '[Team chat: message from agent "main", not the operator]';

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:dashboard:parent",
  toAgentId: "writer",
  toSessionKey: "agent:writer:subagent:a2a-1",
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: true,
};

const model = {
  api: "anthropic-messages",
  provider: "anthropic",
  id: "test-model",
} as Model<"anthropic-messages">;

function completedStream(text: string) {
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "done",
    reason: "stop",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 3,
    } as AssistantMessage,
  });
  stream.end();
  return stream;
}

/** The exact handle shape `run/attempt.ts` publishes for an active embedded run. */
function installActiveRunHandle(agent: Agent) {
  setActiveEmbeddedRun(SESSION_ID, {
    queueMessage: async (text: string) => {
      agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage);
    },
    steerCustom: (message) => {
      const msg = {
        role: "custom" as const,
        customType: message.customType,
        content: message.content,
        display: message.display ?? false,
        details: message.details,
        timestamp: Date.now(),
      };
      agent.steer(msg as unknown as AgentMessage);
      return msg;
    },
    steerMessage: (message) => {
      agent.steer(message);
      return message;
    },
    isStreaming: () => agent.state.isStreaming,
    isCompacting: () => false,
    abort: () => {},
  });
}

function textOf(messages: AgentMessage[] | undefined): string {
  return JSON.stringify(messages ?? []);
}

function countMarkers(payload: string): number {
  return payload.split(JSON.stringify(MARKER).slice(1, -1)).length - 1;
}

describe("mid-turn teammate delivery to a busy agent", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
    turnChainTesting.reset();
    turnSendersTesting.reset();
  });

  it("hands the model the whole teammate body, attributed exactly once", async () => {
    const contexts: Context[] = [];
    let steered = false;
    const agent = new Agent({
      initialState: { model, tools: [], messages: [] },
      // The wiring `pi-coding-agent`'s SDK gives every real session: its own
      // custom-aware `convertToLlm` (pi-agent-core's default drops every
      // `role: "custom"` record) plus the runtime's system-entry rendering.
      convertToLlm,
      transformContext: async (messages) => finalizeSystemMessagesForModel(messages),
      streamFn: (_model, context) => {
        contexts.push(context);
        if (!steered) {
          // The teammate send lands while this turn is still streaming: the
          // busy-agent case the shakedown could not get past.
          steered = true;
          const accepted = steerIntoActiveRun(SESSION_ID, BODY, {
            source: "inter_session",
            steerId: "delivery-1",
            clientMessageId: "delivery-1",
            displayText: BODY,
            // Its sender's turn's origin, as the team chat stamps it (`team-chat/runtime.ts`).
            inputProvenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey, origin: "operator" },
            teamChat: incoming,
          });
          expect(accepted).toBe(true);
        }
        return completedStream("working on the essay");
      },
    });
    agent.steeringMode = "all";
    agent.streamFunction = wrapStreamFnSanitizeMalformedToolCalls(agent.streamFunction, new Set(), {
      validateGeminiTurns: false,
      validateAnthropicTurns: true,
    } as never);
    // The run that is busy was started by an earlier teammate turn, so the
    // attempt stamps that turn with its record and installs the annotator to
    // read it back.
    installIncomingTeamChatRunInputRecord({ agent, teamChat: { record: incoming } });
    agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(agent.streamFunction);
    installActiveRunHandle(agent);

    await agent.prompt("Write a 2000 word essay about lighthouses.");

    // Two provider calls: the busy turn, then the one the drained steer forces.
    expect(contexts).toHaveLength(2);
    const delivered = (contexts[1]?.messages ?? []) as AgentMessage[];

    // The whole body reaches the model, inside its mid-turn envelope.
    const midTurn = delivered.find((message) => textOf([message]).includes("[Mid-turn message from agent"));
    expect(midTurn).toBeDefined();
    expect(textOf([midTurn as AgentMessage])).toContain(BODY);
    // Attributed exactly once: the envelope already carries the header.
    expect(countMarkers(textOf([midTurn as AgentMessage]))).toBe(1);

    // F8, inside one run: the teammate turn that started the run is attributed
    // on the request that delivered it AND on every request after it.
    expect(countMarkers(textOf([contexts[0]?.messages?.[0] as AgentMessage]))).toBe(1);
    expect(countMarkers(textOf([delivered[0]]))).toBe(1);

    // The typed guidance still arrives beside it, and is not merged into it.
    const guidance = delivered.at(-1) as AgentMessage;
    expect(guidance).toMatchObject({ provenance: { kind: "internal_system" } });
    expect(textOf([guidance])).toContain("agent:main:dashboard:parent");
    expect(countMarkers(textOf([guidance]))).toBe(0);
  });

  // instance.example.com, 21 Nov: main was busy when a Claude Code chat's answers reached it, and every send of that one turn
  // carried the chain of the message that started it, so the pair answered each other at `hopsRemaining: 98` without
  // end. The turn's sends count from the furthest message it read.
  it("moves the busy turn's chain to the steered message's once the turn reads it, until the run ends", () => {
    const SESSION_KEY = "agent:writer:subagent:a2a-1";
    const steeredRecord: TeamChatRecord = { ...incoming, chain: { id: "chain-x", hop: 41 } };
    const steered: unknown[] = [];
    const handle: Parameters<typeof setActiveEmbeddedRun>[1] = {
      queueMessage: async () => {},
      steerCustom: (message) => {
        steered.push(message);
        return message;
      },
      steerMessage: (message) => {
        steered.push(message);
        return message;
      },
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
    };
    setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);

    expect(
      steerIntoActiveRun(SESSION_ID, BODY, {
        source: "inter_session",
        steerId: "delivery-2",
        clientMessageId: "delivery-2",
        sessionKey: SESSION_KEY,
        // Its sender's turn's origin, as the team chat stamps it (`team-chat/runtime.ts`).
        inputProvenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey, origin: "operator" },
        teamChat: steeredRecord,
      }),
    ).toBe(true);
    // Queued, not read: the turn has not taken it in yet.
    expect(teamChatTurnChain(SESSION_KEY, { id: "chain-x", hop: 2 })).toEqual({ id: "chain-x", hop: 2 });

    // pi reads the message at its next seam (the subscribe handler tells the steer it was drained).
    for (const message of steered) {
      notifyMidTurnSteerDrained(message);
    }
    // The run started on hop 2 of the same chain; it read hop 41, so its next send is hop 42.
    expect(teamChatTurnChain(SESSION_KEY, { id: "chain-x", hop: 2 })).toEqual({ id: "chain-x", hop: 41 });

    clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    expect(teamChatTurnChain(SESSION_KEY)).toBeUndefined();
  });

  it("sends a new job's questions to the chat that creates it once the turn has read a second teammate's message", () => {
    const SESSION_KEY = "agent:writer:subagent:a2a-1";
    let steered: unknown[] = [];
    const push = (message: unknown) => {
      steered.push(message);
      return message;
    };
    const handleOf = (runId: string) =>
      ({
        runId,
        queueMessage: async () => {},
        steerCustom: push,
        steerMessage: push,
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
      }) as unknown as Parameters<typeof setActiveEmbeddedRun>[1];
    let handle = handleOf("run-1");
    const steerFrom = (fromSessionKey: string, steerId: string) =>
      steerIntoActiveRun(SESSION_ID, BODY, {
        source: "inter_session",
        steerId,
        clientMessageId: steerId,
        sessionKey: SESSION_KEY,
        inputProvenance: { kind: "inter_session", sourceSessionKey: fromSessionKey, origin: "operator" },
        teamChat: { ...incoming, fromSessionKey },
      });
    const read = () => {
      for (const message of steered) {
        notifyMidTurnSteerDrained(message);
      }
      steered = [];
    };
    const createdBy = (runId = "run-1") => resolveJobCreatedBySession(SESSION_KEY, incoming, runId);
    setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);

    expect(steerFrom(incoming.fromSessionKey, "same-sender")).toBe(true);
    read();
    expect(createdBy()).toBe(incoming.fromSessionKey);

    expect(steerFrom("agent:planner:dashboard:other", "second-sender")).toBe(true);
    // Queued, not read: the turn knows one sender.
    expect(createdBy()).toBe(incoming.fromSessionKey);
    read();
    expect(createdBy()).toBe(SESSION_KEY);

    // A retry or a fallback of the turn is the same run, and still knows both.
    clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    handle = handleOf("run-1");
    setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    expect(createdBy()).toBe(SESSION_KEY);

    // A message whose reading is only noticed after the run ended stays that run's: the next one starts from its own.
    expect(steerFrom("agent:planner:dashboard:other", "read-late")).toBe(true);
    clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    flushPendingMidTurnSteersForSession(SESSION_ID, () => true);
    expect(createdBy("run-2")).toBe(incoming.fromSessionKey);
  });

  // Security review of lane N, finding 1: a harness's `manager_respond` report steered into its starter's busy turn
  // counts on its chain too, so a starter and its harness stop at the loop limit.
  it("moves the busy turn's chain to a steered harness report's once the turn reads it", () => {
    const SESSION_KEY = "agent:writer:subagent:a2a-1";
    const steered: unknown[] = [];
    const handle: Parameters<typeof setActiveEmbeddedRun>[1] = {
      queueMessage: async () => {},
      steerCustom: (message) => {
        steered.push(message);
        return message;
      },
      steerMessage: (message) => {
        steered.push(message);
        return message;
      },
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
    };
    setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);

    expect(
      steerIntoActiveRun(SESSION_ID, "Done.", {
        source: "remote_peer",
        steerId: "report-1",
        clientMessageId: "report-1",
        sessionKey: SESSION_KEY,
        inputProvenance: {
          kind: "remote_peer",
          sourceChannel: "mcp",
          sourceTool: "player-one-mcp",
          remoteAuthor: { kind: "agent", displayName: "fix it", peerId: "mcp:agent:claude:acp:child" },
          origin: "operator",
          chain: { id: "chain-r", hop: 41 },
        },
      }),
    ).toBe(true);
    for (const message of steered) {
      notifyMidTurnSteerDrained(message);
    }
    expect(teamChatTurnChain(SESSION_KEY, { id: "chain-r", hop: 2 })).toEqual({ id: "chain-r", hop: 41 });

    clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
  });
});
