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
  const agentArg = agentId ? ", agent: " + JSON.stringify(agentId) : "";
  return {
    text: VOICE_REPAIR_LABEL,
    extraSystemPrompt:
      "The live voice call ended because the speech provider reported: " +
      JSON.stringify(message) +
      ". The user asked you to fix voice calling. " +
      "Explain the problem briefly and give the user the exact next step in chat. " +
      'Use voice(action: "explain"' +
      agentArg +
      ") to see what the agent's calls listen and speak with, which level decided, and the call that changes it; voice(action: \"test\", function: \"call\") checks a call would start. " +
      "If the provider's key needs replacing, it is the provider's connection on the Accounts page (Admin → Accounts & Pools): load the voice-router skill for how to get it connected. " +
      "Do not ask the user to paste an API key into ordinary chat.",
    displayText: VOICE_REPAIR_LABEL,
  };
}

/**
 * Why a tap on Voice call could not start the call: no voice provider is
 * connected (`connect`), the chat's account pool holds none of the connected
 * ones (`pool`, with the pool's name when the runtime sent it), the agent has
 * no voice (`voice`), or the start failed before there was a call (`refused`,
 * with the reason when it is the runtime's own). The thread shows a card for it (VoiceSetupCard), and only its button
 * sends the request below; the pool and refused cards have none.
 */
export type VoiceSetupNeed =
  | { kind: "connect" | "voice" | "pool"; agentId?: string; poolName?: string }
  | { kind: "refused"; reason?: string };

export const VOICE_SETUP_LABEL: Record<"connect" | "voice", string> = {
  connect: "Set up voice calling",
  voice: "Pick a voice",
};

export function voiceSetupRequest(need: { kind: "connect" | "voice"; agentId?: string }): VoiceRepairRequest {
  const label = VOICE_SETUP_LABEL[need.kind];
  if (need.kind === "connect") {
    return {
      text: label,
      extraSystemPrompt:
        "The user tapped the voice call button but no voice provider is connected, and they asked you to set up voice calling. " +
        'Load the voice-router skill now with skills_load({ skill: "voice-router" }) and follow it to walk them through setup. ' +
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
      "Load the voice-router skill, let the user choose OpenAI or ElevenLabs, then follow the skill to check the connection and assign a voice. " +
      "When calling voice(action: \"set_voice\"), include agent and provider. " +
      "They can also preview available voices on the agent's page, in Settings > Voice.",
    displayText: label,
  };
}
