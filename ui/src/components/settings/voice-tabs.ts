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
      "The voices your agents' spoken replies and audio use, in the order they are tried, and the model each provider speaks with. Calls use Live calls, and an agent's own voice wins over both.",
    prompt:
      "Explain spoken replies: which provider speaks my agents' replies and in what order, which model each provider speaks with, why calls do not use this list, and which agents' own voices win over it.",
  },
  {
    key: "transcription",
    label: "Transcription",
    path: "/admin/voice/transcription",
    segment: "transcription",
    description:
      "The models that turn voice notes, recordings and audio attachments into text, in the order they are tried.",
    prompt:
      "Explain transcription: which models turn my voice notes and recordings into text, in what order, and when I would change it.",
  },
  {
    key: "calls",
    label: "Live calls",
    path: "/admin/voice/calls",
    segment: "calls",
    description:
      "The providers a live call starts on, in the order they are tried, with the models each listens and speaks with, then the realtime models and the call mode. A call stays on its provider until it ends.",
    prompt:
      "Explain live calls: which provider a call starts on, which models it listens and speaks with, what the call mode and the realtime models are, and which agents' own voice or Fast voice wins over this list.",
  },
  {
    key: "health",
    label: "Health and agents",
    path: "/admin/voice/health",
    segment: "health",
    description:
      "Whether calls can reach the voice service, and the voice each agent speaks with. An agent's voice is set on that agent's page.",
    prompt: "Explain the voice checks and my agents' voices: what each check tells me, and how I change an agent's voice.",
  },
] as const;

export type VoiceSubTab = (typeof VOICE_SUB_TABS)[number]["key"];

/** The tab an `/admin/voice[/<segment>]` pathname names; anything else is Speech. */
export function voiceSubTabFromPath(pathname: string): VoiceSubTab {
  const segment = pathname.replace(/^\/admin\/voice\/?/, "").split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return VOICE_SUB_TABS.find((tab) => tab.segment === segment)?.key ?? "speech";
}
