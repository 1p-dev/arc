/**
 * The surface one turn is read on, for what its prompt carries: the coarse
 * source and the channel its message arrived on. The channel skill
 * (`channel-<name>`), the Cards section and the runtime footer all follow it,
 * and all three sit in the cached final system block, so the surface moves
 * only when the chat really does: nothing volatile in the cached prefix
 * (engram/concepts/decisions/nothing-volatile-in-the-cached-prompt.md).
 *
 * Each chat has a surface of its own (`chatSource`), the one a turn that names
 * no channel (a timer, a notice, a relayed result) reads as:
 * - a web chat (`:aa:`) and the main chat (the `main` agent's and the
 *   configured default agent's) are the web chat;
 * - a helper's chat (a `:subagent:` key, which `teammate` start, a job and a
 *   spawned helper all mint) is nobody's until a person sends it a message,
 *   and the web chat from then on (`session_index.lastExternalUserAt`);
 * - any other chat is the one its key names (Telegram, email, a call).
 *
 * A turn whose message arrived on a channel reads as that channel, so a
 * Telegram chat continued in the web reads its web turns as web chat and its
 * Telegram turns as Telegram, and the main chat reads a Telegram or phone turn
 * as that. A helper's chat is the exception: other sessions feed it its turns,
 * and the relay carries the sender's channel along (on mai, 2026-11-10, every
 * teammate- and job-started session read as web chat), so every turn there
 * reads as the chat's own surface. Its one shift is at the first message a
 * person sends; a person turn and the relayed or system turns after it build
 * the same block.
 */

import type { InputProvenanceKind } from "../sessions/input-provenance.js";
import { normalizeSessionKey } from "../sessions/session-key-utils.js";
import { detectPromptSource, type PromptSource } from "./prompt-source.js";
import { resolveGatewayChannelForPrompt } from "./session-key-channel.js";
import { buildAgentMainSessionKey, DEFAULT_AGENT_ID } from "./session-key.js";

export type TurnSurface = {
  promptSource: PromptSource;
  /** The gateway channel the turn arrived on, when it has one. */
  gatewayChannel?: string;
  /** The chat's own surface: the one a turn that names no channel reads as. */
  chatSource: PromptSource;
};

/** The input provenance kind of a message a person sent (`sessions/input-provenance.ts`). */
const PERSON_INPUT_KIND: InputProvenanceKind = "external_user";

export function resolveTurnSurface(params: {
  sessionKey: string;
  channelId?: unknown;
  messageProvider?: unknown;
  /** The kind of the input this run answers, from its input provenance. */
  inputProvenanceKind?: string;
  /** The configured default agent and main key, which name the main chat. */
  defaultAgentId?: string;
  mainKey?: string;
  /**
   * Whether a person has ever sent this chat a message
   * (`session_index.lastExternalUserAt`). Asked only of a helper's chat, and
   * only when this turn is not itself a person's.
   */
  personHasWritten?: (sessionKey: string) => boolean;
}): TurnSurface {
  const keySource = detectPromptSource(params.sessionKey);
  if (keySource === "subagent") {
    const chatSource: PromptSource =
      params.inputProvenanceKind === PERSON_INPUT_KIND || params.personHasWritten?.(params.sessionKey)
        ? "webchat"
        : "subagent";
    return { promptSource: chatSource, chatSource };
  }
  const chatSource = isMainChat(params) ? "webchat" : keySource;
  const gatewayChannel = resolveGatewayChannelForPrompt(params);
  if (!gatewayChannel) {
    return { promptSource: chatSource, chatSource };
  }
  const promptSource: PromptSource =
    gatewayChannel === "webchat" ? "webchat" : gatewayChannel === "voice-call" ? "voice" : "channel";
  return { promptSource, gatewayChannel, chatSource };
}

function isMainChat(params: { sessionKey: string; defaultAgentId?: string; mainKey?: string }): boolean {
  const key = normalizeSessionKey(params.sessionKey);
  return [DEFAULT_AGENT_ID, params.defaultAgentId].some(
    (agentId) => agentId !== undefined && key === buildAgentMainSessionKey({ agentId, mainKey: params.mainKey }),
  );
}
