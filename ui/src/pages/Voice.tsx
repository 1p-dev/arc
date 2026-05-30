import { useCallback, useEffect, useRef, useState } from "react";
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
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { endPreparedVoiceSession, getPreparedVoiceSession, prepareVoiceSession } from "@/gateway/voiceGatewayApi";
import { useVoiceCredentials } from "@/hooks/useVoiceCredentials";
import { endVoiceBotSession, getVoiceBotCall, startPreparedVoiceBotSession, buildVoiceBotWsUrl } from "@/gateway/voiceBotApi";
import { type VoiceCallStatusResponse, type VoiceStartRequest, type VoiceStartResponse } from "@/gateway/voiceApi";
import { Input } from "@/components/ui/input";
import { useAgentList } from "@/monitors/hooks";

type TranscriptEntry = {
  source: "user" | "bot";
  text: string;
  final: boolean;
};

type AudioState = {
  remoteAudioLevel: number;
  connected: boolean;
};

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
            <SelectTrigger className="w-[130px] rounded-xl shrink-0">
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
            className="flex-1 min-w-0 rounded-xl"
          />
        </div>

        <Button
          onClick={() => void handleSave()}
          disabled={saving}
          size="sm"
          className="rounded-full"
        >
          {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <KeyRound className="mr-1.5 h-3.5 w-3.5" />}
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
  const callRef = useRef<VoiceStartResponse | null>(null);
  const voiceBotUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!form.agentId.trim() && agents.length > 0) {
      update({ agentId: agents[0].id });
    }
  }, [agents, form.agentId, update]);

  const ensureClient = useCallback(() => {
    if (clientRef.current) return clientRef.current;

    const client = new WebSocketVoiceClient({
      onConnected: () => {
        setError(null);
        setTransportState("connected");
        setBotReady(true);
        setAudioState((s) => ({ ...s, connected: true }));
      },
      onDisconnected: () => {
        setTransportState("disconnected");
        setAudioState((s) => ({ ...s, connected: false, remoteAudioLevel: 0 }));
      },
      onError: (message) => {
        setError(formatVoiceError(message));
        setTransportState((s) => (s === "connecting" ? "disconnected" : s));
      },
      onRemoteAudioLevel: (level) => {
        setAudioState((s) => ({ ...s, remoteAudioLevel: level }));
      },
      onUserTranscript: (data) => {
        const text = data.text.trim();
        if (text) {
          setTranscript((current) => appendUserTranscript(current, text, true));
        }
      },
      onBotOutput: (data) => {
        const text = (data.text ?? "").trim();
        if (!text) return;
        if (data.aggregated_by === "word") {
          setTimeout(() => setCurrentUtterance(text), 200);
        } else {
          setTranscript((current) => appendBotTranscript(current, text));
        }
      },
      onBotStoppedSpeaking: () => {
        setCurrentUtterance("");
      },
    });

    clientRef.current = client;
    return client;
  }, []);

  const refreshStatus = useCallback(async () => {
    if (!callRef.current?.callId) return;
    try {
      const [botStatus, sessionStatus] = await Promise.all([
        (voiceBotUrlRef.current ? getVoiceBotCall(voiceBotUrlRef.current, callRef.current.callId) : Promise.resolve(null)).catch(() => null),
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
      if (activeCall && voiceBotUrlRef.current) {
        await endVoiceBotSession(voiceBotUrlRef.current, {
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
      setCall(null);
      setCallStatus(null);
      setCurrentUtterance("");
      setMuted(false);
      setBusy(false);
      setTransportState("disconnected");
      setAudioState({ remoteAudioLevel: 0, connected: false });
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
    const requestData: VoiceStartRequest & { realtimeMode?: boolean; realtimeVoice?: string } = {
      ...normaliseForm(form),
      // ChatGPT-voice path: use OpenAI's unified Realtime audio model whenever
      // the user has OpenAI configured. ~250ms RTT vs ~2-7s for the chained
      // STT→LLM→TTS pipeline.
      realtimeMode: form.sttProvider === "openai" || form.ttsProvider === "openai",
      realtimeVoice: form.ttsVoiceId || undefined,
    };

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
      const vbUrl = preparedSession.voiceBotUrl;
      if (!vbUrl) throw new Error("Gateway did not return a voice-bot URL. Set VOICE_BOT_PUBLIC_URL on the gateway.");
      voiceBotUrlRef.current = vbUrl;

      const preparedPayload: Record<string, unknown> = {
        ...(preparedSession.session ?? {}),
        ...(preparedSession.runtime ?? {}),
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

      setCall(startResponse);
      callRef.current = startResponse;

      setTransportState("connecting");
      const wsUrl = startResponse.wsUrl;
      if (!wsUrl) throw new Error("No WebSocket URL in start response");
      await client.connect(buildVoiceBotWsUrl(vbUrl, wsUrl));
      await refreshStatus();
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
      if (callRef.current && voiceBotUrlRef.current) {
        try {
          await endVoiceBotSession(voiceBotUrlRef.current, {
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

  const isConnected = transportState === "connected";
  const remoteAudioPercent = Math.max(0, Math.min(100, Math.round(audioState.remoteAudioLevel * 100)));

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="flex min-h-full w-full flex-col gap-6 p-6 pb-10">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-sidebar-accent flex items-center justify-center shrink-0">
              <Mic className="w-5 h-5 text-brand-icon" strokeWidth={2} />
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="text-2xl font-semibold leading-tight">Voice Test</h1>
              <p className="text-sm text-muted-foreground mt-1">
                Use the saved voice settings below to run a real microphone test against an existing agent.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 md:mt-1.5">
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
                This page uses gateway voice session APIs and the WebSocket voice client.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="rounded-lg border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
                <div className="font-semibold text-foreground">Saved voice defaults</div>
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
                  onSaved={async () => { await refreshCredentials(); }}
                />
              ) : null}

              <VoiceConfigurationForm
                value={form}
                onChange={update}
                agents={agents}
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
