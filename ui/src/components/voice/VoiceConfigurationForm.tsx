import { useMemo } from "react";
import { Bot, Mic, Settings2, Volume2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { VoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useVoiceModels, type VoiceModelRow } from "@/gateway/voiceGatewayApi";
import { voiceProviderIds, voiceProviderLabel } from "@/lib/voice-providers";

type VoiceConfigurationFormProps = {
  value: VoiceSettings;
  onChange: (patch: Partial<VoiceSettings>) => void;
};

type ModelOption = { value: string; label: string; description: string };

/** A catalogue row as a model choice, its tagline as the description, the provider's default marked. */
function modelOption(row: VoiceModelRow, defaultId: string | undefined): ModelOption {
  return {
    value: row.id,
    label: row.name,
    description: [row.tagline, row.id === defaultId ? "Default" : undefined].filter(Boolean).join(" · "),
  };
}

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
      <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg sm:rounded-xl bg-sidebar-accent flex items-center justify-center shrink-0">
        <Icon className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-brand-icon" strokeWidth={2} />
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-foreground leading-tight">{title}</h3>
        {description ? (
          <p className="text-xs text-muted-foreground mt-0.5 leading-snug line-clamp-2 sm:line-clamp-none">{description}</p>
        ) : null}
      </div>
    </div>
  );
}

export function VoiceConfigurationForm({
  value,
  onChange,
}: VoiceConfigurationFormProps) {
  // The models are the runtime's model catalogue's. A live call streams, so
  // speech to text lists only the provider's realtime transcription models.
  const models = useVoiceModels();
  // The providers are the runtime's voice call providers, as voice.models lists them.
  const sttProviders = useMemo(() => voiceProviderIds(models, value.sttProvider), [models, value.sttProvider]);
  const ttsProviders = useMemo(() => voiceProviderIds(models, value.ttsProvider), [models, value.ttsProvider]);
  const sttModels = useMemo(() => {
    const provider = models?.providers[value.sttProvider];
    return (provider?.transcription ?? [])
      .filter((row) => row.realtime)
      .map((row) => modelOption(row, provider?.defaults["realtime-transcription"]));
  }, [models, value.sttProvider]);
  const ttsModels = useMemo(() => {
    const provider = models?.providers[value.ttsProvider];
    return (provider?.speech ?? []).map((row) => modelOption(row, provider?.defaults.speech));
  }, [models, value.ttsProvider]);

  const sttModelLabel = sttModels.find((m) => m.value === value.sttModel)?.label ?? value.sttModel;
  const ttsModelLabel = ttsModels.find((m) => m.value === value.ttsModel)?.label ?? value.ttsModel;

  return (
    <div className="space-y-2 sm:space-y-3">
      {/* No agent picker: voice calls route through the agent the chat is
          bound to (whatever you have selected when you start the call). */}
      {/* Speech to text */}
      <div className="rounded-lg border border-border bg-muted/30 p-3 sm:p-4 space-y-2 sm:space-y-3">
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
                {sttProviders.map((provider) => (
                  <SelectItem key={provider} value={provider}>
                    {voiceProviderLabel(provider)}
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
                {sttModelLabel || <span className="text-muted-foreground">Default model</span>}
              </span>
            </SelectTrigger>
            <SelectContent>
              {sttModels.map((m) => (
                <SelectItem key={m.value} value={m.value} textValue={m.label} className="py-2">
                  <ModelSelectItem option={m} />
                </SelectItem>
              ))}
              {value.sttModel && !sttModels.some((m) => m.value === value.sttModel) ? (
                <SelectItem value={value.sttModel} textValue={value.sttModel} className="py-2">
                  <ModelSelectItem option={{ value: value.sttModel, label: value.sttModel, description: "Custom · not in catalogue" }} />
                </SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Text to speech */}
      <div className="rounded-lg border border-border bg-muted/30 p-3 sm:p-4 space-y-2 sm:space-y-3">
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
                {ttsProviders.map((provider) => (
                  <SelectItem key={provider} value={provider}>
                    {voiceProviderLabel(provider)}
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
                  {ttsModelLabel || <span className="text-muted-foreground">Default model</span>}
                </span>
              </SelectTrigger>
              <SelectContent>
                {ttsModels.map((m) => (
                  <SelectItem key={m.value} value={m.value} textValue={m.label} className="py-2">
                    <ModelSelectItem option={m} />
                  </SelectItem>
                ))}
                {value.ttsModel && !ttsModels.some((m) => m.value === value.ttsModel) ? (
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
      <div className="rounded-lg border border-border bg-muted/30 p-3 sm:p-4 space-y-2 sm:space-y-3">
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
