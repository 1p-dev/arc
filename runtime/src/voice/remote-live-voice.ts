/**
 * Remote live voice: a call the agent is not on.
 *
 * On a Fast voice call (#821) a provider's speech-to-speech model (OpenAI
 * Realtime today) hears the operator and answers them itself; the agent never
 * runs. The voice-bot hands each line to the gateway, which saves it in the
 * chat (`realtime-transcript.ts`), so after the call the agent reads a
 * conversation it did not take part in. Unmarked, the voice model's lines read
 * to the agent as its own replies (an agent on mai said so after the first
 * calls, 2026-09-24). This module owns what marks them:
 *
 *  - the record every saved line carries (`remoteLiveVoice` on the row): who
 *    spoke, the provider and model that served the call, and when the line
 *    began as the model reads times;
 *  - the channel skill that explains such a chat to the agent, pinned into the
 *    session's `loadedSkills` when the call starts and again when it ends, and
 *    left there, since the lines stay in the chat;
 *  - the model's copy of each line: a one-line header naming the speaker and
 *    the time, and the voice model's lines turned into user-role context, the
 *    way typed system entries are (`system-message-context.ts`), so they are
 *    never replayed as the agent's own turns.
 *
 * "Remote live voice" keeps "live voice" free for a live mode on Player One's own
 * models; "remote" says the voice model is not Player One's (operator, 2026-09-24).
 * The name of the model comes from the stored provider, never a constant, so a
 * second provider needs nothing here.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { providerDisplayName } from "../agents/providers/provider-issue.js";
import { loadSkill } from "../sessions/session-skill-state.js";

/** The channel skill for a chat that holds a remote live voice call. */
export const REMOTE_LIVE_VOICE_SKILL = "channel-remote-live-voice";

/** The row field that carries a line's record. */
export const REMOTE_LIVE_VOICE_FIELD = "remoteLiveVoice";

export type RemoteLiveVoiceSpeaker = "operator" | "voice-model";

/** What a saved line of a remote live voice call says about itself. */
export type RemoteLiveVoiceRecord = {
  speaker: RemoteLiveVoiceSpeaker;
  /** The provider that served the call, e.g. "openai". */
  provider: string;
  /** Its speech-to-speech model, e.g. "gpt-realtime". */
  model?: string;
  callId?: string;
  /** When the line began, as the model reads times (`formatAgentRequestTime`, the operator's zone). */
  spokenAt?: string;
};

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A row's record, or undefined when the row is not a line of such a call. */
export function readRemoteLiveVoiceRecord(value: unknown): RemoteLiveVoiceRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const speaker = raw.speaker === "operator" || raw.speaker === "voice-model" ? raw.speaker : undefined;
  const provider = cleanString(raw.provider);
  if (!speaker || !provider) {
    return undefined;
  }
  const model = cleanString(raw.model);
  const callId = cleanString(raw.callId);
  const spokenAt = cleanString(raw.spokenAt);
  return {
    speaker,
    provider,
    ...(model ? { model } : {}),
    ...(callId ? { callId } : {}),
    ...(spokenAt ? { spokenAt } : {}),
  };
}

/**
 * Who a remote live voice call (Fast voice) is served by, or undefined for any
 * other call. Read from the live call's record: the provider the gateway ran it
 * on, else its speech provider, and the speech-to-speech model.
 */
export function remoteLiveVoiceOf(session: {
  realtimeMode?: boolean;
  realtimeProvider?: string;
  ttsProvider?: string;
  realtimeModel?: string;
}): { provider: string; model?: string } | undefined {
  if (session.realtimeMode !== true) {
    return undefined;
  }
  const provider = cleanString(session.realtimeProvider) ?? cleanString(session.ttsProvider);
  if (!provider) {
    return undefined;
  }
  const model = cleanString(session.realtimeModel);
  return { provider, ...(model ? { model } : {}) };
}

/** "the OpenAI voice model": how the agent is told to name it, from the provider that served the call. */
export function remoteVoiceModelName(provider: string): string {
  return `the ${providerDisplayName(provider)} voice model`;
}

/** The line the model reads above a saved line: the speaker and when they began. */
export function remoteLiveVoiceLineHeader(record: RemoteLiveVoiceRecord): string {
  const speaker =
    record.speaker === "voice-model" ? `${remoteVoiceModelName(record.provider)}, not you` : "the operator";
  return `[Remote live voice · ${speaker}${record.spokenAt ? ` · ${record.spokenAt}` : ""}]`;
}

function withHeader(content: unknown, header: string): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return [{ type: "text", text: header }, ...blocks];
  }
  const block = blocks[textIndex] as { text: string };
  blocks[textIndex] = { ...block, text: `${header}\n${block.text}` };
  return blocks;
}

/**
 * The model's copy of a chat's remote live voice lines.
 *
 * Runs on the history before turn validation, so each line is headed while it
 * is still its own row: after it, adjacent user rows are one message and only
 * the last row's fields survive. The persisted rows are untouched. A payload
 * with no such line is returned as the same array.
 */
export function prepareRemoteLiveVoiceMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  let out: AgentMessage[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const raw = messages[index] as unknown as Record<string, unknown>;
    if (raw[REMOTE_LIVE_VOICE_FIELD] === undefined) {
      continue;
    }
    const record = readRemoteLiveVoiceRecord(raw[REMOTE_LIVE_VOICE_FIELD]);
    const next: Record<string, unknown> = { ...raw };
    delete next[REMOTE_LIVE_VOICE_FIELD];
    if (record && (raw.role === "user" || raw.role === "assistant")) {
      if (raw.role === "assistant") {
        // Not the agent's turn: context, the way a legacy assistant-role
        // notice becomes user-role context.
        delete next.api;
        delete next.provider;
        delete next.model;
        delete next.usage;
        delete next.stopReason;
        delete next.errorMessage;
        next.role = "user";
      }
      next.content = withHeader(raw.content, remoteLiveVoiceLineHeader(record));
    }
    out ??= messages.slice();
    out[index] = next as unknown as AgentMessage;
  }
  return out ?? messages;
}

/**
 * Pin the channel skill into the session's `loadedSkills`, so every later turn
 * of the chat carries it. A fresh voice chat has no store entry until its
 * first run creates it, so a "no-entry" answer retries on a short ladder, as
 * the voice skill's pin did (7e3498f). Idempotent; never throws.
 */
export function pinRemoteLiveVoiceSkill(
  agentId: string,
  sessionKey: string,
  options?: { attempts?: number; delayMs?: number; load?: typeof loadSkill },
): void {
  if (!agentId || !sessionKey) {
    return;
  }
  const attempts = options?.attempts ?? 6;
  const delayMs = options?.delayMs ?? 2000;
  const load = options?.load ?? loadSkill;
  let attempt = 0;
  const tryPin = () => {
    attempt += 1;
    const retry = () => {
      if (attempt < attempts) {
        setTimeout(tryPin, delayMs).unref?.();
      }
    };
    void load(agentId, sessionKey, REMOTE_LIVE_VOICE_SKILL)
      .then((result) => {
        if (result === "no-entry") {
          retry();
        }
      })
      .catch(retry);
  };
  tryPin();
}
