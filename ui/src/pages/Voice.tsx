import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, KeyRound, Loader2, Mic, MicOff, Phone, PhoneOff, RefreshCw } from "lucide-react";
import { PipecatClient, type BotOutputData, type TranscriptData, type TransportState } from "@pipecat-ai/client-js";
import { PipecatClientAudio, PipecatClientProvider, usePipecatClientMediaDevices, usePipecatClientMediaTrack } from "@pipecat-ai/client-react";
import { SmallWebRTCTransport } from "@pipecat-ai/small-webrtc-transport";
import { Link } from "react-router-dom";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { useVoiceSettings, type VoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { endPreparedVoiceSession, getPreparedVoiceSession, prepareVoiceSession } from "@/gateway/voiceGatewayApi";
import { useVoiceCredentials } from "@/hooks/useVoiceCredentials";
import { endVoiceBotSession, getVoiceBotBaseUrl, getVoiceBotCall, startPreparedVoiceBotSession } from "@/gateway/voiceBotApi";
import { type VoiceCallStatusResponse, type VoiceStartRequest, type VoiceStartResponse } from "@/gateway/voiceApi";
import { Input } from "@/components/ui/input";
import { useAgentList } from "@/monitors/hooks";

type TranscriptEntry = {
  source: "user" | "bot";
  text: string;
  final: boolean;
};

type AudioState = {
  remoteTrackActive: boolean;
  remoteTrackId: string | null;
  remoteParticipant: string | null;
  remoteAudioLevel: number;
  availableSpeakers: MediaDeviceInfo[];
  selectedSpeakerId: string;
  selectedSpeakerLabel: string;
};

const DEFAULT_SPEAKER_ID = "default";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractErrorMessage(value: unknown): string | null {
  if (!value) return null;

  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }

  if (value instanceof Error) {
    return value.message.trim() || null;
  }

  if (typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  const directKeys = [
    "message",
    "error",
    "detail",
    "info",
    "reason",
    "description",
  ];

  for (const key of directKeys) {
    const nested = extractErrorMessage(record[key]);
    if (nested) return nested;
  }

  const nestedKeys = ["data", "details", "cause"];
  for (const key of nestedKeys) {
    const nested = extractErrorMessage(record[key]);
    if (nested) return nested;
  }

  return null;
}

function formatVoiceError(value: unknown): string {
  const message = extractErrorMessage(value) ?? "Voice client error";

  if (/voice_id/i.test(message) && /does not exist/i.test(message)) {
    return `${message} Update Settings -> Voice with a voice ID that exists in your ElevenLabs account.`;
  }

  return message;
}

function normaliseForm(form: VoiceSettings): VoiceStartRequest {
  return {
    agentId: form.agentId.trim(),
    voiceModelProvider: form.voiceModelProvider.trim() || undefined,
    voiceModel: form.voiceModel.trim() || undefined,
    sttProvider: form.sttProvider.trim(),
    sttModel: form.sttModel.trim(),
    sttLanguage: form.sttLanguage.trim(),
    sttCredentialId: form.sttCredentialId?.trim() || undefined,
    ttsProvider: form.ttsProvider.trim(),
    ttsModel: form.ttsModel.trim(),
    ttsVoiceId: form.ttsVoiceId?.trim() || undefined,
    ttsInstructions: form.ttsInstructions?.trim() || undefined,
    ttsCredentialId: form.ttsCredentialId?.trim() || undefined,
  };
}

/**
 * Find the last entry index for a given source, searching backwards.
 * Returns -1 if not found.
 */
function findLastIndex(entries: TranscriptEntry[], source: "user" | "bot"): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].source === source) return i;
  }
  return -1;
}

function appendBotTranscript(
  entries: TranscriptEntry[],
  text: string,
): TranscriptEntry[] {
  const lastBotIdx = findLastIndex(entries, "bot");

  // No prior bot entry, or there's a *final* user entry after it — start new.
  if (lastBotIdx === -1) {
    return [...entries, { source: "bot", text, final: true }];
  }

  const hasFinalUserAfter = entries
    .slice(lastBotIdx + 1)
    .some((e) => e.source === "user" && e.final);

  if (hasFinalUserAfter) {
    return [...entries, { source: "bot", text, final: true }];
  }

  // Merge into the existing bot entry (skip if already contained).
  const prev = entries[lastBotIdx];
  if (prev.text === text || prev.text.includes(text)) return entries;

  const merged = text.startsWith(prev.text) ? text : `${prev.text}\n\n${text}`;
  const updated = [...entries];
  updated[lastBotIdx] = { ...prev, text: merged.trim(), final: true };
  return updated;
}

function appendUserTranscript(
  entries: TranscriptEntry[],
  text: string,
  final: boolean,
): TranscriptEntry[] {
  // Only commit final user transcripts as entries.
  // Partial transcripts update the last partial user entry in-place.
  const lastIdx = entries.length - 1;
  const last = entries[lastIdx];

  if (last?.source === "user" && !last.final) {
    // Replace the in-progress partial.
    const updated = [...entries];
    updated[lastIdx] = { source: "user", text, final };
    return updated;
  }

  return [...entries, { source: "user", text, final }];
}

function buildConnectParams(startResponse: VoiceStartResponse) {
  return {
    webrtcRequestParams: startResponse.webrtcRequestParams,
    iceConfig: startResponse.iceConfig,
  };
}

function validateVoiceRequest(request: VoiceStartRequest): string | null {
  if (!request.agentId) {
    return "Agent ID is required.";
  }

  if (!request.sttProvider) {
    return "STT provider is required.";
  }

  if (!request.ttsProvider) {
    return "TTS provider is required.";
  }

  if (request.ttsProvider === "elevenlabs" && !request.ttsVoiceId) {
    return "ElevenLabs TTS requires a Voice ID. Set one in Settings -> Voice or on this page before starting a call.";
  }

  return null;
}

// ---------------------------------------------------------------------------
// VoiceAudioManager -- renders inside <PipecatClientProvider> and syncs
// the SDK's audio/device state back into the parent's audioState.
// ---------------------------------------------------------------------------

function VoiceAudioManager({
  onAudioStateChange,
}: {
  onAudioStateChange: (patch: Partial<AudioState>) => void;
}) {
  const botTrack = usePipecatClientMediaTrack("audio", "bot");
  const { availableSpeakers, selectedSpeaker } = usePipecatClientMediaDevices();

  useEffect(() => {
    onAudioStateChange({
      remoteTrackActive: !!botTrack,
      remoteTrackId: botTrack?.id ?? null,
      remoteParticipant: botTrack ? "bot" : null,
    });
  }, [botTrack, onAudioStateChange]);

  // Sync speaker/device state into parent state.
  useEffect(() => {
    const speakerId = (selectedSpeaker && "deviceId" in selectedSpeaker && selectedSpeaker.deviceId)
      ? selectedSpeaker.deviceId as string
      : DEFAULT_SPEAKER_ID;
    const speakerLabel = (selectedSpeaker && "label" in selectedSpeaker && selectedSpeaker.label)
      ? selectedSpeaker.label as string
      : "Default speaker";
    onAudioStateChange({
      availableSpeakers,
      selectedSpeakerId: speakerId,
      selectedSpeakerLabel: speakerLabel,
    });
  }, [availableSpeakers, selectedSpeaker, onAudioStateChange]);

  return null;
}

// ---------------------------------------------------------------------------
// VoiceCredentialSetup -- shown when no credentials are stored yet.
// ---------------------------------------------------------------------------

function VoiceCredentialSetup({
  onSaved,
  api,
}: {
  onSaved: () => Promise<void>;
  api: { upsertCredential: (req: { provider: string; apiKey: string; profileName: string; kind: "shared" }) => Promise<unknown> };
}) {
  const [provider, setProvider] = useState<"elevenlabs" | "openai">("elevenlabs");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave() {
    const key = apiKey.trim();
    if (!key) {
      setError("Paste your API key first.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.upsertCredential({ provider, apiKey: key, profileName: "default", kind: "shared" });
      await onSaved();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
      <div>
        <h3 className="text-sm font-semibold text-foreground">Voice setup required</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Voice calls need an API key for speech-to-text and text-to-speech.{" "}
          {provider === "elevenlabs" ? (
            <>
              Create a free <a href="https://elevenlabs.io" target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline">ElevenLabs</a> account, copy your API key from the dashboard, and paste it below.
            </>
          ) : (
            <>
              Copy your API key from the <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline">OpenAI dashboard</a> and paste it below.
            </>
          )}
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-[140px_1fr_auto]">
        <Select value={provider} onValueChange={(v: "elevenlabs" | "openai") => setProvider(v)}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="elevenlabs">ElevenLabs</SelectItem>
            <SelectItem value="openai">OpenAI</SelectItem>
          </SelectContent>
        </Select>

        <Input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={provider === "elevenlabs" ? "sk_..." : "sk-..."}
          onKeyDown={(e) => { if (e.key === "Enter") void handleSave(); }}
        />

        <Button onClick={() => void handleSave()} disabled={saving}>
          {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
          Save
        </Button>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// VoicePage
// ---------------------------------------------------------------------------

export default function VoicePage() {
  const agents = useAgentList();
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const { settings: form, update } = useVoiceSettings();
  const {
    api: voiceCredentialsApi,
    credentials,
    loading: credentialsLoading,
    error: credentialsError,
    refresh: refreshCredentials,
    ready,
  } = useVoiceCredentials();
  // Clear stale credential references that no longer exist on the backend.
  useEffect(() => {
    if (credentialsLoading || !ready) return;
    const ids = new Set(credentials.map((c) => c.credentialId));
    const patch: Partial<VoiceSettings> = {};
    if (form.sttCredentialId && !ids.has(form.sttCredentialId)) patch.sttCredentialId = "";
    if (form.ttsCredentialId && !ids.has(form.ttsCredentialId)) patch.ttsCredentialId = "";
    if (Object.keys(patch).length > 0) update(patch);
  }, [credentials, credentialsLoading, ready, form.sttCredentialId, form.ttsCredentialId, update]);

  const [transportState, setTransportState] = useState<TransportState>("disconnected");
  const [busy, setBusy] = useState(false);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [call, setCall] = useState<VoiceStartResponse | null>(null);
  const [callStatus, setCallStatus] = useState<VoiceCallStatusResponse | null>(null);
  const [botReady, setBotReady] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [currentUtterance, setCurrentUtterance] = useState<string>("");
  const [audioState, setAudioState] = useState<AudioState>({
    remoteTrackActive: false,
    remoteTrackId: null,
    remoteParticipant: null,
    remoteAudioLevel: 0,
    availableSpeakers: [],
    selectedSpeakerId: DEFAULT_SPEAKER_ID,
    selectedSpeakerLabel: "Default speaker",
  });

  // The client is stored in both a ref (stable access in callbacks) and
  // state (triggers re-render so PipecatClientProvider mounts/unmounts).
  const clientRef = useRef<PipecatClient | null>(null);
  const callRef = useRef<VoiceStartResponse | null>(null);
  const [activeClient, setActiveClient] = useState<PipecatClient | null>(null);

  useEffect(() => {
    if (!form.agentId.trim() && agents.length > 0) {
      update({ agentId: agents[0].id });
    }
  }, [agents, form.agentId, update]);

  const ensureClient = useCallback(() => {
    if (clientRef.current) return clientRef.current;

    const client = new PipecatClient({
      transport: new SmallWebRTCTransport(),
      enableMic: true,
      enableCam: false,
      callbacks: {
        onConnected: () => setError(null),
        onDisconnected: () => setTransportState("disconnected"),
        onTransportStateChanged: (state) => setTransportState(state),
        onBotReady: () => setBotReady(true),
        onError: (message) => setError(formatVoiceError(message)),
        onRemoteAudioLevel: (level) => {
          setAudioState((current) => ({
            ...current,
            remoteAudioLevel: level,
          }));
        },
        onUserTranscript: (data: TranscriptData) => {
          const text = data.text.trim();
          if (text) {
            setTranscript((current) => appendUserTranscript(current, text, data.final));
          }
        },
        onBotOutput: (data: BotOutputData) => {
          const text = (data.text ?? "").trim();
          if (!text) return;
          const agg = (data as Record<string, unknown>).aggregated_by as string | undefined;
          if (agg === "word") {
            // Delay word display to compensate for WebRTC audio playout buffer.
            setTimeout(() => setCurrentUtterance(text), 200);
          } else {
            setTranscript((current) => appendBotTranscript(current, text));
          }
        },
        onBotStoppedSpeaking: () => {
          setCurrentUtterance("");
        },
      },
    });

    clientRef.current = client;
    setActiveClient(client);
    return client;
  }, []);

  const handleAudioStateChange = useCallback((patch: Partial<AudioState>) => {
    setAudioState((current) => ({ ...current, ...patch }));
  }, []);

  const refreshStatus = useCallback(async () => {
    if (!callRef.current?.callId) return;
    try {
      const [botStatus, sessionStatus] = await Promise.all([
        getVoiceBotCall(callRef.current.callId).catch(() => null),
        getPreparedVoiceSession(gateway, {
          sessionKey: callRef.current.sessionKey,
          callId: callRef.current.callId,
        }).catch(() => null),
      ]);
      if (botStatus || sessionStatus) {
        setCallStatus(botStatus ?? sessionStatus);
      }
    } catch {
      // Silently ignore poll failures (timeouts, transient network errors).
      // The next poll cycle will retry. Actual call errors surface through
      // the PipecatClient onError callback instead.
    }
  }, [gateway]);

  const stopCall = useCallback(async () => {
    const activeCall = callRef.current;
    const client = clientRef.current;

    setBusy(true);
    setBotReady(false);

    try {
      if (client) {
        await client.disconnect();
      }
    } catch {
      // Best-effort disconnect; explicit end below still runs.
    }

    try {
      if (activeCall) {
        await endVoiceBotSession({
          sessionId: activeCall.sessionId,
          sessionKey: activeCall.sessionKey,
          callId: activeCall.callId,
        });
      }
    } catch (endError) {
      if (!(endError instanceof Error) || !/not found/i.test(endError.message)) {
        setError(endError instanceof Error ? endError.message : String(endError));
      }
    }

    try {
      if (activeCall?.sessionKey || activeCall?.callId) {
        await endPreparedVoiceSession(gateway, {
          sessionKey: activeCall?.sessionKey,
          callId: activeCall?.callId,
        });
      }
    } catch (endError) {
      if (!(endError instanceof Error) || !/not found/i.test(endError.message)) {
        setError(endError instanceof Error ? endError.message : String(endError));
      }
    } finally {
      callRef.current = null;
      clientRef.current = null;
      setActiveClient(null);
      setCall(null);
      setCallStatus(null);
      setCurrentUtterance("");
      setMuted(false);
      setBusy(false);
      setTransportState("disconnected");
      setAudioState({
        remoteTrackActive: false,
        remoteTrackId: null,
        remoteParticipant: null,
        remoteAudioLevel: 0,
        availableSpeakers: [],
        selectedSpeakerId: DEFAULT_SPEAKER_ID,
        selectedSpeakerLabel: "Default speaker",
      });
    }
  }, [gateway]);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      const client = clientRef.current;
      if (client) {
        void client.disconnect();
      }
    };
  }, []);

  // Poll server status while call is active.
  useEffect(() => {
    if (!call?.callId) return;

    const timer = window.setInterval(() => {
      void refreshStatus();
    }, 2000);

    return () => window.clearInterval(timer);
  }, [call?.callId, refreshStatus]);

  const startCall = useCallback(async () => {
    if (!ready) {
      setError("Connect to the gateway before starting a voice call.");
      return;
    }

    const client = ensureClient();
    const requestData = normaliseForm(form);

    const validationError = validateVoiceRequest(requestData);
    if (validationError) {
      setError(validationError);
      return;
    }

    setBusy(true);
    setError(null);
    setBotReady(false);
    setTranscript([]);
    setCall(null);
    setCallStatus(null);

    try {
      const preparedSession = await prepareVoiceSession(gateway, requestData);
      const preparedPayload = {
        ...(preparedSession.session ?? {}),
        ...(preparedSession.runtime ?? {}),
      };
      const startResponse = await startPreparedVoiceBotSession({
        preparedSession: true,
        body: preparedPayload,
      });

      setCall(startResponse);
      callRef.current = startResponse;

      await client.connect(buildConnectParams(startResponse));
      await refreshStatus();
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
      if (callRef.current) {
        try {
          await endVoiceBotSession({
            sessionId: callRef.current.sessionId,
            sessionKey: callRef.current.sessionKey,
            callId: callRef.current.callId,
          });
        } catch {
          // Ignore follow-up cleanup errors.
        }
      }
      try {
        if (callRef.current?.sessionKey || callRef.current?.callId) {
          await endPreparedVoiceSession(gateway, {
            sessionKey: callRef.current?.sessionKey,
            callId: callRef.current?.callId,
          });
        }
      } catch {
        // Ignore follow-up cleanup errors.
      }
      callRef.current = null;
      clientRef.current = null;
      setActiveClient(null);
      setCall(null);
      setCallStatus(null);
    } finally {
      setBusy(false);
    }
  }, [ensureClient, form, gateway, ready, refreshStatus]);

  const toggleMute = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    const nextMuted = !muted;
    client.enableMic(!nextMuted);
    setMuted(nextMuted);
  }, [muted]);

  const handleSpeakerChange = useCallback((speakerId: string) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      client.updateSpeaker(speakerId);
    } catch (speakerError) {
      setError(speakerError instanceof Error ? speakerError.message : String(speakerError));
    }
  }, []);

  const isConnected = transportState === "connected" || transportState === "ready";
  const remoteAudioPercent = Math.max(0, Math.min(100, Math.round(audioState.remoteAudioLevel * 100)));

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      {/* PipecatClientProvider mounts when the client is created,
          unmounts on disconnect.  PipecatClientAudio handles the
          remote audio <audio> element and speaker routing. */}
      {activeClient && (
        <PipecatClientProvider client={activeClient}>
          <PipecatClientAudio />
          <VoiceAudioManager onAudioStateChange={handleAudioStateChange} />
        </PipecatClientProvider>
      )}

      <div className="mx-auto flex min-h-full w-full max-w-7xl flex-col gap-6 p-6 pb-10">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight text-foreground">Voice</h1>
            <p className="text-sm text-muted-foreground">
              Use the saved voice settings below to run a real microphone test against an existing agent.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={isConnected ? "default" : "secondary"}>{transportState}</Badge>
            {botReady ? <Badge variant="outline">bot ready</Badge> : null}
            {!ready ? <Badge variant="destructive">gateway required</Badge> : null}
          </div>
        </div>

        <div className="grid gap-6 xl:grid-cols-[380px_minmax(0,1fr)]">
          <Card className="h-fit">
            <CardHeader>
              <CardTitle>Call Setup</CardTitle>
              <CardDescription>
                This page uses gateway voice session APIs and the browser Pipecat SmallWebRTC client.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="rounded-xl border border-border/70 bg-muted/30 p-4 text-sm text-muted-foreground">
                <div className="font-medium text-foreground">Saved voice defaults</div>
                <p className="mt-1">
                  Edit the call profile below or manage credentials in{" "}
                  <Link to="/settings" className="font-medium text-primary hover:underline">
                    Settings &rarr; Voice
                  </Link>.
                </p>
              </div>

              {!credentialsLoading && credentials.length === 0 && ready ? (
                <VoiceCredentialSetup
                  api={voiceCredentialsApi}
                  onSaved={refreshCredentials}
                />
              ) : null}

              <VoiceConfigurationForm
                value={form}
                onChange={update}
                agents={agents}
                credentials={credentials}
                loadProviderVoices={voiceCredentialsApi.listProviderVoices}
              />

              <Separator />

              <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-xs text-muted-foreground">
                <div>Gateway status: {gatewayStatus}</div>
                <div>Voice transport: {getVoiceBotBaseUrl()}</div>
                <div>Stored credentials: {credentialsLoading ? "loading..." : credentials.length}</div>
              </div>

              {credentialsError ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                  {credentialsError}
                </div>
              ) : null}

              {error ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                  <div className="mb-1 font-medium">Call error</div>
                  {error}
                </div>
              ) : null}

              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void startCall()} disabled={busy || isConnected || !ready}>
                  {busy && !isConnected ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Phone className="mr-2 h-4 w-4" />}
                  Start call
                </Button>
                <Button variant="outline" onClick={() => void stopCall()} disabled={busy || (!call && !isConnected)}>
                  <PhoneOff className="mr-2 h-4 w-4" />
                  Stop
                </Button>
                <Button variant="outline" onClick={toggleMute} disabled={!isConnected}>
                  {muted ? <MicOff className="mr-2 h-4 w-4" /> : <Mic className="mr-2 h-4 w-4" />}
                  {muted ? "Unmute" : "Mute"}
                </Button>
                <Button variant="ghost" onClick={() => void refreshStatus()} disabled={!call?.callId}>
                  <RefreshCw className="mr-2 h-4 w-4" />
                  Refresh
                </Button>
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-6">
            <Card>
            <CardHeader>
              <CardTitle>Live State</CardTitle>
              <CardDescription>Current browser transport and backend call metadata.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-border/70 bg-background p-4">
                <div className="mb-3 flex items-center gap-2 text-sm font-medium text-foreground">
                  <Activity className="h-4 w-4" />
                  Browser transport
                </div>
                <dl className="space-y-2 text-sm">
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">State</dt>
                    <dd className="font-medium text-foreground">{transportState}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Bot ready</dt>
                    <dd className="font-medium text-foreground">{botReady ? "yes" : "no"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Mic</dt>
                    <dd className="font-medium text-foreground">{muted ? "muted" : "live"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Remote audio track</dt>
                    <dd className="font-medium text-foreground">{audioState.remoteTrackActive ? "attached" : "none"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Remote audio level</dt>
                    <dd className="font-medium text-foreground">{remoteAudioPercent}%</dd>
                  </div>
                </dl>
              </div>

              <div className="rounded-xl border border-border/70 bg-background p-4">
                <div className="mb-3 text-sm font-medium text-foreground">Voice session</div>
                <dl className="space-y-2 text-sm">
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Call ID</dt>
                    <dd className="max-w-[16rem] truncate font-mono text-xs text-foreground">{call?.callId || "\u2014"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Session ID</dt>
                    <dd className="max-w-[16rem] truncate font-mono text-xs text-foreground">{call?.sessionId || "\u2014"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Session key</dt>
                    <dd className="max-w-[16rem] truncate font-mono text-xs text-foreground">{call?.sessionKey || "\u2014"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Status</dt>
                    <dd className="font-medium text-foreground">{callStatus?.status || "\u2014"}</dd>
                  </div>
                </dl>
              </div>
            </CardContent>
          </Card>

            <Card>
            <CardHeader>
              <CardTitle>Audio Output</CardTitle>
              <CardDescription>Browser speaker selection and remote output diagnostics.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_220px]">
              <div className="space-y-3 rounded-xl border border-border/70 bg-background p-4">
                <dl className="space-y-2 text-sm">
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Selected speaker</dt>
                    <dd className="max-w-[16rem] truncate font-medium text-foreground">{audioState.selectedSpeakerLabel}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Output devices</dt>
                    <dd className="font-medium text-foreground">{audioState.availableSpeakers.length || 1}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Remote track id</dt>
                    <dd className="max-w-[16rem] truncate font-mono text-xs text-foreground">{audioState.remoteTrackId || "\u2014"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-muted-foreground">Participant</dt>
                    <dd className="max-w-[16rem] truncate font-medium text-foreground">{audioState.remoteParticipant || "\u2014"}</dd>
                  </div>
                </dl>
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Audio activity</span>
                    <span>{remoteAudioPercent}%</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                      style={{ width: `${remoteAudioPercent}%` }}
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2 rounded-xl border border-border/70 bg-background p-4">
                <Label htmlFor="voice-speaker">Speaker</Label>
                <Select value={audioState.selectedSpeakerId} onValueChange={handleSpeakerChange}>
                  <SelectTrigger id="voice-speaker">
                    <SelectValue placeholder="Select output device" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_SPEAKER_ID}>Default speaker</SelectItem>
                    {audioState.availableSpeakers
                      .filter((speaker) => speaker.deviceId && speaker.deviceId !== DEFAULT_SPEAKER_ID)
                      .map((speaker) => (
                        <SelectItem key={speaker.deviceId} value={speaker.deviceId}>
                          {speaker.label || speaker.deviceId}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  If the bot text appears but you hear nothing, switch the speaker here and watch whether the audio activity meter moves.
                </p>
              </div>
            </CardContent>
          </Card>

            <Card>
            <CardHeader>
              <CardTitle>Transcript</CardTitle>
              <CardDescription>Best-effort transcript events from the Pipecat browser client.</CardDescription>
              {currentUtterance ? (
                <div className="mt-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-foreground">
                  {currentUtterance}
                </div>
              ) : null}
            </CardHeader>
            <CardContent>
              <div className="max-h-[420px] space-y-3 overflow-y-auto rounded-xl border border-border/70 bg-background p-4">
                {transcript.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No transcript events yet.</p>
                ) : transcript.map((entry, index) => (
                  <div
                    key={`${entry.source}-${index}-${entry.text}`}
                    className={`rounded-lg border px-3 py-2 text-sm ${
                      entry.source === "user"
                        ? "border-border bg-muted/40"
                        : "border-primary/20 bg-primary/5"
                    }`}
                  >
                    <div className="mb-1 flex items-center gap-2 text-xs uppercase tracking-[0.12em] text-muted-foreground">
                      <span>{entry.source}</span>
                      {!entry.final ? <Badge variant="outline">partial</Badge> : null}
                    </div>
                    <div className="whitespace-pre-wrap text-foreground">{entry.text}</div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

            <Card>
            <CardHeader>
              <CardTitle>Debug</CardTitle>
              <CardDescription>Server-side phases and raw payloads for this call.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4">
              <div className="rounded-xl border border-border/70 bg-background p-4">
                <div className="mb-3 text-sm font-medium text-foreground">Call phases</div>
                <div className="max-h-[240px] space-y-2 overflow-y-auto">
                  {(callStatus?.events?.length ?? 0) === 0 ? (
                    <p className="text-sm text-muted-foreground">No server-side call events yet.</p>
                  ) : callStatus?.events?.map((event, index) => (
                    <div
                      key={`${event.timestamp}-${event.phase}-${index}`}
                      className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-sm"
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div className="font-medium text-foreground">{event.phase}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{event.timestamp}</div>
                      </div>
                      {event.message ? (
                        <div className="mt-1 text-muted-foreground">{event.message}</div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
              <pre className="overflow-x-auto rounded-xl border border-border/70 bg-background p-4 text-xs text-foreground">
                {JSON.stringify(call, null, 2)}
              </pre>
              <pre className="overflow-x-auto rounded-xl border border-border/70 bg-background p-4 text-xs text-foreground">
                {JSON.stringify(callStatus, null, 2)}
              </pre>
              </div>
            </CardContent>
          </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
