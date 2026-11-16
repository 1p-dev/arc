/**
 * Admin > Voice Models' tabs, each its own route, so a deep link opens it and Back
 * walks between them (the Agent Models pattern, model-tabs.ts). Each kind of voice
 * use has a tab of its own, so the Accounts page's link for a kind lands on its
 * list (the routing experience, section 05, frame 5). Speech is at the bare path,
 * so an older link to the page (the Models tab it replaces) lands on it.
 */
export const VOICE_SUB_TABS = [
  {
    key: "speech",
    label: "Speech",
    path: "/admin/voice",
    segment: "",
    description:
      "The voices your agents' spoken replies, audio and calls speak with, in the order they are tried, and the model each provider speaks with. An agent's own voice wins over it.",
    prompt:
      "Explain spoken replies: which provider speaks my agents' replies and calls and in what order, which model each provider speaks with, why the free Microsoft voice speaks no call, and which agents' own voices win over it.",
  },
  {
    key: "transcription",
    label: "Transcription",
    path: "/admin/voice/transcription",
    segment: "transcription",
    description:
      "The models that turn voice notes, recordings and audio attachments into text, in the order they are tried, and what a call listens with.",
    prompt:
      "Explain transcription: which models turn my voice notes and recordings into text, in what order, what a call listens with, and when I would change it.",
  },
  {
    key: "calls",
    label: "Calls",
    path: "/admin/voice/calls",
    segment: "calls",
    description:
      "The call mode and the realtime models, the providers' switches for calls, and what each agent's calls listen, think and speak with. A chained call speaks from Speech and listens from Listening on calls; a call stays on its choices until it ends.",
    prompt:
      "Explain calls: what each of my agents' calls listens, thinks and speaks with and why, what the call mode and the realtime models are, and which agents' own voice or own call mode decides instead.",
  },
  {
    key: "health",
    label: "Health",
    path: "/admin/voice/health",
    segment: "health",
    description:
      "Whether calls can reach the voice service. Each agent's voice and calls are on the Calls tab.",
    prompt: "Explain the voice checks: what each one tells me, and what to fix when one fails.",
  },
] as const;

export type VoiceSubTab = (typeof VOICE_SUB_TABS)[number]["key"];

/** The tab an `/admin/voice[/<segment>]` pathname names; anything else is Speech. */
export function voiceSubTabFromPath(pathname: string): VoiceSubTab {
  const segment = pathname.replace(/^\/admin\/voice\/?/, "").split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return VOICE_SUB_TABS.find((tab) => tab.segment === segment)?.key ?? "speech";
}
