import { useState, useMemo } from "react";
import { ChevronDown } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { useConnectedModels } from "@/monitors/hooks";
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
  const { models, providers } = useConnectedModels();
  const [showModelPicker, setShowModelPicker] = useState(false);

  const agentOptions = value.agentId && !agents.some((agent) => agent.id === value.agentId)
    ? [{ id: value.agentId, name: value.agentId }, ...agents]
    : agents;

  // Combine provider/model for the picker's currentModel prop
  const currentModelId = value.voiceModelProvider && value.voiceModel
    ? `${value.voiceModelProvider}/${value.voiceModel}`
    : undefined;

  // Resolve display label from connected models list
  const selectedModel = useMemo(() => {
    if (!currentModelId) return null;
    return models.find(
      (m) => `${m.provider}/${m.id}` === currentModelId || m.id === value.voiceModel,
    );
  }, [currentModelId, models, value.voiceModel]);

  const modelLabel = selectedModel?.name
    ?? (value.voiceModel ? value.voiceModel.split("/").pop() : "Select model");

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

      <div className="space-y-3">
        <div>
          <h2 className="text-sm font-medium text-foreground">Voice LLM</h2>
          <p className="text-xs text-muted-foreground">Model used by the agent during voice calls. Smaller, faster models reduce latency.</p>
        </div>
        <button
          type="button"
          onClick={() => setShowModelPicker(true)}
          className="flex items-center gap-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm hover:bg-accent transition-colors"
        >
          <span className="flex-1 text-left truncate">
            {modelLabel}
          </span>
          <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
        </button>
        {showModelPicker && (
          <ModelPickerModal
            models={models}
            connectedProviders={providers}
            currentModel={currentModelId}
            onSelect={(modelId) => {
              const slashIdx = modelId.indexOf("/");
              if (slashIdx >= 0) {
                onChange({
                  voiceModelProvider: modelId.slice(0, slashIdx),
                  voiceModel: modelId.slice(slashIdx + 1),
                });
              } else {
                onChange({ voiceModel: modelId });
              }
              setShowModelPicker(false);
            }}
            onClose={() => setShowModelPicker(false)}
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
          <div className="space-y-2">
            <Label htmlFor="tts-speed">Speed ({(Math.round((value.ttsSpeed ?? 1.0) * 20) / 20).toFixed(2)}x)</Label>
            <input
              id="tts-speed"
              type="range"
              min={0.7}
              max={1.2}
              step={0.05}
              value={value.ttsSpeed ?? 1.0}
              onChange={(event) => onChange({ ttsSpeed: Math.round(parseFloat(event.target.value) * 20) / 20 })}
              className="w-full accent-primary"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0.7x slow</span>
              <span>1.0x</span>
              <span>1.2x fast</span>
            </div>
            <p className="text-[10px] text-muted-foreground">ElevenLabs range: 0.7 -- 1.2</p>
          </div>
        </div>
      </div>
    </div>
  );
}
