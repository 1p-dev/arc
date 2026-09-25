/**
 * Admin > Voice Models' tabs, each its own route, so a deep link opens it and Back
 * walks between them (the Agent Models pattern, model-tabs.ts).
 */
export const VOICE_SUB_TABS = [
  {
    key: "models",
    label: "Models",
    path: "/admin/voice",
    segment: "",
    description:
      "The models your agents speak, listen and hold live calls with, for each voice provider. An agent's own voice setting wins over these.",
  },
  {
    key: "health",
    label: "Health and agents",
    path: "/admin/voice/health",
    segment: "health",
    description:
      "Whether calls can reach the voice service, and the voice each agent speaks with. An agent's voice is set on that agent's page.",
  },
] as const;

export type VoiceSubTab = (typeof VOICE_SUB_TABS)[number]["key"];

/** The tab an `/admin/voice[/<segment>]` pathname names. */
export function voiceSubTabFromPath(pathname: string): VoiceSubTab {
  const segment = pathname.replace(/^\/admin\/voice\/?/, "").split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return VOICE_SUB_TABS.find((tab) => tab.segment === segment)?.key ?? "models";
}
