import type { ChatSettingsPageProps } from "../contract";
import { ChatAgentVoice } from "./ChatAgentVoice";

/**
 * All chats › Voice › Calls: the chat's agent's own voice on its calls (`ChatAgentVoice`, the agent page's Voice
 * section): Fast voice and the line saying what a call uses now, then the provider and the voice. The voice is the
 * agent's, so it holds in every chat with it.
 */
export default function VoiceCallsPage({ sessionKey, agentId }: ChatSettingsPageProps) {
  return <ChatAgentVoice sessionKey={sessionKey} agentId={agentId} />;
}
