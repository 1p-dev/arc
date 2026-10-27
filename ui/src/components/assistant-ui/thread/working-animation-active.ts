/**
 * Whether the working animation (the cube swarm behind the composer) plays:
 * while the agent works or the voice bot speaks, and never beside tabs. There
 * the chat is a narrow column whose composer covers the whole band, so the
 * swarm would draw frames nobody sees (operator, 2026-10-27: "switch them off
 * to save processing power").
 */
export function workingAnimationActive(params: { besideTabs: boolean; running: boolean; voiceSpeaking: boolean }): boolean {
  return !params.besideTabs && (params.running || params.voiceSpeaking);
}
