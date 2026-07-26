import { generateSecureUuid } from "../infra/secure-random.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { buildSystemEntryMessage, type InputSystemEntry } from "../sessions/system-entry.js";
import { buildTeamChatModelText, type TeamChatRecord } from "../sessions/team-chat.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import {
  type EmbeddedRunOrigin,
  steerCustomEmbeddedPiMessage,
  steerEmbeddedPiAgentMessage,
} from "./pi-embedded-runner/runs.js";
import { type MidTurnSteerLostReason, registerPendingMidTurnSteer } from "./steering-pending.js";

/**
 * First-class mid-turn steering: inject text into an ACTIVE embedded run at
 * the next tool-call seam (pi drains steered messages after the current
 * turn's tool calls finish, immediately before the next LLM call).
 *
 * Both sources use a custom_message. Runtime events stay hidden. User steers
 * carry agent-facing content plus a separate clean `details.displayText`;
 * transcript readers project that one pi-owned record as a normal user turn.
 * This keeps system events, thread context, and inbound metadata out of the
 * human transcript without opening a second writer on the active parent chain.
 *
 * - source "user": registers a pending steer so drain/lost callbacks fire
 *   (drain -> expose the pi-owned clean projection; lost -> requeue as a
 *   followup, because pi's steering queue dies with the run). The durable
 *   transcript projection, not the routing callback, acknowledges the UI row.
 * - source "runtime": internal events (e.g. subagent completion announces);
 *   no drain tracking needed.
 */

export type MidTurnSteerSource = "user" | "runtime";

export const MID_TURN_CUSTOM_TYPE = MID_TURN_MESSAGE_CUSTOM_TYPE;

export const MID_TURN_USER_HEADER =
  "[Mid-turn message — the user sent this while you were working; it was injected into your current run, not a new turn. Address it as you continue.]";

export const MID_TURN_RUNTIME_HEADER =
  "[Mid-turn runtime event — injected into your current run while you were working, not a new turn. Fold it into your current work.]";

export function formatMidTurnSteerText(text: string, source: MidTurnSteerSource = "user"): string {
  const header = source === "runtime" ? MID_TURN_RUNTIME_HEADER : MID_TURN_USER_HEADER;
  return `${header}\n\n${text}`;
}

/**
 * Inject `text` into the session's active run as a mid-turn message. Returns
 * false when there is no streaming, non-compacting run; callers keep their
 * own fallback (typically the followup queue).
 *
 * For source "user", `onDrained` fires when pi injects the message at the
 * next tool-call seam, and `onLost(reason)` fires if the run ends before that
 * seam. On reason "ended" (natural end) the caller requeues the message; on
 * "aborted" (user Stop / timeout) it must not -- pi's steering queue dies with
 * the run either way.
 */
export function steerIntoActiveRun(
  sessionId: string,
  text: string,
  opts?: {
    source?: MidTurnSteerSource;
    steerId?: string;
    clientMessageId?: string;
    replyToMessage?: boolean;
    onDrained?: () => void | Promise<void>;
    onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
    origin?: EmbeddedRunOrigin;
    /** Clean user text projected by transcript readers; model-only context stays in content. */
    displayText?: string;
    inputProvenance?: InputProvenance;
    teamChat?: TeamChatRecord;
  },
): boolean {
  const source = opts?.source ?? "user";
  const displayText = opts?.displayText?.trim();
  const modelText = opts?.teamChat ? buildTeamChatModelText(text, opts.teamChat) : text;
  const ref = steerCustomEmbeddedPiMessage(
    sessionId,
    {
      customType: MID_TURN_CUSTOM_TYPE,
      content: formatMidTurnSteerText(modelText, source),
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
    },
    opts?.origin ? { origin: opts.origin } : undefined,
  );
  if (!ref) {
    return false;
  }
  if (source === "user") {
    // The steer push is synchronous and drain events arrive via pi's async
    // event loop, so registering here (same tick) cannot race the drain.
    const steerId = opts?.steerId ?? generateSecureUuid();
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
  } = {},
): boolean {
  const entry = buildSystemEntryMessage(input);
  const ref = steerEmbeddedPiAgentMessage(
    sessionId,
    entry,
    opts.origin ? { origin: opts.origin } : undefined,
  );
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
    'New input can be injected into your run while you work, between tool calls. It arrives as a user message beginning with "[Mid-turn message" (or "[Mid-turn runtime event" for system events). It did not start a new turn: address it as you continue, adjust course if it asks you to, and cover it in your final reply. Do not treat it as part of the original request, and do not restart completed work because of it. The bracketed marker is not shown to the user, so refer to what they said naturally.',
  ];
}
