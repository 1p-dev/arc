import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { describe, expect, it, vi } from "vitest";
import {
  buildTeamChatTranscriptMessage,
  type TeamChatRecord,
  type TeamChatRunContext,
} from "../../sessions/team-chat.js";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import { installAgentReplyTimeContext } from "./run/reply-time-context.js";
import { installIncomingTeamChatRunInputRecord } from "./run/team-chat-run-input.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "./team-chat-model-context.js";
import { installToolResultContextGuard } from "./tool-result-context-guard.js";

/**
 * The 0.3.193 shakedown of tenant-1a2b3c4e reported team-chat messages "delivered
 * with an empty body", five times in five sessions (N5). Nothing was delivered
 * empty: the driver's own transcript holds NO record at either of the two
 * moments it reported one. What the model was handed was the runtime's own
 * hidden time context wearing a teammate's name.
 *
 * `installAgentReplyTimeContext` appends an `player-one.reply_time_context`
 * custom record at pi's steering seam, so it is the LAST message of the
 * provider payload. `convertToLlm` rebuilds every custom record as a bare
 * `{ role: "user", content, timestamp }` -- customType, details and provenance
 * all gone -- and the annotator's run-record fallback then marked it:
 *
 *   [Team chat: message from agent "sysadmin", not the operator]
 *
 *   [system] time: 10:12:09pm 5/Sep/2026 UTC [/system]
 *
 * A teammate message with no body, and the teammate's real turn left bare on
 * the same request.
 *
 * This drives the real pi session (the SDK's custom-aware `convertToLlm`, the
 * real reply-time installer, the real annotator) and reads the exact
 * provider-bound payload.
 */

const minuteStart = Date.UTC(2026, 8, 5, 22, 10, 13, 0);
const replyTimeContext = "[system] time: 10:10:33pm 5/Sep/2026 UTC [/system]";
const inboundContext =
  "[system] time: 10:10:13pm 5/Sep/2026 UTC [/system]\n\n" +
  'Sender (untrusted metadata):\n```json\n{\n  "label": "team-chat",\n  "id": "sysadmin"\n}\n```';
const BODY = "Heads up: job 703e15c2 was cancelled mid-flight. Stated reason: shakedown interrupt probe I.1.";
const MARKER = '[Team chat: message from agent "sysadmin", not the operator]';

const incoming: TeamChatRecord = {
  threadId: "thread-319d606a",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-e5b23466",
  toAgentId: "main",
  toSessionKey: "agent:main:dashboard:23ddf091",
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: false,
};

const runContext: TeamChatRunContext = { record: incoming, runId: "run-c06df44e" };

const testModel: Model<"openai-completions"> = {
  id: "team-chat-payload-test",
  name: "Team chat payload test",
  api: "openai-completions",
  provider: "team-chat-test-provider",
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
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: minuteStart + 21_000,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  return stream;
}

function raw(message: unknown): Record<string, unknown> {
  return message as Record<string, unknown>;
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      const text = (block as { type?: unknown; text?: unknown }).text;
      return (block as { type?: unknown }).type === "text" && typeof text === "string" ? text : "";
    })
    .join("\n");
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function createHarness(name: string, existingSessionManager?: SessionManager) {
  const contexts: Parameters<StreamFn>[1][] = [];
  const streamFn = vi.fn<StreamFn>((_model, context) => {
    contexts.push(context);
    return completedStream("noted");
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
  // A caller that passes one drives a SECOND run over the transcript the first
  // run wrote, which is how a replayed message reaches the model.
  const sessionManager = existingSessionManager ?? SessionManager.inMemory(name);
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(testModel)).runtime,
    model: testModel,
    tools: [],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  return { session, streamFn, contexts, sessionManager };
}

/** The tenant's shape: an inbound-context record carrying the sender envelope. */
async function sendInboundContext(harness: Harness): Promise<void> {
  await harness.session.sendCustomMessage(
    {
      customType: "player-one.inbound_context",
      content: inboundContext,
      display: false,
      details: { source: "request_context" },
    },
    { triggerTurn: false },
  );
}

function markerCount(messages: AgentMessage[], marker: string): number {
  return messages.map(textOf).join("\n").split(marker).length - 1;
}

describe("team-chat attribution against the real pi payload", () => {
  it("attributes the teammate turn and never the runtime's hidden time context", async () => {
    const harness = await createHarness("team-chat-model-context");
    const { session, streamFn, contexts } = harness;
    // The wrapper order `run/attempt.ts` installs: the run input is stamped
    // with the run's record before pi takes it, and the annotator sits outside
    // the provider call and inside the tool-name wrappers.
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(streamFn);
    await sendInboundContext(harness);
    const remove = installAgentReplyTimeContext({
      agent: session.agent,
      now: () => minuteStart + 20_000,
    });

    try {
      // A teammate `send` to an idle agent arrives as its own turn.
      await session.prompt(BODY);

      expect(streamFn).toHaveBeenCalledOnce();
      const delivered = (contexts[0]?.messages ?? []) as AgentMessage[];

      // The hidden reply-time record is the last message of the payload: the
      // exact seat the marker was landing in.
      const last = delivered.at(-1);
      expect(textOf(last)).toBe(replyTimeContext);
      expect(markerCount(delivered, MARKER)).toBe(1);

      // The one marker is on the teammate's own words, with the body whole.
      const marked = delivered.filter((message) => textOf(message).includes(MARKER));
      expect(marked).toHaveLength(1);
      expect(textOf(marked[0])).toBe(`${MARKER}\n\n${BODY}`);

      // The inbound-context record, sender envelope and all, is not teammate
      // speech either.
      const inbound = delivered.find((message) => textOf(message) === inboundContext);
      expect(inbound).toBeDefined();
    } finally {
      remove();
      unstamp?.();
      session.dispose();
    }
  });

  /**
   * Partial shakedown of 0.3.194, abnormality N1.
   *
   * A teammate turn delivered to an IDLE receiver was marked on both provider
   * requests of the run it arrived in and on NO request of any later run, while
   * the five mid-turn deliveries of the same session kept their markers
   * throughout. The mid-turn ones are not attributed by the annotator at all:
   * `formatMidTurnSteerText` writes the marker INTO the steered envelope, so it
   * is replayed as text and needs nothing to re-apply it. The idle delivery has
   * only the annotator, and the annotator was installed for the delivering run
   * alone -- `run/attempt.ts` armed it from that run's own team-chat record, so
   * an ordinary turn on the same session ran with no annotator and every
   * teammate turn in its history reached the model as plain operator speech.
   *
   * Two real runs over ONE transcript: the delivery, then a plain turn.
   */
  it("keeps the marker on an idle delivery when a later plain run replays it", async () => {
    // Run 1: the delivery. Both halves of attribution armed, as `run/attempt.ts`
    // arms them for a run whose own input is the teammate's message.
    const first = await createHarness("team-chat-idle-replay");
    const sessionManager = first.sessionManager;
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: first.session.agent, teamChat: runContext });
    first.session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(first.streamFn);
    const removeFirst = installAgentReplyTimeContext({ agent: first.session.agent, now: () => minuteStart + 20_000 });
    try {
      await first.session.prompt(BODY);
      const delivered = (first.contexts[0]?.messages ?? []) as AgentMessage[];
      // The control: the delivering run does attribute it, so run 2 below is
      // reading a session whose marker was there to keep.
      expect(markerCount(delivered, MARKER)).toBe(1);
    } finally {
      removeFirst();
      unstamp?.();
      first.session.dispose();
    }

    // What the transcript holds between the runs: the record, and NOT the
    // header. The marker is provider-copy-only
    // (`engram/events/2026/08/01.md`), so replay has to re-apply it from the
    // record rather than find it in the stored text.
    const stored = sessionManager.buildSessionContext().messages;
    const teammate = stored.find((message) => raw(message).teamChat !== undefined);
    expect(raw(teammate).teamChat).toEqual({ ...incoming, runId: runContext.runId });
    expect(textOf(teammate)).toBe(BODY);
    expect(stored.map(textOf).join("\n")).not.toContain("not the operator]");

    // Run 2: an ordinary operator turn on the same session. Nothing about this
    // run is a team-chat delivery, so neither half of attribution is armed --
    // which is exactly the shape N1 reported.
    const second = await createHarness("team-chat-idle-replay", sessionManager);
    second.session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(second.streamFn);
    const removeSecond = installAgentReplyTimeContext({
      agent: second.session.agent,
      now: () => minuteStart + 90_000,
    });
    try {
      await second.session.prompt("what did you make of that?");

      const replayed = (second.contexts[0]?.messages ?? []) as AgentMessage[];
      // The replayed teammate turn is still attributed, exactly once, and its
      // body is whole.
      const marked = replayed.filter((message) => textOf(message).includes(MARKER));
      expect(marked.map(textOf)).toEqual([`${MARKER}\n\n${BODY}`]);
      expect(markerCount(replayed, "not the operator]")).toBe(1);
      // This run's own operator turn is not teammate speech, and neither is the
      // runtime's hidden reply-time record, which is the payload's last message.
      expect(textOf(replayed.at(-1))).toBe("[system] time: 10:11:43pm 5/Sep/2026 UTC [/system]");
      expect(replayed.map(textOf)).toContain("what did you make of that?");
    } finally {
      removeSecond();
      second.session.dispose();
    }
  });

  // Two incoming records in one payload: the turn this run is delivering and
  // one replayed from the transcript. Each is attributed to its own sender,
  // exactly once -- there is no per-run budget to run out of.
  it("gives two incoming records in one run one marker each", async () => {
    const harness = await createHarness("team-chat-model-context-two-records");
    const { session, streamFn, contexts } = harness;
    const researcher: TeamChatRecord = { ...incoming, fromAgentId: "researcher", threadId: "thread-77" };
    const researcherMarker = '[Team chat: message from agent "researcher", not the operator]';
    session.agent.state.messages.push(
      buildTeamChatTranscriptMessage({ message: "the earlier delivery", teamChat: researcher }, minuteStart - 5_000),
      { role: "assistant", content: [{ type: "text", text: "on it" }], timestamp: minuteStart - 4_000 } as AgentMessage,
    );
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(streamFn);
    await sendInboundContext(harness);
    const remove = installAgentReplyTimeContext({ agent: session.agent, now: () => minuteStart + 20_000 });

    try {
      await session.prompt(BODY);

      const delivered = (contexts[0]?.messages ?? []) as AgentMessage[];
      expect(markerCount(delivered, MARKER)).toBe(1);
      expect(markerCount(delivered, researcherMarker)).toBe(1);
      expect(textOf(delivered[0])).toBe(`${researcherMarker}\n\nthe earlier delivery`);
      const marked = delivered.filter((message) => textOf(message).includes("not the operator]"));
      expect(marked).toHaveLength(2);
    } finally {
      remove();
      unstamp?.();
      session.dispose();
    }
  });

  // No record anywhere means no marker anywhere. The old fallback would have
  // spent itself on whatever user message happened to be newest, which in a
  // team-chat turn is the runtime's own reply-time record.
  it("marks nothing when the run input carries no record", async () => {
    const harness = await createHarness("team-chat-model-context-no-record");
    const { session, streamFn, contexts } = harness;
    // The stamp installer is deliberately NOT armed.
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(streamFn);
    await sendInboundContext(harness);
    const remove = installAgentReplyTimeContext({ agent: session.agent, now: () => minuteStart + 20_000 });

    try {
      await session.prompt(BODY);

      const delivered = (contexts[0]?.messages ?? []) as AgentMessage[];
      expect(markerCount(delivered, "not the operator]")).toBe(0);
      expect(textOf(delivered.at(-1))).toBe(replyTimeContext);
      expect(delivered.map(textOf)).toContain(BODY);
    } finally {
      remove();
      session.dispose();
    }
  });

  // The bounded-context guard wraps `transformContext`, so it rewrites and
  // re-copies every message on the way to the provider, compacting tool output
  // as the budget demands. Attribution reads one message's own record, so a
  // neighbour being rewritten out from under it changes nothing.
  it("attributes the same turn when the bounded-context guard rewrites its neighbours", async () => {
    const harness = await createHarness("team-chat-model-context-bounded");
    const { session, streamFn, contexts } = harness;
    session.agent.state.messages.push(
      buildTeamChatTranscriptMessage({ message: "the earlier delivery", teamChat: incoming }, minuteStart - 5_000),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
        timestamp: minuteStart - 4_500,
      } as unknown as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "x".repeat(40_000) }],
        timestamp: minuteStart - 4_000,
      } as unknown as AgentMessage,
    );
    const unbound = installToolResultContextGuard({ agent: session.agent, contextWindowTokens: 200 });
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(streamFn);
    const remove = installAgentReplyTimeContext({ agent: session.agent, now: () => minuteStart + 20_000 });

    try {
      await session.prompt(BODY);

      const delivered = (contexts[0]?.messages ?? []) as AgentMessage[];
      // The control that the guard really did rewrite the payload.
      const toolText = delivered.map(textOf).join("\n");
      expect(toolText).not.toContain("x".repeat(40_000));
      expect(toolText).toContain("[compacted: tool output removed to free context]");

      expect(markerCount(delivered, MARKER)).toBe(2);
      expect(textOf(delivered[0])).toBe(`${MARKER}\n\nthe earlier delivery`);
      const runInput = delivered.find((message) => textOf(message).endsWith(BODY));
      expect(textOf(runInput)).toBe(`${MARKER}\n\n${BODY}`);
    } finally {
      remove();
      unstamp?.();
      unbound();
      session.dispose();
    }
  });

  /**
   * The identity evidence the proper fix rests on, read at the real boundary.
   *
   * pi builds the provider payload in two steps
   * (`pi-agent-core/dist/agent-loop.js:180-189`): `transformContext(messages)`
   * and then `convertToLlm(messages)`. The SDK's `transformContext` is the
   * extension runner's `emitContext`, whose first statement is
   * `structuredClone(messages)`
   * (`pi-coding-agent/dist/core/extensions/runner.js:746`), so NO payload
   * message is the object the agent holds -- identity has to be carried in the
   * data. `convertToLlm` then returns `user` records untouched and rebuilds a
   * `custom` record as `{ role: "user", content, timestamp: m.timestamp }`
   * (`pi-coding-agent/dist/core/messages.js:88-95`), so `customType`,
   * `details` and `provenance` are gone and `timestamp` is the only field of a
   * custom record that reaches the model side.
   *
   * What that leaves for attribution: a persisted teammate turn carries its own
   * `teamChat` record all the way to the payload, and the current run's input
   * carries nothing at all, because the record is applied to the PERSISTED copy
   * only (`applyTeamChatToPersistedMessage`). That absence is the whole reason
   * the annotator has a fallback.
   */
  it("carries timestamps and own records through the adapter, and the run input carries neither", async () => {
    const contexts: Parameters<StreamFn>[1][] = [];
    const streamFn = vi.fn<StreamFn>((_model, context) => {
      contexts.push(context);
      return completedStream("noted");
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
    const sessionManager = SessionManager.inMemory("team-chat-model-context-identity");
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

    const replayedAt = minuteStart - 5_000;
    session.agent.state.messages.push(
      buildTeamChatTranscriptMessage({ message: "earlier teammate turn", teamChat: incoming }, replayedAt),
    );
    await session.sendCustomMessage(
      {
        customType: "player-one.inbound_context",
        content: inboundContext,
        display: false,
        details: { source: "request_context" },
      },
      { triggerTurn: false },
    );
    const replyTimeAt = minuteStart + 20_000;
    const remove = installAgentReplyTimeContext({ agent: session.agent, now: () => replyTimeAt });

    try {
      await session.prompt(BODY);
      expect(streamFn).toHaveBeenCalledOnce();
      const delivered = (contexts[0]?.messages ?? []) as AgentMessage[];
      const state = session.agent.state.messages;

      // The payload is the state up to the assistant reply, in the same order:
      // the replayed teammate turn, the inbound-context record, the run input,
      // the reply-time record.
      expect(delivered).toHaveLength(4);
      expect(state.slice(0, 4).map((message) => raw(message).role)).toEqual(["user", "custom", "user", "custom"]);
      expect(delivered.map((message) => raw(message).role)).toEqual(["user", "user", "user", "user"]);

      // 1. Every timestamp survives the adapter byte for byte, custom records
      //    included -- the reply-time record's is the exact number our own
      //    installer chose.
      expect(delivered.map((message) => raw(message).timestamp)).toEqual(
        state.slice(0, 4).map((message) => raw(message).timestamp),
      );
      expect(raw(delivered[3]).timestamp).toBe(replyTimeAt);
      expect(raw(delivered[0]).timestamp).toBe(replayedAt);

      // 2. No payload message is the object the agent holds: `emitContext`
      //    deep-clones before any extension runs, so `===` proves nothing and
      //    identity must travel as data.
      delivered.forEach((message, index) => {
        expect(message).not.toBe(state[index]);
      });

      // 3. A user message's own record survives whole. This is what F8's
      //    per-message attribution reads.
      expect(raw(delivered[0]).teamChat).toEqual(incoming);

      // 4. A custom record arrives stripped: customType, details and
      //    provenance are gone, so a runtime-injected context record is
      //    indistinguishable from a user turn by anything except its timestamp.
      for (const index of [1, 3]) {
        expect(raw(delivered[index]).customType).toBeUndefined();
        expect(raw(delivered[index]).details).toBeUndefined();
        expect(raw(delivered[index]).provenance).toBeUndefined();
        expect(raw(delivered[index]).teamChat).toBeUndefined();
      }
      expect(raw(state[1]).details).toEqual({ source: "request_context" });
      expect(raw(state[3]).details).toEqual({ source: "reply_time" });

      // 5. The gap: the run's own input reaches the model with NO record, in
      //    memory or in the payload. `applyTeamChatToPersistedMessage` stamps
      //    the persisted copy, never pi's, and a `TeamChatRecord` carries no
      //    timestamp of its own -- so the run's record has nothing to be
      //    matched to the run input BY.
      expect(raw(state[2]).teamChat).toBeUndefined();
      expect(raw(delivered[2]).teamChat).toBeUndefined();
      expect(textOf(delivered[2])).toBe(BODY);
      expect(Object.hasOwn(incoming as unknown as Record<string, unknown>, "timestamp")).toBe(false);
    } finally {
      remove();
      session.dispose();
    }
  });
});
