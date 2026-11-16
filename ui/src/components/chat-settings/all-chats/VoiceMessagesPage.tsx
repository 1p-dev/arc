import type { ChatSettingsPageProps } from "../contract";
import { VoiceMessagesSettings } from "./VoiceMessagesSettings";

/**
 * All chats › Voice › Voice messages: the voice options beside the chat input (Speak back, continue listening, auto
 * send, the shortcut and the microphone) and the playback speed, as one list of rows (`VoiceMessagesSettings`).
 */
export default function VoiceMessagesPage({ sessionKey, agentId, readOnly }: ChatSettingsPageProps) {
  return <VoiceMessagesSettings sessionKey={sessionKey} agentId={agentId} readOnly={readOnly} />;
}
