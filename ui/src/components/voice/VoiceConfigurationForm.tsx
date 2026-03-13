import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import type { VoiceSettings } from "@/contexts/VoiceSettingsContext";
import type { VoiceCredentialRecord, VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";

type AgentOption = {
  id: string;
  name?: string;
};

type VoiceConfigurationFormProps = {
  value: VoiceSettings;
  onChange: (patch: Partial<VoiceSettings>) => void;
  agents: AgentOption[];
  credentials: VoiceCredentialRecord[];
  loadProviderVoices?: (request: { provider: string; credentialId: string }) => Promise<VoiceProviderVoiceRecord[]>;
};

const NONE_VALUE = "__none__";
const STT_PROVIDERS = [
  { value: "elevenlabs", label: "ElevenLabs" },
  { value: "openai", label: "OpenAI" },
] as const;
const TTS_PROVIDERS = [
  { value: "elevenlabs", label: "ElevenLabs" },
  { value: "openai", label: "OpenAI" },
] as const;
const STT_MODEL_HINTS: Record<string, string> = {
  elevenlabs: "scribe_v2_realtime",
  openai: "gpt-4o-mini-transcribe",
};
const TTS_MODEL_HINTS: Record<string, string> = {
  elevenlabs: "eleven_flash_v2_5",
  openai: "gpt-4o-mini-tts",
};

function filterCredentials(
  credentials: VoiceCredentialRecord[],
  provider: string,
  usage: "stt" | "tts",
): VoiceCredentialRecord[] {
  return credentials.filter((credential) =>
    credential.provider === provider && (!credential.kind || credential.kind === "shared" || credential.kind === usage),
  );
}

function credentialLabel(credential: VoiceCredentialRecord): string {
  const kind = credential.kind && credential.kind !== "shared" ? ` (${credential.kind.toUpperCase()})` : "";
  return `${credential.credentialId}${kind} · ${credential.preview}`;
}

export function VoiceConfigurationForm({
  value,
  onChange,
  agents,
  credentials,
  loadProviderVoices,
}: VoiceConfigurationFormProps) {
  const [providerVoices, setProviderVoices] = useState<VoiceProviderVoiceRecord[]>([]);
  const [providerVoicesLoading, setProviderVoicesLoading] = useState(false);
  const [providerVoicesError, setProviderVoicesError] = useState<string | null>(null);
  const sttCredentials = filterCredentials(credentials, value.sttProvider, "stt");
  const ttsCredentials = filterCredentials(credentials, value.ttsProvider, "tts");
  const agentOptions = value.agentId && !agents.some((agent) => agent.id === value.agentId)
    ? [{ id: value.agentId, name: value.agentId }, ...agents]
    : agents;
  const selectedProviderVoice = useMemo(
    () => providerVoices.find((voice) => voice.voiceId === value.ttsVoiceId),
    [providerVoices, value.ttsVoiceId],
  );

  const refreshProviderVoices = useCallback(async () => {
    if (!loadProviderVoices || value.ttsProvider !== "elevenlabs" || !value.ttsCredentialId) {
      setProviderVoices([]);
      setProviderVoicesError(null);
      return;
    }

    setProviderVoicesLoading(true);
    try {
      const voices = await loadProviderVoices({
        provider: value.ttsProvider,
        credentialId: value.ttsCredentialId,
      });
      setProviderVoices(voices);
      setProviderVoicesError(null);
    } catch (error) {
      setProviderVoices([]);
      setProviderVoicesError(error instanceof Error ? error.message : String(error));
    } finally {
      setProviderVoicesLoading(false);
    }
  }, [loadProviderVoices, value.ttsCredentialId, value.ttsProvider]);

  useEffect(() => {
    void refreshProviderVoices();
  }, [refreshProviderVoices]);

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <Label htmlFor="voice-agent">Agent</Label>
        {agentOptions.length > 0 ? (
          <Select value={value.agentId} onValueChange={(agentId) => onChange({ agentId })}>
            <SelectTrigger id="voice-agent">
              <SelectValue placeholder="Select an agent" />
            </SelectTrigger>
            <SelectContent>
              {agentOptions.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.name || agent.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            id="voice-agent"
            value={value.agentId}
            onChange={(event) => onChange({ agentId: event.target.value })}
            placeholder="main"
          />
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="voice-model-provider">Voice model provider</Label>
          <Input
            id="voice-model-provider"
            value={value.voiceModelProvider}
            onChange={(event) => onChange({ voiceModelProvider: event.target.value })}
            placeholder="openai-compatible"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="voice-model">Voice model override</Label>
          <Input
            id="voice-model"
            value={value.voiceModel}
            onChange={(event) => onChange({ voiceModel: event.target.value })}
            placeholder="agent-specific voice model"
          />
        </div>
      </div>

      <Separator />

      <div className="space-y-4">
        <div>
          <h2 className="text-sm font-medium text-foreground">Speech to text</h2>
          <p className="text-xs text-muted-foreground">Choose a provider, model, language, and stored credential.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="stt-provider">Provider</Label>
            <Select value={value.sttProvider} onValueChange={(sttProvider) => onChange({ sttProvider })}>
              <SelectTrigger id="stt-provider">
                <SelectValue placeholder="Select STT provider" />
              </SelectTrigger>
              <SelectContent>
                {STT_PROVIDERS.map((provider) => (
                  <SelectItem key={provider.value} value={provider.value}>
                    {provider.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="stt-model">Model</Label>
            <Input
              id="stt-model"
              value={value.sttModel}
              onChange={(event) => onChange({ sttModel: event.target.value })}
              placeholder={STT_MODEL_HINTS[value.sttProvider] ?? "Provider model"}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="stt-language">Language</Label>
            <Input
              id="stt-language"
              value={value.sttLanguage}
              onChange={(event) => onChange({ sttLanguage: event.target.value })}
              placeholder="en"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="stt-credential">Credential</Label>
            <Select
              value={value.sttCredentialId || NONE_VALUE}
              onValueChange={(nextValue) => onChange({ sttCredentialId: nextValue === NONE_VALUE ? "" : nextValue })}
            >
              <SelectTrigger id="stt-credential">
                <SelectValue placeholder="Automatic / provider default" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_VALUE}>Automatic / provider default</SelectItem>
                {sttCredentials.map((credential) => (
                  <SelectItem key={credential.credentialId} value={credential.credentialId}>
                    {credentialLabel(credential)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      <Separator />

      <div className="space-y-4">
        <div>
          <h2 className="text-sm font-medium text-foreground">Text to speech</h2>
          <p className="text-xs text-muted-foreground">Separate model, voice, and credential selection.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="tts-provider">Provider</Label>
            <Select value={value.ttsProvider} onValueChange={(ttsProvider) => onChange({ ttsProvider })}>
              <SelectTrigger id="tts-provider">
                <SelectValue placeholder="Select TTS provider" />
              </SelectTrigger>
              <SelectContent>
                {TTS_PROVIDERS.map((provider) => (
                  <SelectItem key={provider.value} value={provider.value}>
                    {provider.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="tts-model">Model</Label>
            <Input
              id="tts-model"
              value={value.ttsModel}
              onChange={(event) => onChange({ ttsModel: event.target.value })}
              placeholder={TTS_MODEL_HINTS[value.ttsProvider] ?? "Provider model"}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="tts-voice">Voice ID</Label>
            <Input
              id="tts-voice"
              value={value.ttsVoiceId}
              onChange={(event) => onChange({ ttsVoiceId: event.target.value })}
              placeholder="Voice id or provider voice name"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="tts-credential">Credential</Label>
            <Select
              value={value.ttsCredentialId || NONE_VALUE}
              onValueChange={(nextValue) => onChange({ ttsCredentialId: nextValue === NONE_VALUE ? "" : nextValue })}
            >
              <SelectTrigger id="tts-credential">
                <SelectValue placeholder="Automatic / provider default" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_VALUE}>Automatic / provider default</SelectItem>
                {ttsCredentials.map((credential) => (
                  <SelectItem key={credential.credentialId} value={credential.credentialId}>
                    {credentialLabel(credential)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        {value.ttsProvider === "elevenlabs" ? (
          <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-foreground">ElevenLabs voices</div>
                <p className="text-xs text-muted-foreground">
                  Load voices from the selected backend credential and pick one instead of pasting IDs manually.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void refreshProviderVoices()}
                disabled={!loadProviderVoices || !value.ttsCredentialId || providerVoicesLoading}
              >
                {providerVoicesLoading ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="mr-2 h-4 w-4" />
                )}
                Refresh voices
              </Button>
            </div>

            {!value.ttsCredentialId ? (
              <div className="text-xs text-muted-foreground">
                Select a TTS credential first to load ElevenLabs voices.
              </div>
            ) : providerVoicesError ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                {providerVoicesError}
              </div>
            ) : providerVoices.length === 0 ? (
              <div className="text-xs text-muted-foreground">
                {providerVoicesLoading ? "Loading voices..." : "No provider voices loaded yet."}
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                <div className="space-y-2">
                  <Label htmlFor="tts-provider-voice">Saved account voice</Label>
                  <Select value={value.ttsVoiceId || NONE_VALUE} onValueChange={(nextValue) => onChange({ ttsVoiceId: nextValue === NONE_VALUE ? "" : nextValue })}>
                    <SelectTrigger id="tts-provider-voice">
                      <SelectValue placeholder="Select an ElevenLabs voice" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE_VALUE}>Keep manual voice ID</SelectItem>
                      {providerVoices.map((voice) => (
                        <SelectItem key={voice.voiceId} value={voice.voiceId}>
                          {voice.name}{voice.category ? ` (${voice.category})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {selectedProviderVoice ? (
                  <div className="text-xs text-muted-foreground">
                    Using <span className="font-medium text-foreground">{selectedProviderVoice.name}</span>
                    {selectedProviderVoice.category ? ` (${selectedProviderVoice.category})` : ""}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ) : null}
        <div className="space-y-2">
          <Label htmlFor="tts-instructions">TTS instructions</Label>
          <Textarea
            id="tts-instructions"
            value={value.ttsInstructions}
            onChange={(event) => onChange({ ttsInstructions: event.target.value })}
            placeholder="Optional provider-specific speaking instructions"
            rows={3}
          />
        </div>
      </div>
    </div>
  );
}
