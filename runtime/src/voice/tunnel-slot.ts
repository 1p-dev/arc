/**
 * The process-wide slot the voice-bot tunnel client lives on. A leaf on
 * purpose: tunnel-runtime.ts creates the client and the voice.* handlers use
 * it, but a reader that only wants the connected voice-bot's version (the
 * platform's component-versions block) must not drag the tunnel's graph (the
 * session machinery behind tunnel.ts, 64 modules) into every seam that
 * renders a prompt. Readers import this file; the runtime imports it too, so
 * there is one key and one shape.
 */
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { VoiceTunnelClient } from "./tunnel.js";

export type VoiceTunnelState = { client: VoiceTunnelClient | null };

export function voiceTunnelSlot(): VoiceTunnelState {
  return resolveGlobalSingleton<VoiceTunnelState>(Symbol.for("player-one.voice.tunnel-client"), () => ({
    client: null,
  }));
}

/**
 * Whether the connected voice-bot announced `capability` on the tunnel: false
 * when voice is not configured or the voice-bot is not connected. For readers
 * that decide what a call can do, such as the speech models a call can speak
 * (canon/voice-speech-models.ts), without the tunnel's graph.
 */
export function voiceBotSupports(capability: string): boolean {
  return Boolean(voiceTunnelSlot().client?.supportsCapability(capability));
}
