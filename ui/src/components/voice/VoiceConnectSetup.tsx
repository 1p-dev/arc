import { Link } from "react-router-dom";
import { KeyRound } from "lucide-react";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { VoiceConnectionStatus } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";

type UnavailableConnection = Extract<VoiceConnectionStatus, { connected: false }>;

/**
 * The Voice Harness's notice when no voice provider can serve a call: voice
 * keeps no key of its own, so the way forward is connecting OpenAI or
 * ElevenLabs on the Providers page, once, for chat and voice alike. A provider
 * connected in a way voice cannot use (a sign-in, switched off) says why.
 */
export function VoiceConnectSetup({ connections }: { connections: VoiceConnectionStatus[] }) {
  const names = connections.map((connection) => voiceProviderLabel(connection.provider)).join(" or ");
  // A plain "not connected" is said by the notice itself; any other reason is said as the runtime words it.
  const reasons = connections.filter(
    (connection): connection is UnavailableConnection =>
      "reason" in connection && connection.reason !== "not-connected",
  );
  return (
    <Notice tone="warning" accent data-voice-connect-setup>
      <KeyRound aria-hidden="true" />
      <NoticeTitle>Connect a voice provider</NoticeTitle>
      <NoticeText>
        Voice calls speak and listen on a provider&apos;s connection. Connect {names || "a voice provider"} on the{" "}
        <Link to="/admin/providers" className="font-medium text-primary hover:underline">
          Providers page
        </Link>
        : one connection serves its chat models and its voices.
      </NoticeText>
      {reasons.map((connection) => (
        <NoticeText key={connection.provider}>{connection.message}</NoticeText>
      ))}
    </Notice>
  );
}
