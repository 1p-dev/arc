import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PageHeader from "@/components/PageHeader";
import { Activity, Bug, Headphones, KeyRound, Loader2, MessageSquare, Mic, MicOff, Phone, PhoneOff, RefreshCw, Volume2 } from "lucide-react";
import { WebSocketVoiceClient } from "@/components/voice/wsClient";
import { Link } from "react-router-dom";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { useVoiceSettings, type VoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { createVaultApi, type VaultRef } from "@/gateway/vaultApi";
import {
  endPreparedVoiceSession,
  getPreparedVoiceSession,
  prepareVoiceSession,
  primeVoiceSession,
} from "@/gateway/voiceGatewayApi";
import { useVoiceCredentials } from "@/hooks/useVoiceCredentials";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { endVoiceBotSession, getVoiceBotCall, startPreparedVoiceBotSession, buildVoiceBotWsUrl } from "@/gateway/voiceBotApi";
import { type VoiceCallStatusResponse, type VoiceStartRequest, type VoiceStartResponse } from "@/gateway/voiceApi";
import { Input } from "@/components/ui/input";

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
    return `${message} Update Settings -> Voice with a voice ID that exists in your ElevenLabs account.`;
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
// VoiceCredentialSetup -- shown when no credentials are stored yet.
// ---------------------------------------------------------------------------

function VoiceCredentialSetup({
  onSaved,
  api,
}: {
  onSaved: () => Promise<void>;
  api: { upsertCredential: (req: { provider: string; credentialRef: VaultRef }) => Promise<unknown> };
}) {
  const gateway = useGateway();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const vault = useMemo(
    () => projectId ? createVaultApi(gateway, { projectId }) : null,
    [gateway, projectId],
  );
  const [provider, setProvider] = useState<"elevenlabs" | "openai">("elevenlabs");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave() {
    if (projectGuard.disabled || !vault) return;
    const key = apiKey.trim();
    if (!key) {
      setError("Paste your API key first.");
      return;
    }
    setSaving(true);
    setError(null);
    let capturedRef: VaultRef | undefined;
    try {
      const captured = await vault.create(
        {
          kind: "api-key",
          title: `${provider === "elevenlabs" ? "ElevenLabs" : "OpenAI"} voice credential`,
          description: `Credential used for shared ${provider} voice requests.`,
          tags: ["voice", provider, "shared"],
          aliases: [`voice:${provider}:default`, provider, `${provider} voice`],
          provenance: {
            sourceType: "voice-ui-capture",
            sourceId: `voice-credential:voice:${provider}:default`,
            sourceName: `voice:${provider}:default`,
            provider,
            accountHint: "default",
            consumers: [`voice:${provider}`],
          },
        },
        key,
      );
      capturedRef = captured.item.ref;
      setApiKey("");
      await api.upsertCredential({ provider, credentialRef: capturedRef });
      await onSaved();
    } catch (saveError) {
      if (capturedRef) await vault.delete(capturedRef).catch(() => {});
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] p-4">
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

      <div className="space-y-2.5">
        <div className="flex items-center gap-2">
          <Select value={provider} onValueChange={(v: "elevenlabs" | "openai") => setProvider(v)}>
            <SelectTrigger disabled={projectGuard.disabled} className="w-[130px] rounded-xl shrink-0">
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
            disabled={projectGuard.disabled}
            className="flex-1 min-w-0 rounded-xl"
          />
        </div>

        <ProjectActionGuardTooltip reason={projectGuard.reason}>
          <Button
            onClick={() => void handleSave()}
            disabled={saving || projectGuard.disabled}
            size="sm"
            className="rounded-full"
          >
            {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <KeyRound className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />}
            Save
          </Button>
        </ProjectActionGuardTooltip>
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
        (voiceBotUrlRef.current ? getVoiceBotCall(voiceBotUrlRef.current, activeCall.callId) : Promise.resolve(null)).catch(() => null),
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
        endings.push(endVoiceBotSession(voiceBotUrl, {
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
      setError("Connect to the gateway before starting a voice call.");
      return;
    }

    const requestData: VoiceStartRequest & { realtimeMode?: boolean; realtimeVoice?: string } = {
      ...normaliseForm(form),
      deferPrime: true,
      // The unified Realtime path owns both speech directions, so it is valid
      // only when STT and TTS are both configured for OpenAI.
      realtimeMode: form.sttProvider === "openai" && form.ttsProvider === "openai",
      realtimeVoice: form.ttsVoiceId || undefined,
    };

    const validationError = validateVoiceRequest(requestData);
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
      if (!vbUrl) throw new Error("Gateway did not return a voice-bot URL. Set VOICE_BOT_PUBLIC_URL on the gateway.");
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

      const preparedPayload: Record<string, unknown> = {
        ...(preparedSession.session ?? {}),
      };
      if (requestData.realtimeMode) preparedPayload.realtimeMode = true;
      if (requestData.realtimeVoice) preparedPayload.realtimeVoice = requestData.realtimeVoice;
      if (preparedSession.gatewayId) preparedPayload.gatewayId = preparedSession.gatewayId;
      if (preparedSession.voiceToken) preparedPayload.voiceToken = preparedSession.voiceToken;
      if (preparedSession.voiceExpires) preparedPayload.voiceExpires = preparedSession.voiceExpires;
      const startResponse = await startPreparedVoiceBotSession(vbUrl, {
        preparedSession: true,
        body: preparedPayload,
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
  }, [endCallResources, ensureClient, form, gateway, ready, refreshStatus]);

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
              {!ready ? <Badge variant="destructive">gateway required</Badge> : null}
            </>
          )}
        />

        <div className="grid gap-6 xl:grid-cols-[380px_minmax(0,1fr)]">
          <Card className="h-fit">
            <CardHeader>
              <CardTitle>Call Setup</CardTitle>
              <CardDescription>
                This page uses gateway voice session APIs and the WebSocket voice client.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="rounded-lg border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
                <div className="font-semibold text-foreground">Saved voice defaults</div>
                <p className="mt-1">
                  Edit the call profile below or manage credentials in{" "}
                  <Link to="/admin/voice" className="font-medium text-primary hover:underline">
                    Admin &rarr; Voice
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

              <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground space-y-0.5">
                <div>Gateway status: {gatewayStatus}</div>
                <div>Voice transport: {voiceBotUrlRef.current ?? "not set"}</div>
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
              <div className="rounded-lg border border-border bg-muted/30 p-4">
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

              <div className="rounded-lg border border-border bg-muted/30 p-4">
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
              <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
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
                <div className="mt-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-foreground">
                  {currentUtterance}
                </div>
              ) : null}
            </CardHeader>
            <CardContent>
              <div className="max-h-[420px] space-y-3 overflow-y-auto rounded-lg border border-border bg-muted/30 p-4">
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
              <div className="rounded-lg border border-border bg-muted/30 p-4">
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
              <pre className="overflow-x-auto rounded-lg border border-border bg-muted/30 p-4 text-xs text-foreground">
                {JSON.stringify(call, null, 2)}
              </pre>
              <pre className="overflow-x-auto rounded-lg border border-border bg-muted/30 p-4 text-xs text-foreground">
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
