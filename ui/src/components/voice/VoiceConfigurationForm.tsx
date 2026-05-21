import { useState, useMemo } from "react";
import { Bot, BrainCircuit, ChevronDown, Mic, Settings2, Volume2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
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
type ModelOption = { value: string; label: string; description: string };

const STT_MODELS: Record<string, ModelOption[]> = {
  elevenlabs: [
    { value: "scribe_v2_realtime", label: "Scribe v2 Realtime", description: "Streaming transcription · lowest latency" },
    { value: "scribe_v1", label: "Scribe v1", description: "Standard accuracy · batch" },
  ],
  openai: [
    // Realtime models are the only ones that work against
    // wss://api.openai.com/v1/realtime — the voice-bot's STT path. The
    // batch-transcribe ones below are kept for reference / future
    // non-realtime use but cannot serve the live mic stream.
    { value: "gpt-4o-mini-realtime-preview", label: "GPT-4o mini Realtime", description: "Realtime websocket · low latency · recommended" },
    { value: "gpt-4o-realtime-preview", label: "GPT-4o Realtime", description: "Realtime websocket · highest accuracy" },
    { value: "gpt-4o-mini-transcribe", label: "GPT-4o mini Transcribe (batch only)", description: "Batch · NOT compatible with realtime" },
    { value: "gpt-4o-transcribe", label: "GPT-4o Transcribe (batch only)", description: "Batch · NOT compatible with realtime" },
    { value: "whisper-1", label: "Whisper v1 (batch only)", description: "Batch · NOT compatible with realtime" },
  ],
};

const TTS_MODELS: Record<string, ModelOption[]> = {
  elevenlabs: [
    { value: "eleven_flash_v2_5", label: "Flash v2.5", description: "Lowest latency · sub-100ms first audio" },
    { value: "eleven_turbo_v2_5", label: "Turbo v2.5", description: "Balanced · ~250ms latency" },
    { value: "eleven_multilingual_v2", label: "Multilingual v2", description: "Best quality · non-English voices" },
  ],
  openai: [
    { value: "gpt-4o-mini-tts", label: "GPT-4o mini TTS", description: "Fast · natural voices" },
    { value: "tts-1", label: "TTS v1", description: "Classic · fast" },
    { value: "tts-1-hd", label: "TTS v1 HD", description: "Higher fidelity · slower" },
  ],
};

function ModelSelectItem({ option }: { option: ModelOption }) {
  return (
    <div className="flex flex-col py-0.5 pr-2">
      <span className="text-sm font-semibold text-foreground leading-tight">{option.label}</span>
      <span className="text-[11px] text-muted-foreground leading-tight mt-0.5">{option.description}</span>
    </div>
  );
}

function SectionHeader({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof Bot;
  title: string;
  description?: string;
}) {
  return (
    <div className="flex items-start gap-2.5">
      <div className="w-8 h-8 rounded-xl bg-sidebar-accent flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4 text-brand-icon" strokeWidth={2} />
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-foreground leading-tight">{title}</h3>
        {description ? (
          <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{description}</p>
        ) : null}
      </div>
    </div>
  );
}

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

  const currentModelId = value.voiceModelProvider && value.voiceModel
    ? `${value.voiceModelProvider}/${value.voiceModel}`
    : undefined;

  const selectedModel = useMemo(() => {
    if (!currentModelId) return null;
    return models.find(
      (m) => `${m.provider}/${m.id}` === currentModelId || m.id === value.voiceModel,
    );
  }, [currentModelId, models, value.voiceModel]);

  const modelLabel = selectedModel?.name
    ?? (value.voiceModel ? value.voiceModel.split("/").pop() : "Select model");

  const sttModelLabel = useMemo(() => {
    const list = STT_MODELS[value.sttProvider] ?? [];
    return list.find((m) => m.value === value.sttModel)?.label ?? value.sttModel;
  }, [value.sttProvider, value.sttModel]);

  const ttsModelLabel = useMemo(() => {
    const list = TTS_MODELS[value.ttsProvider] ?? [];
    return list.find((m) => m.value === value.ttsModel)?.label ?? value.ttsModel;
  }, [value.ttsProvider, value.ttsModel]);

  return (
    <div className="space-y-3">
      {/* Agent */}
      <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-3">
        <SectionHeader
          icon={Bot}
          title="Agent"
          description="Which agent answers the call."
        />
        {agentOptions.length > 0 ? (
          <Select value={value.agentId} onValueChange={(agentId) => onChange({ agentId })}>
            <SelectTrigger id="voice-agent" className="rounded-xl">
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
            className="rounded-xl"
          />
        )}
      </div>

      {/* Voice LLM */}
      <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-3">
        <SectionHeader
          icon={BrainCircuit}
          title="Voice LLM"
          description="Model used during voice calls. Smaller, faster models reduce latency."
        />
        <button
          type="button"
          onClick={() => setShowModelPicker(true)}
          className="flex items-center gap-2 w-full rounded-xl border border-input bg-background px-3 py-2 text-sm hover:bg-accent transition-colors"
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

      {/* Speech to text */}
      <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-3">
        <SectionHeader
          icon={Mic}
          title="Speech to text"
          description="Provider and model for transcription."
        />
        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1.5">
            <Label htmlFor="stt-provider" className="text-xs">Provider</Label>
            <Select value={value.sttProvider} onValueChange={(sttProvider) => onChange({ sttProvider })}>
              <SelectTrigger id="stt-provider" className="rounded-xl h-9">
                <SelectValue placeholder="Provider" />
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
          <div className="space-y-1.5">
            <Label htmlFor="stt-language" className="text-xs">Language</Label>
            <Input
              id="stt-language"
              value={value.sttLanguage}
              onChange={(event) => onChange({ sttLanguage: event.target.value })}
              placeholder="en"
              className="rounded-xl h-9"
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="stt-model" className="text-xs">Model</Label>
          <Select value={value.sttModel || ""} onValueChange={(sttModel) => onChange({ sttModel })}>
            <SelectTrigger id="stt-model" className="rounded-xl h-9">
              <span className="truncate text-sm text-foreground">
                {sttModelLabel || <span className="text-muted-foreground">Select model</span>}
              </span>
            </SelectTrigger>
            <SelectContent>
              {(STT_MODELS[value.sttProvider] ?? []).map((m) => (
                <SelectItem key={m.value} value={m.value} textValue={m.label} className="py-2">
                  <ModelSelectItem option={m} />
                </SelectItem>
              ))}
              {value.sttModel && !(STT_MODELS[value.sttProvider] ?? []).some((m) => m.value === value.sttModel) ? (
                <SelectItem value={value.sttModel} textValue={value.sttModel} className="py-2">
                  <ModelSelectItem option={{ value: value.sttModel, label: value.sttModel, description: "Custom · not in catalogue" }} />
                </SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Text to speech */}
      <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-3">
        <SectionHeader
          icon={Volume2}
          title="Text to speech"
          description="Provider and model. Voice is set per-agent."
        />
        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1.5">
            <Label htmlFor="tts-provider" className="text-xs">Provider</Label>
            <Select value={value.ttsProvider} onValueChange={(ttsProvider) => onChange({ ttsProvider })}>
              <SelectTrigger id="tts-provider" className="rounded-xl h-9">
                <SelectValue placeholder="Provider" />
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
          <div className="space-y-1.5">
            <Label htmlFor="tts-model" className="text-xs">Model</Label>
            <Select value={value.ttsModel || ""} onValueChange={(ttsModel) => onChange({ ttsModel })}>
              <SelectTrigger id="tts-model" className="rounded-xl h-9">
                <span className="truncate text-sm text-foreground">
                  {ttsModelLabel || <span className="text-muted-foreground">Select model</span>}
                </span>
              </SelectTrigger>
              <SelectContent>
                {(TTS_MODELS[value.ttsProvider] ?? []).map((m) => (
                  <SelectItem key={m.value} value={m.value} textValue={m.label} className="py-2">
                    <ModelSelectItem option={m} />
                  </SelectItem>
                ))}
                {value.ttsModel && !(TTS_MODELS[value.ttsProvider] ?? []).some((m) => m.value === value.ttsModel) ? (
                  <SelectItem value={value.ttsModel} textValue={value.ttsModel} className="py-2">
                    <ModelSelectItem option={{ value: value.ttsModel, label: value.ttsModel, description: "Custom · not in catalogue" }} />
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tts-instructions" className="text-xs">Speaking instructions</Label>
          <Textarea
            id="tts-instructions"
            value={value.ttsInstructions}
            onChange={(event) => onChange({ ttsInstructions: event.target.value })}
            placeholder="Optional provider-specific speaking instructions"
            rows={2}
            className="rounded-xl text-sm resize-none"
          />
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="tts-speed" className="text-xs">Speed</Label>
            <span className="text-xs font-semibold tabular-nums text-foreground">
              {(Math.round((value.ttsSpeed ?? 1.0) * 20) / 20).toFixed(2)}×
            </span>
          </div>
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
            <span>0.7× slow</span>
            <span>1.0×</span>
            <span>1.2× fast</span>
          </div>
        </div>
      </div>

      {/* Advanced */}
      <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-3">
        <SectionHeader
          icon={Settings2}
          title="Advanced"
          description="Experimental composer behaviour. The agent must be configured to handle bursty input."
        />
        <div className="flex items-center justify-between gap-3 rounded-xl bg-background border border-border px-3 py-2.5">
          <div className="space-y-0.5 min-w-0 flex-1">
            <Label htmlFor="streaming-enabled" className="cursor-pointer text-sm font-medium">
              Stream mic in chunks
            </Label>
            <p className="text-[11px] text-muted-foreground leading-snug">
              Streams audio in fixed-size chunks instead of one recording on stop.
            </p>
          </div>
          <Switch
            id="streaming-enabled"
            checked={value.streamingEnabled}
            onCheckedChange={(streamingEnabled) => onChange({ streamingEnabled })}
          />
        </div>
        {value.streamingEnabled && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="streaming-chunk-sec" className="text-xs">Chunk duration (s)</Label>
              <Input
                id="streaming-chunk-sec"
                type="number"
                min={1}
                max={60}
                step={1}
                value={value.streamingChunkSec}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  if (Number.isFinite(parsed) && parsed >= 1) {
                    onChange({ streamingChunkSec: parsed });
                  }
                }}
                className="rounded-xl h-9"
              />
              <p className="text-[10px] text-muted-foreground">Smaller = lower latency, more requests.</p>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-xl bg-background border border-border px-3 py-2.5">
              <div className="space-y-0.5 min-w-0 flex-1">
                <Label htmlFor="vad-enabled" className="cursor-pointer text-sm font-medium">
                  Drop silent chunks (VAD)
                </Label>
                <p className="text-[11px] text-muted-foreground leading-snug">
                  Skip uploading chunks whose peak amplitude never crosses the threshold.
                </p>
              </div>
              <Switch
                id="vad-enabled"
                checked={value.vadEnabled}
                onCheckedChange={(vadEnabled) => onChange({ vadEnabled })}
              />
            </div>
            {value.vadEnabled && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="vad-threshold" className="text-xs">Silence threshold</Label>
                  <span className="text-xs font-semibold tabular-nums text-foreground">{value.vadThreshold.toFixed(3)}</span>
                </div>
                <input
                  id="vad-threshold"
                  type="range"
                  min={0.01}
                  max={0.2}
                  step={0.005}
                  value={value.vadThreshold}
                  onChange={(event) => onChange({ vadThreshold: parseFloat(event.target.value) })}
                  className="w-full accent-primary"
                />
                <div className="flex justify-between text-[10px] text-muted-foreground">
                  <span>0.01 sensitive</span>
                  <span>0.05 default</span>
                  <span>0.2 strict</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
