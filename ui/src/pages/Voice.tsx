import { useCallback, useEffect, useRef, useState } from "react";
import PageHeader from "@/components/PageHeader";
import { Activity, Bug, Headphones, Loader2, MessageSquare, Mic, MicOff, Phone, PhoneOff, RefreshCw, Volume2 } from "lucide-react";
import { WebSocketVoiceClient } from "@/components/voice/wsClient";
import { Link } from "react-router-dom";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { VoiceCredentialSetup } from "@/components/voice/VoiceCredentialSetup";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useVoiceSettings, type VoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  endPreparedVoiceSession,
  getPreparedVoiceSession,
  prepareVoiceSession,
  primeVoiceSession,
  useVoiceModels,
  type VoiceModelCatalogue,
} from "@/gateway/voiceGatewayApi";
import { takesAccountVoices, voiceProviderLabel } from "@/lib/voice-providers";
import { useVoiceCredentials } from "@/hooks/useVoiceCredentials";
import { endVoiceBotSession, getVoiceBotCall, startPreparedVoiceBotSession, buildVoiceBotWsUrl } from "@/gateway/voiceBotApi";
import { type VoiceCallStatusResponse, type VoiceStartRequest, type VoiceStartResponse } from "@/gateway/voiceApi";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

type TranscriptEntry = {
  source: "user" | "bot";
  text: string;
  final: boolean;
};

type AudioState = {
  remoteAudioLevel: number;
  connected: boolean;
};

class VoiceStartCancelledError extends Error {
  constructor() {
    super("Voice call start was cancelled");
    this.name = "VoiceStartCancelledError";
  }
}

function assertVoiceGeneration(current: number, expected: number): void {
  if (current !== expected) throw new VoiceStartCancelledError();
}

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
    return `${message} Pick a voice that exists in your voice provider's account on this page, or on the agent's page (Advanced > Voice).`;
  }

  return message;
}

function normaliseForm(form: VoiceSettings): VoiceStartRequest {
  return {
    agentId: form.agentId.trim(),
    sttProvider: form.sttProvider.trim(),
    sttModel: form.sttModel.trim(),
    sttLanguage: form.sttLanguage.trim(),
    sttCredentialId: form.sttCredentialId?.trim() || undefined,
    ttsProvider: form.ttsProvider.trim(),
    ttsModel: form.ttsModel.trim(),
    ttsVoiceId: form.ttsVoiceId?.trim() || undefined,
    ttsInstructions: form.ttsInstructions?.trim() || undefined,
    ttsSpeed: form.ttsSpeed !== 1.0 ? form.ttsSpeed : undefined,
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

function validateVoiceRequest(request: VoiceStartRequest, models: VoiceModelCatalogue | null): string | null {
  if (!request.agentId) {
    return "Agent ID is required.";
  }

  if (!request.sttProvider) {
    return "STT provider is required.";
  }

  if (!request.ttsProvider) {
    return "TTS provider is required.";
  }

  // A provider whose voices come from the account's own library has no voice to fall back on.
  if (takesAccountVoices(models, request.ttsProvider) && !request.ttsVoiceId) {
    return `${voiceProviderLabel(request.ttsProvider)} TTS requires a Voice ID. Set one on this page before starting a call.`;
  }

  return null;
}

// ---------------------------------------------------------------------------
// VoicePage
// ---------------------------------------------------------------------------

export default function VoicePage() {
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const { settings: form, update } = useVoiceSettings();
  const voiceModels = useVoiceModels();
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

  const [transportState, setTransportState] = useState<"disconnected" | "connecting" | "connected">("disconnected");
  const [busy, setBusy] = useState(false);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [call, setCall] = useState<VoiceStartResponse | null>(null);
  const [callStatus, setCallStatus] = useState<VoiceCallStatusResponse | null>(null);
  const [botReady, setBotReady] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [currentUtterance, setCurrentUtterance] = useState<string>("");
  const [audioState, setAudioState] = useState<AudioState>({
    remoteAudioLevel: 0,
    connected: false,
  });

  const clientRef = useRef<WebSocketVoiceClient | null>(null);
  const clientGenerationRef = useRef<number | null>(null);
  const callRef = useRef<VoiceStartResponse | null>(null);
  const voiceBotUrlRef = useRef<string | null>(null);
  const callGenerationRef = useRef(0);
  const finalisingCallsRef = useRef(new WeakMap<object, Promise<void>>());
  const terminalStopRef = useRef<(message: string, guidance?: string) => void>();
  const terminalHandledGenerationRef = useRef<number | null>(null);

  const ensureClient = useCallback((generation: number) => {
    if (clientRef.current) {
      clientGenerationRef.current = generation;
      return clientRef.current;
    }

    const isCurrentClient = () => (
      clientRef.current === client &&
      clientGenerationRef.current === generation &&
      callGenerationRef.current === generation
    );

    const client = new WebSocketVoiceClient({
      onConnected: () => {
        if (!isCurrentClient()) return;
        setError(null);
        setTransportState("connected");
        setBotReady(true);
        setAudioState((s) => ({ ...s, connected: true }));
      },
      onDisconnected: () => {
        if (!isCurrentClient()) return;
        setTransportState("disconnected");
        setAudioState((s) => ({ ...s, connected: false, remoteAudioLevel: 0 }));
      },
      onError: (message, _code, details) => {
        if (!isCurrentClient()) return;
        if (details?.terminal) {
          terminalStopRef.current?.(message, details.guidance);
          return;
        }
        setError(formatVoiceError(message));
        setTransportState((s) => (s === "connecting" ? "disconnected" : s));
      },
      onRemoteAudioLevel: (level) => {
        if (!isCurrentClient()) return;
        setAudioState((s) => ({ ...s, remoteAudioLevel: level }));
      },
      onUserTranscript: (data) => {
        if (!isCurrentClient()) return;
        const text = data.text.trim();
        if (text) {
          setTranscript((current) => appendUserTranscript(current, text, data.final));
        }
      },
      onBotOutput: (data) => {
        if (!isCurrentClient()) return;
        const text = (data.text ?? "").trim();
        if (!text) return;
        if (data.aggregated_by === "word") {
          setTimeout(() => setCurrentUtterance(text), 200);
        } else {
          setTranscript((current) => appendBotTranscript(current, text));
        }
      },
      onBotStoppedSpeaking: () => {
        if (!isCurrentClient()) return;
        setCurrentUtterance("");
      },
    });

    clientRef.current = client;
    clientGenerationRef.current = generation;
    return client;
  }, []);

  const refreshStatus = useCallback(async () => {
    const activeCall = callRef.current;
    if (!activeCall?.callId) return;
    try {
      const [botStatus, sessionStatus] = await Promise.all([
        (voiceBotUrlRef.current ? getVoiceBotCall(gateway, activeCall.callId) : Promise.resolve(null)).catch(() => null),
        getPreparedVoiceSession(gateway, {
          sessionKey: activeCall.sessionKey,
          callId: activeCall.callId,
          instanceId: activeCall.instanceId,
        }).catch(() => null),
      ]);
      if (callRef.current === activeCall && (botStatus || sessionStatus)) {
        setCallStatus(botStatus ?? sessionStatus);
      }
    } catch {
      // Silently ignore poll failures (timeouts, transient network errors).
      // The next poll cycle will retry. Actual call errors surface through
      // the PipecatClient onError callback instead.
    }
  }, [gateway]);

  const endCallResources = useCallback((
    activeCall: VoiceStartResponse | null,
    voiceBotUrl: string | null,
  ): Promise<void> => {
    if (!activeCall) return Promise.resolve();
    const inFlight = finalisingCallsRef.current.get(activeCall);
    if (inFlight) return inFlight;

    const finalising = (async () => {
      const endings: Promise<unknown>[] = [];
      if (voiceBotUrl) {
        endings.push(endVoiceBotSession(gateway, {
          sessionId: activeCall.sessionId,
          sessionKey: activeCall.sessionKey,
          callId: activeCall.callId,
          instanceId: activeCall.instanceId,
        }));
      }
      if (activeCall.sessionKey || activeCall.callId) {
        endings.push(endPreparedVoiceSession(gateway, {
          sessionKey: activeCall.sessionKey,
          callId: activeCall.callId,
          instanceId: activeCall.instanceId,
        }));
      }
      await Promise.allSettled(endings);
    })().finally(() => {
      finalisingCallsRef.current.delete(activeCall);
    });
    finalisingCallsRef.current.set(activeCall, finalising);
    return finalising;
  }, [gateway]);

  const stopCall = useCallback(async () => {
    const generation = ++callGenerationRef.current;
    const activeCall = callRef.current;
    const activeVoiceBotUrl = voiceBotUrlRef.current;
    const client = clientRef.current;
    clientRef.current = null;
    clientGenerationRef.current = null;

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
      await endCallResources(activeCall, activeVoiceBotUrl);
    } finally {
      if (callGenerationRef.current === generation) {
        callRef.current = null;
        voiceBotUrlRef.current = null;
        setCall(null);
        setCallStatus(null);
        setCurrentUtterance("");
        setMuted(false);
        setBusy(false);
        setTransportState("disconnected");
        setAudioState({ remoteAudioLevel: 0, connected: false });
      }
    }
  }, [endCallResources]);

  terminalStopRef.current = (message, guidance) => {
    const generation = callGenerationRef.current;
    if (terminalHandledGenerationRef.current === generation) return;
    terminalHandledGenerationRef.current = generation;
    const formatted = formatVoiceError(message);
    setError(guidance ? `${formatted} ${guidance}` : formatted);
    void stopCall();
  };

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      callGenerationRef.current += 1;
      const client = clientRef.current;
      const activeCall = callRef.current;
      const activeVoiceBotUrl = voiceBotUrlRef.current;
      clientRef.current = null;
      clientGenerationRef.current = null;
      callRef.current = null;
      voiceBotUrlRef.current = null;
      if (client) {
        void client.disconnect();
      }
      if (activeCall) void endCallResources(activeCall, activeVoiceBotUrl);
    };
  }, [endCallResources]);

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
      setError("Connect to the runtime before starting a voice call.");
      return;
    }

    // Fast voice (OpenAI Realtime) is the agent's own setting: the runtime
    // decides it when it prepares the call, and the voice-bot reads it there.
    const requestData: VoiceStartRequest = {
      ...normaliseForm(form),
      deferPrime: true,
    };

    const validationError = validateVoiceRequest(requestData, voiceModels);
    if (validationError) {
      setError(validationError);
      return;
    }

    const generation = ++callGenerationRef.current;
    setBusy(true);
    setError(null);
    setBotReady(false);
    setTranscript([]);
    setCall(null);
    setCallStatus(null);

    let preparedCall: VoiceStartResponse | null = null;
    let startedCall: VoiceStartResponse | null = null;
    let vbUrl: string | null = null;
    let client: WebSocketVoiceClient | null = null;
    try {
      const preparedSession = await prepareVoiceSession(gateway, requestData);
      preparedCall = {
        sessionId: "",
        sessionKey: preparedSession.sessionKey,
        callId: preparedSession.callId,
        instanceId: preparedSession.instanceId,
      };
      assertVoiceGeneration(callGenerationRef.current, generation);
      callRef.current = preparedCall;
      vbUrl = preparedSession.voiceBotUrl ?? null;
      if (!vbUrl) throw new Error("Runtime did not return a voice-bot URL. Set VOICE_BOT_PUBLIC_URL on the runtime.");
      voiceBotUrlRef.current = vbUrl;

      // Prime the agent lane independently. The speech connection must not
      // wait for this hidden turn: caller turns naturally queue behind it.
      void primeVoiceSession(gateway, {
        sessionKey: preparedSession.sessionKey,
        callId: preparedSession.callId,
        instanceId: preparedSession.instanceId,
      }).catch((primeError) => {
        if (callGenerationRef.current !== generation) return;
        console.warn("[voice] agent prime failed after speech connection started", primeError);
      });

      // The runtime starts the call on the voice-bot: the page may not fetch
      // the voice-bot's own host (#903). It opens only the audio socket below.
      const startResponse = await startPreparedVoiceBotSession(gateway, {
        sessionKey: preparedSession.sessionKey,
        callId: preparedSession.callId,
        instanceId: preparedSession.instanceId,
      });
      startedCall = {
        ...startResponse,
        instanceId: startResponse.instanceId ?? preparedCall.instanceId,
      };
      assertVoiceGeneration(callGenerationRef.current, generation);

      setCall(startedCall);
      callRef.current = startedCall;

      setTransportState("connecting");
      const wsUrl = startedCall.wsUrl;
      if (!wsUrl) throw new Error("No WebSocket URL in start response");
      client = ensureClient(generation);
      await client.connect(buildVoiceBotWsUrl(vbUrl, wsUrl));
      assertVoiceGeneration(callGenerationRef.current, generation);
      if (clientRef.current !== client) throw new VoiceStartCancelledError();
      await refreshStatus();
      assertVoiceGeneration(callGenerationRef.current, generation);
    } catch (startError) {
      await endCallResources(startedCall ?? preparedCall, vbUrl);
      if (client && clientRef.current === client) {
        clientRef.current = null;
        clientGenerationRef.current = null;
        try {
          await client.disconnect();
        } catch {
          // Best-effort local transport cleanup.
        }
      }

      if (
        startError instanceof VoiceStartCancelledError ||
        callGenerationRef.current !== generation
      ) {
        return;
      }

      setError(startError instanceof Error ? startError.message : String(startError));
      if (callRef.current === startedCall || callRef.current === preparedCall) {
        callRef.current = null;
      }
      if (voiceBotUrlRef.current === vbUrl) voiceBotUrlRef.current = null;
      setCall(null);
      setCallStatus(null);
    } finally {
      if (callGenerationRef.current === generation) setBusy(false);
    }
  }, [endCallResources, ensureClient, form, gateway, ready, refreshStatus, voiceModels]);

  const toggleMute = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    const nextMuted = !muted;
    client.enableMic(!nextMuted);
    setMuted(nextMuted);
  }, [muted]);

  const isConnected = transportState === "connected";
  const remoteAudioPercent = Math.max(0, Math.min(100, Math.round(audioState.remoteAudioLevel * 100)));

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="flex min-h-full w-full flex-col gap-6 p-6 pb-10">
        {/* PageHeader rather than a copy of its markup: the copy had no wrap,
            so the badges could squeeze the title the way they did on Memories. */}
        <PageHeader
          icon={Mic}
          title="Voice Test"
          description="Use the saved voice settings below to run a real microphone test against an existing agent."
          actions={(
            <>
              <Badge variant={isConnected ? "default" : "secondary"}>{transportState}</Badge>
              {botReady ? <Badge variant="outline">bot ready</Badge> : null}
              {!ready ? <Badge variant="destructive">runtime required</Badge> : null}
            </>
          )}
        />

        <div className="grid gap-6 xl:grid-cols-[380px_minmax(0,1fr)]">
          <Card className="h-fit">
            <CardHeader>
              <CardTitle>Call Setup</CardTitle>
              <CardDescription>
                This page uses runtime voice session APIs and the WebSocket voice client.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4 text-sm text-muted-foreground">
                <div className="font-semibold text-foreground">Saved voice defaults</div>
                <p className="mt-1">
                  Edit the call profile below. The installation&apos;s voice models and voice health are in{" "}
                  <Link to="/admin/voice" className="font-medium text-primary hover:underline">
                    Admin &rarr; Voice Models
                  </Link>.
                </p>
              </div>

              {!credentialsLoading && credentials.length === 0 && ready ? (
                <VoiceCredentialSetup
                  api={voiceCredentialsApi}
                  onSaved={async () => { await refreshCredentials(); }}
                />
              ) : null}

              <VoiceConfigurationForm
                value={form}
                onChange={update}
              />

              <Separator />

              <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-3 text-xs text-muted-foreground space-y-0.5">
                <div>Runtime status: {gatewayStatus}</div>
                <div>Voice transport: {voiceBotUrlRef.current ?? "not set"}</div>
                <div>Stored credentials: {credentialsLoading ? "loading..." : credentials.length}</div>
              </div>

              {credentialsError ? (
                <Notice tone="danger" accent>
                  <NoticeText>{credentialsError}</NoticeText>
                </Notice>
              ) : null}

              {error ? (
                <Notice tone="danger" accent>
                  <NoticeTitle>Call error</NoticeTitle>
                  <NoticeText>{error}</NoticeText>
                </Notice>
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
              <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4">
                <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Activity className="h-4 w-4 text-brand-icon" />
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
                    <dt className="text-muted-foreground">Remote audio level</dt>
                    <dd className="font-medium text-foreground">{remoteAudioPercent}%</dd>
                  </div>
                </dl>
              </div>

              <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4">
                <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Headphones className="h-4 w-4 text-brand-icon" />
                  Voice session
                </div>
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
              <CardDescription>Remote audio activity from the voice server.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-3 rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4">
                <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Volume2 className="h-4 w-4 text-brand-icon" />
                  Remote audio activity
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Level</span>
                    <span className="tabular-nums font-medium text-foreground">{remoteAudioPercent}%</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                      style={{ width: `${remoteAudioPercent}%` }}
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  Audio output plays via the default system speaker.
                </p>
              </div>
            </CardContent>
          </Card>

            <Card>
            <CardHeader>
              <CardTitle>Transcript</CardTitle>
              <CardDescription>Best-effort transcript events from the voice pipeline.</CardDescription>
              {currentUtterance ? (
                <div className="mt-2 rounded-lg bg-[color-mix(in_srgb,hsl(var(--primary))_7%,hsl(var(--card)))] px-3 py-2 text-sm text-foreground">
                  {currentUtterance}
                </div>
              ) : null}
            </CardHeader>
            <CardContent>
              <div className="max-h-[420px] space-y-3 overflow-y-auto rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4">
                {transcript.length === 0 ? (
                  <div className="flex flex-col items-center justify-center text-center py-10">
                    <div className="w-12 h-12 rounded-lg bg-sidebar-accent flex items-center justify-center mb-3">
                      <MessageSquare className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
                    </div>
                    <p className="text-sm font-medium text-foreground">No transcript yet</p>
                    <p className="text-xs text-muted-foreground mt-1 max-w-sm">
                      Start a call and any speech detected by the voice pipeline will stream here.
                    </p>
                  </div>
                ) : transcript.map((entry, index) => (
                  <div
                    key={`${entry.source}-${index}-${entry.text}`}
                    className={`rounded-lg px-3 py-2 text-sm ${
                      entry.source === "user"
                        ? "bg-[color-mix(in_srgb,hsl(var(--muted))_40%,hsl(var(--card)))]"
                        : "bg-[color-mix(in_srgb,hsl(var(--primary))_7%,hsl(var(--card)))]"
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
              <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4">
                <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Bug className="h-4 w-4 text-brand-icon" />
                  Call phases
                </div>
                <div className="max-h-[240px] space-y-2 overflow-y-auto">
                  {(callStatus?.events?.length ?? 0) === 0 ? (
                    <p className="text-sm text-muted-foreground text-center py-6">No server-side call events yet.</p>
                  ) : callStatus?.events?.map((event, index) => (
                    <div
                      key={`${event.timestamp}-${event.phase}-${index}`}
                      className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_20%,hsl(var(--card)))] px-3 py-2 text-sm"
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
              <pre className="overflow-x-auto rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4 text-xs text-foreground">
                {JSON.stringify(call, null, 2)}
              </pre>
              <pre className="overflow-x-auto rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4 text-xs text-foreground">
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
