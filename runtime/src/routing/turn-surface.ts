/**
 * The surface one turn is read on, for what its prompt carries: the coarse
 * source and the channel its message arrived on. The channel skill
 * (`channel-<name>`) and the Cards section both follow it.
 *
 * A turn's channel is the one its message arrived on (the run's channel, else
 * its provider), and the chat's own key when the message names none, so a
 * Telegram chat continued in the web reads its web turns as web chat and its
 * Telegram turns as Telegram.
 *
 * One case overrides that. A helper's chat (a `:subagent:` key, which
 * `teammate` start, a job and a spawned helper all mint) is fed its turns by
 * other sessions, and the relay carries the sender's channel along: on mai
 * (2026-11-10) every teammate- and job-started session read as web chat and
 * loaded the web chat's skill. A turn there that no person sent is read by
 * nobody, so it has no channel and its source is `subagent`. A person typing
 * into a helper's chat from the web is a person's turn and keeps its channel.
 */

import type { InputProvenanceKind } from "../sessions/input-provenance.js";
import { detectPromptSource, type PromptSource } from "./prompt-source.js";
import { resolveGatewayChannelForPrompt } from "./session-key-channel.js";

export type TurnSurface = {
  promptSource: PromptSource;
  /** The gateway channel the turn arrived on, when it has one. */
  gatewayChannel?: string;
};

/** The input provenance kind of a message a person sent (`sessions/input-provenance.ts`). */
const PERSON_INPUT_KIND: InputProvenanceKind = "external_user";

export function resolveTurnSurface(params: {
  sessionKey: string;
  channelId?: unknown;
  messageProvider?: unknown;
  /** The kind of the input this run answers, from its input provenance. */
  inputProvenanceKind?: string;
}): TurnSurface {
  const keySource = detectPromptSource(params.sessionKey);
  if (keySource === "subagent" && params.inputProvenanceKind !== PERSON_INPUT_KIND) {
    return { promptSource: "subagent" };
  }
  const gatewayChannel = resolveGatewayChannelForPrompt(params);
  const promptSource: PromptSource =
    gatewayChannel === "webchat"
      ? "webchat"
      : gatewayChannel === "voice-call"
        ? "voice"
        : gatewayChannel
          ? "channel"
          : keySource;
  return gatewayChannel ? { promptSource, gatewayChannel } : { promptSource };
}
