/**
 * `ask_agent` on a Fast voice call: the caller's request becomes a turn of the
 * full agent in the call's own chat, and the agent's answer goes back to the
 * voice.
 *
 * The request is a typed `voice-request` entry, not a user message: the
 * operator's own words are already in the chat as the call's transcript, and
 * this is the voice model passing them on. The turn runs with the chat's
 * ordinary tools (`engram/runtime-policy.ts`) and the chat's own model, and
 * its reply is shown in the chat like any other. Requests from one call run
 * one at a time, each its own turn: a second waits here for the first, so it
 * never lands inside the first turn as a steer and its answer is its own.
 *
 * The voice waits for the answer up to `ASK_AGENT_WAIT_MS` from asking, the
 * wait behind earlier requests included. A turn that takes longer, or a call
 * that ends first, is not stopped: the agent finishes and its answer is in the
 * chat. A request still waiting when its call ends is not run, and a call has
 * at most `MAX_REQUESTS_IN_HAND` with the agent at once. The voice bot's
 * tunnel request allows longer than the wait, so it always hears back.
 */

import { extractAssistantText } from "../agents/tools/sessions-helpers.js";
import { VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE } from "../canon/voice-speech-models.js";
import type { getGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { REMOTE_LIVE_VOICE_FIELD, remoteLiveVoiceOf } from "./remote-live-voice.js";
import { getVoiceSession, type VoiceSessionRecord } from "./sessions.js";
import { TELEPHONY_TRANSPORT } from "./telephony/entries.js";
import { getVoiceTunnelClient } from "./tunnel-runtime.js";

/** How long the voice waits for the agent's answer before it is told to go on without it. */
export const ASK_AGENT_WAIT_MS = 240_000;
/** How much of the agent's answer the voice is given: it reads it out, so the rest stays in the chat. */
const ANSWER_MAX_CHARS = 4_000;
/**
 * How far back the answer is looked for: the request, every row of the turn (a thorough one makes dozens
 * of tool calls, each two rows) and the call's lines queued behind it. The reader parses the whole
 * transcript whatever the limit, so a wide window costs only the rows returned.
 */
const MESSAGES_TO_READ = 1_000;
/** The most requests one call may have with the agent at once, the one being worked on included. */
export const MAX_REQUESTS_IN_HAND = 3;

export type AskAgentAnswer = {
  output: string;
  outcome: "answered" | "no_answer" | "still_working" | "failed" | "busy" | "call_ended";
};

/** The request each chat is answering now, so the next waits for it. */
const requestsInFlight = new Map<string, Promise<unknown>>();
/** How many requests each chat has in hand, waiting or being worked on. */
const requestsWaiting = new Map<string, number>();

/**
 * Each request's run, by its run id (the request id), while the voice waits for its answer and a
 * while after: true once the voice has taken the run's answer, false when it stopped waiting. The
 * run's reply in the chat is handed to the call as an update only when the voice did not take it
 * (`realtime-update.ts`), so an answer that came after the wait still reaches the caller.
 */
const asksInHand = new Map<string, Promise<boolean>>();
/** How long a settled request is remembered, for its run's reply, which comes about when the wait ends. */
const ASK_SETTLED_KEPT_MS = 10 * 60_000;

/** Whether the voice took the answer of the run with this id from `ask_agent`; false for any other run. */
export async function voiceTookAnswerOf(runId: string): Promise<boolean> {
  return (await asksInHand.get(runId)) ?? false;
}

function oneAtATime<T>(sessionKey: string, work: () => Promise<T>): Promise<T> {
  const previous = requestsInFlight.get(sessionKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  requestsInFlight.set(sessionKey, next);
  next
    .catch(() => undefined)
    .finally(() => {
      if (requestsInFlight.get(sessionKey) === next) {
        requestsInFlight.delete(sessionKey);
      }
    });
  return next;
}

type Subagent = Pick<ReturnType<typeof getGatewaySubagentRuntime>, "run" | "waitForRun" | "getSessionMessages">;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The entry's typed metadata, as stored or as the reader surfaces it. */
function entryData(message: unknown): Record<string, unknown> | undefined {
  const record = asRecord(message);
  const meta = asRecord(record?.playerOneSystem) ?? asRecord(asRecord(record?.__playerOne)?.system);
  return meta?.type === "voice-request" ? asRecord(meta.data) : undefined;
}

/** A line the voice model spoke on the call: an assistant row, but not the agent's. */
function isRemoteVoiceLine(message: unknown): boolean {
  const record = asRecord(message);
  return Boolean(record?.[REMOTE_LIVE_VOICE_FIELD] ?? asRecord(record?.__playerOne)?.[REMOTE_LIVE_VOICE_FIELD]);
}

/** The agent's last words after this request's entry, or undefined when it said nothing. */
export function readAnswerAfterRequest(messages: readonly unknown[], requestId: string): string | undefined {
  const at = messages.findLastIndex((message) => entryData(message)?.requestId === requestId);
  if (at < 0) {
    return undefined;
  }
  for (let index = messages.length - 1; index > at; index -= 1) {
    const message = messages[index];
    if (isRemoteVoiceLine(message)) {
      continue;
    }
    const text = extractAssistantText(message)?.trim();
    if (text) {
      return text;
    }
  }
  return undefined;
}

export function buildVoiceRequestEntry(call: VoiceSessionRecord, requestId: string, request: string): InputSystemEntry {
  const remote = remoteLiveVoiceOf(call);
  return {
    type: "voice-request",
    severity: "info",
    text: [
      `During the live Fast voice call, the voice model passed on this request, in its own words, from what the operator said: ${JSON.stringify(request)}`,
      "The voice model is a smaller model and can mishear or misread, so check the request against the operator's lines just before this. Do it with your tools, but before anything that sends, deletes, pays or cannot be undone, ask the operator to confirm in your answer instead.",
      "Then answer in a few plain spoken sentences, with no lists, headings or links: the voice model reads your answer out on the call, and it stays here in the chat. Say plainly what you did, what you found, what you need confirmed, or what stopped you.",
    ].join("\n\n"),
    data: {
      requestId,
      callId: call.callId,
      instanceId: call.instanceId,
      request,
      ...(remote ? { remoteLiveVoice: remote } : {}),
    },
    idempotencyKey: requestId,
  };
}

/** What asking the agent reads from the runtime; a test passes its own. */
export type AskAgentDeps = {
  subagent: Subagent;
  getVoiceSession: typeof getVoiceSession;
  isHostedChat: (sessionKey: string) => Promise<boolean>;
  /** Whether an answer that comes after the wait is told on the call (`realtime-update.ts`); absent, no. */
  updatesReachCall?: (call: VoiceSessionRecord) => boolean;
};

async function defaultDeps(): Promise<AskAgentDeps> {
  // Loaded on first use: the plugin runtime is large, and nothing else in voice needs it.
  const { getGatewaySubagentRuntime } = await import("../plugins/runtime/index.js");
  return {
    subagent: getGatewaySubagentRuntime(),
    getVoiceSession,
    // A chat a peer on another installation started here: its turns are the peer's, never a voice relay's.
    isHostedChat: async (sessionKey) => (await import("../a2a/conversation/admission.js")).isA2aHostedChat(sessionKey),
    // As `realtime-update.ts` decides it; read here, not imported from it, which imports this module.
    updatesReachCall: (call) =>
      call.realtimeMode === true &&
      Boolean(getVoiceTunnelClient()?.supportsCapability?.(VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE)),
  };
}

type AskParams = { call: VoiceSessionRecord; toolCallId: string; request: string };

/**
 * Pure. The origin a Fast voice request's turn carries (T-inside-rule, item 23): the more outside of who started the
 * call and who speaks on it. A phone leg is a contact's, the operator's own number included; any other speaker is the
 * call's starter. A call whose starter nothing recorded is `api`, outside: the turn never continues the chat's last
 * turn's origin, which in the operator's own chat is theirs.
 */
export function voiceAskOrigin(call: Pick<VoiceSessionRecord, "startedByOrigin" | "transport">): MessageOrigin {
  const starter = call.startedByOrigin ?? "api";
  const speaker: MessageOrigin = call.transport === TELEPHONY_TRANSPORT ? "contact" : starter;
  return moreOutsideOrigin(starter, speaker) ?? "api";
}

/** Runs the request as a turn of the agent in the call's chat and answers with what the agent said. */
export async function askAgentFromVoice(params: AskParams, given?: AskAgentDeps): Promise<AskAgentAnswer> {
  const deps = given ?? (await defaultDeps());
  const sessionKey = params.call.sessionKey;
  const waiting = requestsWaiting.get(sessionKey) ?? 0;
  if (waiting >= MAX_REQUESTS_IN_HAND) {
    return {
      outcome: "busy",
      output: `The agent already has ${waiting} requests from this call in hand. Tell the caller to wait for those answers before asking for more.`,
    };
  }
  // The voice was promised an answer within ASK_AGENT_WAIT_MS of asking, waiting for earlier requests included.
  const deadline = Date.now() + ASK_AGENT_WAIT_MS;
  requestsWaiting.set(sessionKey, waiting + 1);
  try {
    return await oneAtATime(sessionKey, async () => await askOnce(params, deadline, deps));
  } finally {
    const left = (requestsWaiting.get(sessionKey) ?? 1) - 1;
    if (left > 0) {
      requestsWaiting.set(sessionKey, left);
    } else {
      requestsWaiting.delete(sessionKey);
    }
  }
}

async function askOnce(params: AskParams, deadline: number, deps: AskAgentDeps): Promise<AskAgentAnswer> {
  const { call, toolCallId } = params;
  // A request that waited behind another runs only if its call is still the live one: once the caller has
  // hung up, or a new call has started on the chat, nobody is there to hear it or to stop it.
  const live = deps.getVoiceSession({ sessionKey: call.sessionKey, callId: call.callId, instanceId: call.instanceId });
  if (!live || live.callId !== call.callId || live.instanceId !== call.instanceId) {
    return { outcome: "call_ended", output: "The call has ended, so the agent was not asked." };
  }
  if (await deps.isHostedChat(call.sessionKey)) {
    return {
      outcome: "failed",
      output:
        "This chat belongs to a conversation another installation started, so the agent cannot be asked from here.",
    };
  }
  const requestId = `voice-request:${call.callId}:${call.instanceId}:${toolCallId}`;
  let settle: (took: boolean) => void = () => {};
  asksInHand.set(
    requestId,
    new Promise<boolean>((resolve) => {
      settle = resolve;
    }),
  );
  let answer: AskAgentAnswer | undefined;
  try {
    answer = await askAndWait(params, requestId, deadline, deps);
    return answer;
  } finally {
    settle(answer !== undefined && answer.outcome !== "still_working");
    setTimeout(() => asksInHand.delete(requestId), ASK_SETTLED_KEPT_MS).unref?.();
  }
}

async function askAndWait(
  params: AskParams,
  requestId: string,
  deadline: number,
  deps: AskAgentDeps,
): Promise<AskAgentAnswer> {
  const { call, request } = params;
  const { runId } = await deps.subagent.run({
    sessionKey: call.sessionKey,
    // The turn's input is the typed entry. This line is never prompted, and the request stays out of it so
    // nothing in what the caller said is read as a chat command (`/model` and the like).
    message: "Carry out the Fast voice request in its typed entry.",
    inputSystemEntry: buildVoiceRequestEntry(call, requestId, request),
    // Its own origin, so the entry never takes the chat's last turn's (`voiceAskOrigin`).
    inputProvenance: { kind: "internal_system", origin: voiceAskOrigin(call) },
    deliver: false,
    idempotencyKey: requestId,
  });
  const done = await deps.subagent.waitForRun({ runId, timeoutMs: Math.max(1_000, deadline - Date.now()) });
  if (done.status === "timeout") {
    return {
      outcome: "still_working",
      output: deps.updatesReachCall?.(call)
        ? "The agent is still working on it. Tell the caller it is taking a while and you will tell them its answer when it comes; carry on with them meanwhile."
        : "The agent is still working on it. Tell the caller it is taking a while and its answer will be in the chat; carry on with them meanwhile.",
    };
  }
  if (done.status === "error") {
    return {
      outcome: "failed",
      output: "The agent could not finish that. Tell the caller, and suggest they look at the chat or try again.",
    };
  }
  const { messages } = await deps.subagent.getSessionMessages({
    sessionKey: call.sessionKey,
    limit: MESSAGES_TO_READ,
  });
  const answer = readAnswerAfterRequest(messages, requestId);
  if (!answer) {
    return {
      outcome: "no_answer",
      output: "The agent finished without saying anything back. Tell the caller to check the chat.",
    };
  }
  const clipped = answer.length > ANSWER_MAX_CHARS ? `${answer.slice(0, ANSWER_MAX_CHARS)}…` : answer;
  return {
    outcome: "answered",
    output: `The agent answered. Tell the caller what it says, in your own words and briefly:\n\n${clipped}`,
  };
}
