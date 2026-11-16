/**
 * What the chat sends when the operator asks the agent for help with voice
 * calling: to fix it after a call ended on a provider's terminal error, or to
 * set up what a tap on Voice call found missing.
 *
 * Each is sent only from a button the operator clicks (the call-ended notice
 * in cards.tsx, VoiceSetupCard), never by the call itself: a turn in the chat
 * is shown as the operator's, so it goes only when they ask for it.
 */
export const VOICE_REPAIR_LABEL = "Fix voice calling";

export type VoiceRepairRequest = { text: string; extraSystemPrompt: string; displayText: string };

export function voiceRepairRequest(message: string, agentId?: string): VoiceRepairRequest {
  const agentArg = agentId ? ", agentId: " + JSON.stringify(agentId) : "";
  return {
    text: VOICE_REPAIR_LABEL,
    extraSystemPrompt:
      "The live voice call ended because the speech provider reported: " +
      JSON.stringify(message) +
      ". The user asked you to fix voice calling. " +
      "Explain the problem briefly and give the user the exact next step in chat. " +
      'Use voice_setup(action: "get_config"' +
      agentArg +
      ") to inspect the saved provider and voice, and whether each provider's connection can serve. " +
      "If the provider's key needs replacing, it is the provider's connection on the Accounts page (Admin → Accounts): load the voice-setup skill for how to get it connected. " +
      "Do not ask the user to paste an API key into ordinary chat.",
    displayText: VOICE_REPAIR_LABEL,
  };
}

/**
 * Why a tap on Voice call could not start the call: no voice provider is
 * connected (`connect`), or the agent has no voice (`voice`). The thread shows
 * a card for it (VoiceSetupCard), and only its button sends the request below.
 */
export type VoiceSetupNeed = { kind: "connect" | "voice"; agentId?: string };

export const VOICE_SETUP_LABEL: Record<VoiceSetupNeed["kind"], string> = {
  connect: "Set up voice calling",
  voice: "Pick a voice",
};

export function voiceSetupRequest(need: VoiceSetupNeed): VoiceRepairRequest {
  const label = VOICE_SETUP_LABEL[need.kind];
  if (need.kind === "connect") {
    return {
      text: label,
      extraSystemPrompt:
        "The user tapped the voice call button but no voice provider is connected, and they asked you to set up voice calling. " +
        'Load the voice-setup skill now with skills_load({ skill: "voice-setup" }) and follow it to walk them through setup. ' +
        "Voice runs on the provider's connection: let them choose OpenAI or ElevenLabs and connect it on the Accounts page, or with the providers tool.",
      displayText: label,
    };
  }
  const agent = need.agentId ? JSON.stringify(need.agentId) : "this agent";
  return {
    text: label,
    extraSystemPrompt:
      "The user tapped the voice call button but agent " +
      agent +
      " has no voice assigned, and they asked you to pick a voice. " +
      "Load the voice-setup skill, let the user choose OpenAI or ElevenLabs, then follow the skill to validate the key and assign a voice. " +
      "When calling set_voice, include agentId and provider. " +
      "They can also preview available voices in the agent details page under the Voice tab.",
    displayText: label,
  };
}
