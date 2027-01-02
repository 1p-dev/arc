/** The runtime answered a voice request with a refusal, in words of its own for the person; any other error is not one. */
export class VoiceRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceRefusalError";
  }
}

/** The code `voice.session.start` answers with when it refuses, in the runtime's own words (`voice/start-refusal.ts`). */
export const VOICE_START_REFUSED = "voice_session_start_refused";

/** Why a call with an agent that has no voice did not start, on the card and wherever else it is said. */
export function noVoiceAssignedText(agentId?: string): string {
  return `${agentId ? `${agentId} has` : "This agent has"} no voice assigned, so the call did not start. Pick one in the agent's Settings > Voice, or ask the agent to help you choose.`;
}
