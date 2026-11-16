/**
 * What the chat sends when the operator asks the agent to fix voice calling
 * after a call ended on a provider's terminal error.
 *
 * It is sent only from the call-ended notice's "Fix voice calling" button
 * (cards.tsx), never by the call itself: a turn in the chat is shown as the
 * operator's, so it goes only when they ask for it.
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
