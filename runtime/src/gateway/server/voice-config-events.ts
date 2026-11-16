/**
 * `voice.config.changed { agentId }`, from every write of an agent's voice (`voice/voice-config-events.ts`) to the
 * operator's pages.
 *
 * WHO HEARS IT. Every operator connection that may read an agent's voice (the WRITE guard in `server-broadcast.ts`,
 * the scope `voice.config.get` asks): the agent's voice is drawn on its own page, in Chat settings and on Voice Models' "Right
 * now", so there is no narrower set to send it to. The agent id only; a page showing that agent reads
 * `voice.config.get` again, and any other does nothing.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { onAgentVoiceChanged, VOICE_CONFIG_CHANGED_EVENT } from "../../voice/voice-config-events.js";

export function wireVoiceConfigChangedEvents(params: {
  broadcast: (event: string, payload: unknown) => void;
}): () => void {
  return onAgentVoiceChanged((change) => {
    params.broadcast(VOICE_CONFIG_CHANGED_EVENT, change);
  });
}
