/**
 * "This agent's voice changed", as an in-process event: the agent id only. Every write of an agent's voice file
 * (`setAgentVoiceConfig`: the Voice pages' `voice.config.set`, the `voice` tool's and `voice_setup`'s `set_voice` and
 * `clear_voice`, Fast voice's switch) announces it, and the gateway turns it into `voice.config.changed` for the
 * operator's open pages (`gateway/server/voice-config-events.ts`), which read `voice.config.get` again. So a page
 * open while the voice changes elsewhere (another tab, Chat settings, an agent's tool call) never keeps showing a voice
 * the resolver no longer uses (mai, 2026-11-16: an agent's answer named the voice Frank had just chosen while a page
 * read before the change still showed the old one).
 *
 * The shape of `teams/events.ts`: a set of listeners, and a listener that throws never stops the others or the writer.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type AgentVoiceChange = { agentId: string };

type AgentVoiceListener = (change: AgentVoiceChange) => void;

// One set for the process: the plugin loader can evaluate this module more than once (as voice/config.ts's caches
// note), and a write through one copy must reach the gateway's listener on another.
const LISTENERS = resolveGlobalSingleton<Set<AgentVoiceListener>>(
  Symbol.for("player-one.voice.config-listeners"),
  () => new Set(),
);

export const VOICE_CONFIG_CHANGED_EVENT = "voice.config.changed";

export function onAgentVoiceChanged(listener: AgentVoiceListener): () => void {
  LISTENERS.add(listener);
  return () => {
    LISTENERS.delete(listener);
  };
}

/** Announce a write to this agent's voice. */
export function emitAgentVoiceChanged(agentId: string): void {
  for (const listener of LISTENERS) {
    try {
      listener({ agentId });
    } catch {
      /* a listener's failure is its own */
    }
  }
}
