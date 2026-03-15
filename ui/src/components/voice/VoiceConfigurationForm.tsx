import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import type { VoiceSettings } from "@/contexts/VoiceSettingsContext";

type AgentOption = {
  id: string;
  name?: string;
};

type VoiceConfigurationFormProps = {
  value: VoiceSettings;
  onChange: (patch: Partial<VoiceSettings>) => void;
  agents: AgentOption[];
};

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

export function VoiceConfigurationForm({
  value,
  onChange,
  agents,
}: VoiceConfigurationFormProps) {
  const agentOptions = value.agentId && !agents.some((agent) => agent.id === value.agentId)
    ? [{ id: value.agentId, name: value.agentId }, ...agents]
    : agents;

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

      <Separator />

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-4">
          <div>
            <h2 className="text-sm font-medium text-foreground">Speech to text</h2>
            <p className="text-xs text-muted-foreground">Provider and model for transcription.</p>
          </div>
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
        </div>

        <div className="space-y-4">
          <div>
            <h2 className="text-sm font-medium text-foreground">Text to speech</h2>
            <p className="text-xs text-muted-foreground">Provider and model. Voice is set per-agent.</p>
          </div>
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
            <Label htmlFor="tts-instructions">Speaking instructions</Label>
            <Textarea
              id="tts-instructions"
              value={value.ttsInstructions}
              onChange={(event) => onChange({ ttsInstructions: event.target.value })}
              placeholder="Optional provider-specific speaking instructions"
              rows={2}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
