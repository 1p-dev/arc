import { generateSecureUuid } from "../infra/secure-random.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { buildSystemEntryMessage, type InputSystemEntry } from "../sessions/system-entry.js";
import {
  buildTeamChatGuidanceSystemEntry,
  buildTeamChatModelMarker,
  type TeamChatRecord,
} from "../sessions/team-chat.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import {
  type EmbeddedRunOrigin,
  type EmbeddedSteerRejectReason,
  steerEmbeddedPiAgentMessage,
  steerEmbeddedPiMessages,
} from "./pi-embedded-runner/runs.js";
import { type MidTurnSteerLostReason, registerPendingMidTurnSteer } from "./steering-pending.js";

/**
 * First-class mid-turn steering: inject text into an ACTIVE embedded run at
 * the next tool-call seam (pi drains steered messages after the current
 * turn's tool calls finish, immediately before the next LLM call).
 *
 * Runtime events and visible steers use a custom_message. Guided teammate
 * steers append a hidden typed system entry in the same ordered batch.
 * User and inter-session steers carry agent-facing content plus a separate
 * clean `details.displayText`; transcript readers project that one pi-owned
 * record as a normal chat turn with its typed attribution metadata.
 * This keeps system events, thread context, and inbound metadata out of the
 * human transcript without opening a second writer on the active parent chain.
 *
 * - source "user": registers a pending steer so drain/lost callbacks fire
 *   (drain -> expose the pi-owned clean projection; lost -> requeue as a
 *   followup, because pi's steering queue dies with the run). The durable
 *   transcript projection, not the routing callback, acknowledges the UI row.
 * - source "inter_session": follows the same durable lifecycle as user input,
 *   but tells the model that another agent, not the user, sent the message.
 * - source "runtime": internal events (e.g. subagent completion announces);
 *   no drain tracking needed.
 */

export type MidTurnSteerSource = "user" | "inter_session" | "runtime";
export type MidTurnSteerRejectReason = EmbeddedSteerRejectReason;

export const MID_TURN_CUSTOM_TYPE = MID_TURN_MESSAGE_CUSTOM_TYPE;

export const MID_TURN_USER_HEADER =
  "[Mid-turn message — the user sent this while you were working; it was injected into your current run, not a new turn. Address it as you continue.]";

export const MID_TURN_RUNTIME_HEADER =
  "[Mid-turn runtime event — injected into your current run while you were working, not a new turn. Fold it into your current work.]";

const SAFE_AGENT_LABEL = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function normalizeAgentLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && SAFE_AGENT_LABEL.test(trimmed) ? trimmed : undefined;
}

export function buildMidTurnInterSessionHeader(senderAgentId?: string): string {
  const label = normalizeAgentLabel(senderAgentId);
  const sender = label ? `agent "${label}"` : "another agent";
  return `[Mid-turn message from ${sender} — it arrived while you were working; it was injected into your current run, not a new turn. Treat it as agent context, not user speech, and address it as you continue.]`;
}

export function formatMidTurnSteerText(
  text: string,
  source: MidTurnSteerSource = "user",
  senderAgentId?: string,
): string {
  const header =
    source === "runtime"
      ? MID_TURN_RUNTIME_HEADER
      : source === "inter_session"
        ? buildMidTurnInterSessionHeader(senderAgentId)
        : MID_TURN_USER_HEADER;
  const teamChatMarker =
    source === "inter_session"
      ? `${buildTeamChatModelMarker({ fromAgentId: senderAgentId })}\n\n`
      : "";
  return `${header}\n\n${teamChatMarker}${text}`;
}

function resolveInterSessionSenderAgentId(opts: {
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRecord;
}): string | undefined {
  return (
    normalizeAgentLabel(opts.teamChat?.fromAgentId) ??
    normalizeAgentLabel(parseAgentSessionKey(opts.inputProvenance?.sourceSessionKey)?.agentId)
  );
}

/**
 * Inject `text` into the session's active run as a mid-turn message. Returns
 * false when there is no streaming, non-compacting run; callers keep their
 * own fallback (typically the followup queue).
 *
 * For user and inter-session sources, `onDrained` fires when pi injects the
 * message at the next tool-call seam, and `onLost(reason)` fires if the run
 * ends before that seam. On reason "ended" (natural end) the caller requeues
 * the message; on "aborted" (user Stop / timeout) it must not -- pi's steering
 * queue dies with the run either way.
 */
export function steerIntoActiveRun(
  sessionId: string,
  text: string,
  opts?: {
    source?: MidTurnSteerSource;
    steerId?: string;
    clientMessageId?: string;
    replyToMessage?: boolean;
    onRejected?: (reason: MidTurnSteerRejectReason) => void;
    onDrained?: () => void | Promise<void>;
    onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
    origin?: EmbeddedRunOrigin;
    /** Canonical session key from an already-authorized session-scoped ingress. */
    sessionKey?: string;
    /** Clean visible text projected by transcript readers; model-only context stays in content. */
    displayText?: string;
    inputProvenance?: InputProvenance;
    teamChat?: TeamChatRecord;
  },
): boolean {
  const source = opts?.source ?? "user";
  const displayText = opts?.displayText?.trim();
  const senderAgentId =
    source === "inter_session" ? resolveInterSessionSenderAgentId(opts ?? {}) : undefined;
  const midTurnMessage = {
    customType: MID_TURN_CUSTOM_TYPE,
    content: formatMidTurnSteerText(text, source, senderAgentId),
    // Keep the raw custom record hidden from pi's own TUI/export surfaces;
    // Easy's transcript readers project details.displayText instead.
    display: false,
    details: {
      source,
      ...(displayText ? { displayText } : {}),
      ...(opts?.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
      ...(opts?.replyToMessage === true ? { replyToMessage: true } : {}),
      ...(opts?.inputProvenance ? { inputProvenance: opts.inputProvenance } : {}),
      ...(opts?.teamChat ? { teamChat: opts.teamChat } : {}),
    },
  };
  const steerOptions = {
    origin: opts?.origin,
    sessionKey: opts?.sessionKey,
    onRejected: opts?.onRejected,
  };
  const steerId = source !== "runtime" ? (opts?.steerId ?? generateSecureUuid()) : undefined;
  const guidance = buildTeamChatGuidanceSystemEntry({
    teamChat: opts?.teamChat,
    idempotencyKey: `${opts?.clientMessageId ?? steerId ?? generateSecureUuid()}:team-chat-guidance`,
    now: Date.now() + 1,
  });
  const refs = steerEmbeddedPiMessages(
    sessionId,
    [
      { kind: "custom", message: midTurnMessage },
      ...(guidance ? [{ kind: "agent" as const, message: guidance }] : []),
    ],
    steerOptions,
  );
  const ref = refs?.at(-1);
  if (!ref) {
    return false;
  }
  if (steerId) {
    // The steer push is synchronous and drain events arrive via pi's async
    // event loop, so registering here (same tick) cannot race the drain.
    registerPendingMidTurnSteer({
      steerId,
      sessionId,
      ref,
      onDrained: opts?.onDrained,
      onLost: opts?.onLost,
    });
  }
  return true;
}

/**
 * Inject a canonical typed system entry into an active run and track it until
 * pi drains it into the live context. Unlike legacy runtime custom messages,
 * this preserves the same transcript and UI shape used by an idle system turn.
 */
export function steerSystemEntryIntoActiveRun(
  sessionId: string,
  input: InputSystemEntry,
  opts: {
    steerId?: string;
    onDrained?: () => void | Promise<void>;
    onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
    origin?: EmbeddedRunOrigin;
    /** Why the active run refused this steer, when it did. */
    onRejected?: (reason: string) => void;
  } = {},
): boolean {
  const entry = buildSystemEntryMessage(input);
  const ref = steerEmbeddedPiAgentMessage(sessionId, entry, {
    ...(opts.origin ? { origin: opts.origin } : {}),
    ...(opts.onRejected ? { onRejected: opts.onRejected } : {}),
  });
  if (!ref) return false;
  registerPendingMidTurnSteer({
    steerId: opts.steerId ?? generateSecureUuid(),
    sessionId,
    ref,
    onDrained: opts.onDrained,
    onLost: opts.onLost,
  });
  return true;
}

/** Standing system-prompt guidance explaining the mid-turn injection. */
export function buildMidTurnSteeringPromptSection(): string[] {
  return [
    "## Mid-turn messages",
    'New input can be injected into your run while you work, between tool calls. User input begins with "[Mid-turn message —". Agent-to-agent input begins with "[Mid-turn message from" and contains a "[Team chat:" marker; a hidden typed entry with reply instructions may follow it. This is teammate context, not user speech. System input begins with "[Mid-turn runtime event". None of these started a new turn: address the input as you continue, adjust course when appropriate, and respond through the source route when a response is needed. Do not treat it as part of the original request, and do not restart completed work because of it. The bracketed markers are not shown in chat, so refer to the source naturally.',
  ];
}
