import { PhoneOff } from "lucide-react";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { isLiveCallRefused, type VoiceConnectionStatus } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";

/**
 * Said where a call is started, before any call is tried: a voice provider
 * connected with an endpoint of its own (a gateway or a proxy) speaks replies
 * there, but takes no live call, since the voice bot reaches the provider only
 * at its public address. Each such provider's line is the runtime's own
 * sentence (`voice.connections`), the one a call on it would be refused with.
 * Renders nothing when every connected provider takes live calls.
 */
export function VoiceLiveCallNotice({ connections }: { connections: VoiceConnectionStatus[] }) {
  const refused = connections.filter(isLiveCallRefused);
  if (refused.length === 0) return null;
  const names = refused.map((connection) => voiceProviderLabel(connection.provider)).join(" or ");
  return (
    <Notice tone="warning" accent data-voice-live-call-notice>
      <PhoneOff aria-hidden="true" />
      <NoticeTitle>No live calls on {names}</NoticeTitle>
      {refused.map((connection) => (
        <NoticeText key={connection.provider}>{connection.liveCallsMessage}</NoticeText>
      ))}
    </Notice>
  );
}
