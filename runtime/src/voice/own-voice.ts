import { type AgentVoiceConfig, setAgentVoiceConfig } from "./config.js";

/**
 * An agent's own voice: the per-agent settings (`voice-config.json`) that take
 * its voice off the Voice Models lists. A stored speech provider binds its
 * spoken replies and calls to that provider; a stored voice, speech model,
 * speech-to-text provider or model binds its calls, because each names a
 * provider (the voice resolver: resolver/call-providers.ts `inferVoiceProvider`, resolver/speech.ts).
 * An agent with none of them follows the lists: Speech for spoken replies and
 * `audio_say`, Live calls for calls.
 *
 * "Follow the voice lists" (the agent's voice panel, `voice.config.set` with
 * `followLists`, `voice_setup` `follow_lists`) removes these fields and keeps
 * the rest: speed, instructions, language, narration stability and the Fast
 * voice switch are not a provider choice.
 */
export const AGENT_OWN_VOICE_FIELDS = [
  "ttsProvider",
  "ttsVoiceId",
  "ttsVoiceName",
  "ttsModel",
  "narrationModel",
  "sttProvider",
  "sttModel",
] as const satisfies ReadonlyArray<keyof AgentVoiceConfig>;

/** Whether the agent has a voice of its own, which some voice use follows instead of a list. */
export function hasOwnVoice(config: AgentVoiceConfig | null | undefined): boolean {
  return Boolean(
    config?.ttsProvider?.trim() ||
    config?.ttsVoiceId?.trim() ||
    config?.ttsModel?.trim() ||
    config?.sttProvider?.trim() ||
    config?.sttModel?.trim(),
  );
}

/** Drops the agent's own provider, voice and model pins, so its voice follows the lists. Safe to repeat. */
export function followVoiceLists(agentId: string, stateDir?: string): AgentVoiceConfig {
  return setAgentVoiceConfig(agentId, {}, stateDir, { remove: AGENT_OWN_VOICE_FIELDS });
}

/**
 * What a patch that moves an agent's voice to another provider leaves stale: a voice, a model or a voice name stored
 * for the provider it leaves, unless the patch names a new one. A speech provider change drops the voice, its name and
 * the speech and narration models; a listening provider change drops the listening model. A pick for one provider never reaches
 * another's call (the Voice settings picker, `voice.config.set`, `voice_setup set_voice`).
 *
 * `inferred` is the speech provider the stored voice is on when it names none (`chainedCallProvider`: the one its
 * model or voice belongs to, or the one voice provider connected): a model or voice stored with no provider is still
 * that provider's. Listening with no provider of its own is on the speaking provider, so it moves with it.
 */
export function staleOnProviderChange(
  stored: AgentVoiceConfig | null | undefined,
  patch: Partial<AgentVoiceConfig>,
  inferred?: string,
): Array<keyof AgentVoiceConfig> {
  const moved = (from: string | undefined, to: string | undefined) =>
    Boolean(to?.trim() && from?.trim() && from.trim().toLowerCase() !== to.trim().toLowerCase());
  // A field the patch leaves empty names nothing: the stored value would stay, so it counts as unnamed.
  const unnamed = (field: keyof AgentVoiceConfig) => {
    const value = patch[field];
    return value === undefined || value === null || (typeof value === "string" && !value.trim());
  };
  const stale: Array<keyof AgentVoiceConfig> = [];
  const speaksOn = stored?.ttsProvider?.trim() || inferred;
  if (moved(speaksOn, patch.ttsProvider)) {
    for (const field of ["ttsVoiceId", "ttsModel", "narrationModel", "ttsVoiceName"] as const) {
      if (unnamed(field)) {
        stale.push(field);
      }
    }
  }
  const ownListening = stored?.sttProvider?.trim();
  const listensOn = ownListening || speaksOn;
  if (
    moved(listensOn, patch.sttProvider?.trim() || (ownListening ? undefined : patch.ttsProvider)) &&
    unnamed("sttModel")
  ) {
    stale.push("sttModel");
  }
  return stale;
}
