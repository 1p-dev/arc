import { SECTION_LIST_CLASS, SectionCount } from "@/components/SectionHeader";
import { VoiceGroup, VoiceReadout, VoiceSection } from "@/components/voice/VoiceSection";
import type { VoiceCallStatusResponse, VoiceStartResponse } from "@/gateway/voiceApi";

/** What a readout shows before there is a call to read it from (an em dash, as the page always did). */
const NONE = "—";
const JSON_CLASS = "overflow-x-auto rounded-xl bg-card p-4 text-xs text-foreground shadow-surface";

/**
 * What the call is doing now: the live state (two groups of readouts) and the
 * audio output, as two sections on the page frame. Each has the shared
 * section header and none sits in a box of its own.
 */
export function VoiceLiveState({
  transportState,
  botReady,
  muted,
  remoteAudioPercent,
  call,
  callStatus,
}: {
  transportState: string;
  botReady: boolean;
  muted: boolean;
  remoteAudioPercent: number;
  call: VoiceStartResponse | null;
  callStatus: VoiceCallStatusResponse | null;
}) {
  return (
    <>
      <VoiceSection
        testId="voice-live-state"
        title="Live state"
        description="Current browser transport and backend call metadata."
      >
        <div className="grid gap-6 lg:grid-cols-2">
          <VoiceGroup title="Browser transport">
            <VoiceReadout
              rows={[
                { label: "State", value: transportState },
                { label: "Bot ready", value: botReady ? "yes" : "no" },
                { label: "Mic", value: muted ? "muted" : "live" },
                { label: "Remote audio level", value: `${remoteAudioPercent}%` },
              ]}
            />
          </VoiceGroup>
          <VoiceGroup title="Voice session">
            <VoiceReadout
              rows={[
                { label: "Call ID", value: call?.callId || NONE, mono: true },
                { label: "Session ID", value: call?.sessionId || NONE, mono: true },
                { label: "Session key", value: call?.sessionKey || NONE, mono: true },
                { label: "Status", value: callStatus?.status || NONE },
              ]}
            />
          </VoiceGroup>
        </div>
      </VoiceSection>

      <VoiceSection
        testId="voice-audio-output"
        title="Audio output"
        description="Remote audio activity from the voice server. It plays through the default system speaker."
      >
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Level</span>
            <span className="tabular-nums font-medium text-foreground">{remoteAudioPercent}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="Remote audio level"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={remoteAudioPercent}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-150"
              style={{ width: `${remoteAudioPercent}%` }}
            />
          </div>
        </div>
      </VoiceSection>
    </>
  );
}

/** The server's side of the call: its phases as rows, then the raw payloads. */
export function VoiceDebug({
  call,
  callStatus,
}: {
  call: VoiceStartResponse | null;
  callStatus: VoiceCallStatusResponse | null;
}) {
  const events = callStatus?.events ?? [];
  return (
    <VoiceSection
      testId="voice-debug"
      title="Debug"
      description="Server-side phases and raw payloads for this call."
      className="space-y-6"
    >
      <VoiceGroup
        title="Call phases"
        note={<SectionCount value={events.length} label={events.length === 1 ? "event" : "events"} />}
      >
        {events.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No server-side call events yet.</p>
        ) : (
          <ul data-testid="voice-call-phases" className={SECTION_LIST_CLASS}>
            {events.map((event, index) => (
              <li key={`${event.timestamp}-${event.phase}-${index}`} className="px-4 py-2.5 text-sm">
                <div className="flex items-center justify-between gap-4">
                  <div className="font-medium text-foreground">{event.phase}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">{event.timestamp}</div>
                </div>
                {event.message ? <div className="mt-1 text-muted-foreground">{event.message}</div> : null}
              </li>
            ))}
          </ul>
        )}
      </VoiceGroup>
      <VoiceGroup title="Raw payloads" description="The call's start response and its latest status, as the server sent them.">
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="min-w-0">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">Call response</p>
            <pre className={JSON_CLASS}>{JSON.stringify(call, null, 2)}</pre>
          </div>
          <div className="min-w-0">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">Call status</p>
            <pre className={JSON_CLASS}>{JSON.stringify(callStatus, null, 2)}</pre>
          </div>
        </div>
      </VoiceGroup>
    </VoiceSection>
  );
}
