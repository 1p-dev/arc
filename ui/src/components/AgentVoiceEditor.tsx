import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Loader2, Play, RefreshCw, Save, Square, X } from "lucide-react";
import { toast } from "sonner";
import { Link } from "react-router-dom";
import { useGateway } from "@/gateway/hooks";
import { useVoiceModels } from "@/gateway/voiceGatewayApi";
import { useVoiceConnections } from "@/hooks/useVoiceConnections";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { isLiveCallRefused, type VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { VoiceLiveCallNotice } from "@/components/voice/VoiceLiveCallNotice";
import { voiceProviderIds, voiceProviderLabel } from "@/lib/voice-providers";
import { Notice, NoticeText } from "@/components/ui/notice";
import { MODEL_ROW_HOVER_FILL, MODEL_ROW_PRIMARY_FILL } from "@/components/model-row-surface";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Types (mirrors runtime/src/voice/config.ts AgentVoiceConfig)
// ---------------------------------------------------------------------------

interface AgentVoiceConfig {
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsVoiceName?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  /** Fast voice (OpenAI Realtime), beta. */
  realtimeMode?: boolean;
  updatedAt?: string;
}

// ---------------------------------------------------------------------------
// Filter helpers
// ---------------------------------------------------------------------------

type FilterKey = "gender" | "accent" | "age" | "useCase";

const FILTER_LABELS: Record<FilterKey, string> = {
  gender: "Gender",
  accent: "Accent",
  age: "Age",
  useCase: "Use case",
};

function labelCase(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function collectFilterOptions(voices: VoiceProviderVoiceRecord[], key: FilterKey): string[] {
  const set = new Set<string>();
  for (const v of voices) {
    const val = v[key];
    if (val) set.add(val);
  }
  return [...set].sort();
}

function voiceMatchesLabel(voice: VoiceProviderVoiceRecord, q: string): boolean {
  return (
    voice.name.toLowerCase().includes(q) ||
    !!voice.category?.toLowerCase().includes(q) ||
    !!voice.accent?.toLowerCase().includes(q) ||
    !!voice.gender?.toLowerCase().includes(q) ||
    !!voice.age?.toLowerCase().includes(q) ||
    !!voice.description?.toLowerCase().includes(q) ||
    !!voice.useCase?.toLowerCase().includes(q)
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function AgentVoiceEditor({ agentId }: { agentId: string }) {
  const gw = useGateway();
  const { api, connections, connected } = useVoiceConnections();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [serverConfig, setServerConfig] = useState<AgentVoiceConfig>({});
  // Whether the account's plan lets the saved voice speak (voice.config.get
  // with checkPlan): the runtime's message when a free ElevenLabs plan refuses it.
  const [voicePlan, setVoicePlan] = useState<{ refused: boolean; voiceId?: string; message?: string } | undefined>();
  const [draftVoiceId, setDraftVoiceId] = useState<string>("");

  // The voice list of the agent's voice provider
  const [voices, setVoices] = useState<VoiceProviderVoiceRecord[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);

  // Search + filters
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Partial<Record<FilterKey, string>>>({});

  // Preview playback
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // The voices are the agent's own voice provider's. An agent with none set
  // gets the first voice provider (in the runtime's order, voice.models) with
  // a connection that can serve voice, and a saved voice then sets that provider too.
  // Follow-up: switching an agent to another provider needs voice.config.set
  // to drop the old provider's model pins, which it cannot yet.
  const voiceModels = useVoiceModels();
  const agentProvider = serverConfig.ttsProvider?.trim().toLowerCase() || undefined;
  const provider = useMemo(() => {
    if (agentProvider) return agentProvider;
    const order = voiceProviderIds(voiceModels, ...connected);
    return order.find((id) => connected.includes(id));
  }, [agentProvider, connected, voiceModels]);
  const providerLabel = provider ? voiceProviderLabel(provider) : undefined;
  // The provider's connection, connected or why not (voice.connections).
  const connection = useMemo(
    () => (provider ? connections.find((entry) => entry.provider === provider) : undefined),
    [connections, provider],
  );
  const providerConnected = connection?.connected === true;

  const [voiceEnabled, setVoiceEnabled] = useState(true);

  // Fast voice runs a call on OpenAI Realtime (the runtime's realtime mode is
  // OpenAI's alone for now), so it needs OpenAI's connection able to serve voice
  // and to take live calls: one with an endpoint of its own takes none.
  const openAiVoiceConnected = connected.includes("openai");
  const openAiLiveCalls = openAiVoiceConnected && !connections.some((entry) => entry.provider === "openai" && isLiveCallRefused(entry));
  // The connections this agent's calls run on: the provider it speaks with, the
  // one it listens with, and OpenAI while fast voice is on. Any of them on an
  // endpoint of its own takes no live call, which the tab says before a call.
  const callConnections = useMemo(() => {
    const listen = serverConfig.sttProvider?.trim().toLowerCase() || undefined;
    const ids = new Set([provider, listen, serverConfig.realtimeMode === true ? "openai" : undefined].filter(Boolean));
    return connections.filter((entry) => ids.has(entry.provider));
  }, [connections, provider, serverConfig.realtimeMode, serverConfig.sttProvider]);
  const [fastVoiceSaving, setFastVoiceSaving] = useState(false);

  // Load per-agent voice config
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    gw.request("voice.config.get", { agentId, checkPlan: true }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.payload) {
        const p = res.payload as {
          config: AgentVoiceConfig;
          voiceEnabled?: boolean;
          voicePlan?: { refused: boolean; voiceId?: string; message?: string };
        };
        setServerConfig(p.config ?? {});
        setVoicePlan(p.voicePlan);
        setDraftVoiceId(p.config?.ttsVoiceId ?? "");
        setVoiceEnabled(p.voiceEnabled !== false);
      }
      setLoading(false);
    }).catch(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [agentId, gw]);

  // Load the provider's voices
  const refreshVoices = useCallback(async () => {
    if (!provider || !providerConnected) {
      setVoices([]);
      return;
    }
    setVoicesLoading(true);
    try {
      const result = await api.listProviderVoices({ provider });
      setVoices(result);
    } catch {
      setVoices([]);
    } finally {
      setVoicesLoading(false);
    }
  }, [api, provider, providerConnected]);

  useEffect(() => {
    void refreshVoices();
  }, [refreshVoices]);

  // Preview
  const handlePreview = useCallback((voice: VoiceProviderVoiceRecord) => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (playingVoiceId === voice.voiceId) {
      setPlayingVoiceId(null);
      return;
    }
    if (!voice.previewUrl) return;
    const audio = new Audio(voice.previewUrl);
    audio.onended = () => setPlayingVoiceId(null);
    audio.onerror = () => setPlayingVoiceId(null);
    audioRef.current = audio;
    setPlayingVoiceId(voice.voiceId);
    void audio.play();
  }, [playingVoiceId]);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const isDirty = draftVoiceId !== (serverConfig.ttsVoiceId ?? "");
  const serverVoice = voices.find((v) => v.voiceId === serverConfig.ttsVoiceId);

  // Available filter options derived from loaded voices
  const filterOptions = useMemo(() => ({
    gender: collectFilterOptions(voices, "gender"),
    accent: collectFilterOptions(voices, "accent"),
    age: collectFilterOptions(voices, "age"),
    useCase: collectFilterOptions(voices, "useCase"),
  }), [voices]);

  const hasActiveFilters = Object.values(filters).some(Boolean);

  // Filter voices by search + filters
  const filteredVoices = useMemo(() => {
    let result = voices;

    // Apply dropdown filters
    for (const [key, value] of Object.entries(filters)) {
      if (value) {
        result = result.filter((v) => v[key as FilterKey] === value);
      }
    }

    // Apply text search
    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((v) => voiceMatchesLabel(v, q));
    }

    return result;
  }, [voices, search, filters]);

  // Group by category
  const grouped = useMemo(() => {
    const map = new Map<string, VoiceProviderVoiceRecord[]>();
    for (const v of filteredVoices) {
      const cat = v.category ?? "other";
      const list = map.get(cat) ?? [];
      list.push(v);
      map.set(cat, list);
    }
    return map;
  }, [filteredVoices]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const voiceName = voices.find((v) => v.voiceId === draftVoiceId)?.name;
      const patch: Partial<AgentVoiceConfig> = {
        // A voice belongs to its provider: an agent with no provider set gets the one these voices are from.
        ...(agentProvider || !provider || !draftVoiceId ? {} : { ttsProvider: provider }),
        ttsVoiceId: draftVoiceId || undefined,
        ttsVoiceName: voiceName || undefined,
      };
      const res = await gw.request("voice.config.set", { agentId, config: patch });
      if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
      const updated = (res.payload as { config: AgentVoiceConfig }).config ?? {};
      setServerConfig(updated);
      setDraftVoiceId(updated.ttsVoiceId ?? "");
      toast.success(`Voice updated${voiceName ? ` to ${voiceName}` : ""}`);
    } catch (err) {
      toast.error(`Failed to save voice: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }, [agentId, agentProvider, gw, draftVoiceId, provider, voices]);

  const handleFastVoice = useCallback(async (enabled: boolean) => {
    setFastVoiceSaving(true);
    try {
      const res = await gw.request("voice.config.set", { agentId, config: { realtimeMode: enabled } });
      if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
      setServerConfig((res.payload as { config: AgentVoiceConfig }).config ?? {});
      toast.success(enabled ? "Fast voice is on for calls with this agent" : "Fast voice is off");
    } catch (err) {
      toast.error(`Failed to change fast voice: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFastVoiceSaving(false);
    }
  }, [agentId, gw]);

  const setFilter = useCallback((key: FilterKey, value: string | undefined) => {
    setFilters((prev) => {
      const next = { ...prev };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
  }, []);

  if (loading) {
    return (
      <section aria-labelledby="agent-voice-heading" data-testid="agent-voice" className="space-y-5">
        <SectionHeader headingId="agent-voice-heading" title="Voice" />
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          Loading the voice settings…
        </div>
      </section>
    );
  }

  const currentVoice = serverVoice
    ? <>Speaks as <span className="font-medium text-foreground">{serverVoice.name}</span>{serverVoice.category ? ` (${serverVoice.category})` : ""}.</>
    : serverConfig.ttsVoiceName
      ? <>Speaks as <span className="font-medium text-foreground">{serverConfig.ttsVoiceName}</span>.</>
      : serverConfig.ttsVoiceId
        ? <>Voice ID: <span className="font-mono text-foreground">{serverConfig.ttsVoiceId}</span></>
        : "No voice chosen, so it speaks with the provider's default.";
  const filtering = Boolean(search.trim()) || hasActiveFilters;

  // One section on the page frame: its header, the notices and the Fast voice
  // switch on the page, then the voices on one surface. No card holds the rest.
  return (
    <section aria-labelledby="agent-voice-heading" data-testid="agent-voice" className="space-y-5">
      <SectionHeader
        headingId="agent-voice-heading"
        title="Voice"
        count={voices.length > 0 ? <SectionCount value={voices.length} label={voices.length === 1 ? "voice" : "voices"} /> : undefined}
        description={currentVoice}
        actions={
          <>
            {isDirty && (
              <Button
                onClick={() => void handleSave()}
                disabled={saving}
                size="sm"
                className="h-8 text-xs"
              >
                {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1.5 h-3.5 w-3.5" />}
                Save
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={() => void refreshVoices()}
              disabled={voicesLoading}
              title="Refresh voices"
              aria-label="Refresh voices"
            >
              {voicesLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            </Button>
          </>
        }
      />
      {!voiceEnabled && (
        <Notice tone="warning" accent>
          <NoticeText>
            Voice mode is unavailable. Set <code className="font-mono text-xs bg-muted px-1 py-0.5 rounded">VOICE_BOT_URL</code> on the runtime to connect to the shared voice bot.
          </NoticeText>
        </Notice>
      )}
      {/* A provider this agent's calls run on speaks replies on an endpoint of its own, but takes no live call there. */}
      <VoiceLiveCallNotice connections={callConnections} />
      {voicePlan?.refused && voicePlan.message && voicePlan.voiceId === serverConfig.ttsVoiceId && (
        <Notice role="status" tone="warning" accent>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>{voicePlan.message}</NoticeText>
        </Notice>
      )}
      <div className="flex max-w-2xl items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <label htmlFor="agent-fast-voice" className="text-sm font-medium text-foreground">
              Fast voice (OpenAI Realtime)
            </label>
            <Badge variant="outline" className="text-[10px]" title="Still being tested">Beta</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            On calls with this agent, OpenAI&apos;s model hears, thinks and speaks. Faster, but it is not the agent&apos;s usual model and it has no tools.
          </p>
          {!openAiVoiceConnected && (
            <p className="text-xs text-muted-foreground">Connect OpenAI for voice to turn this on.</p>
          )}
          {openAiVoiceConnected && !openAiLiveCalls && (
            <p className="text-xs text-muted-foreground">
              Fast voice needs OpenAI connected without an endpoint of its own, since live calls reach OpenAI only at its public address.
            </p>
          )}
        </div>
        <Switch
          id="agent-fast-voice"
          checked={serverConfig.realtimeMode === true}
          disabled={fastVoiceSaving || (!openAiLiveCalls && serverConfig.realtimeMode !== true)}
          onCheckedChange={(checked) => void handleFastVoice(checked)}
        />
      </div>

      {!providerConnected ? (
        <Notice>
          <NoticeText>
            {connection && "message" in connection
              ? connection.message
              : `${providerLabel ?? "No voice provider"} is not connected.`}{" "}
            Connect it on the{" "}
            <Link to="/admin/providers" className="font-medium text-primary hover:underline">
              Providers page
            </Link>{" "}
            to pick a voice.
          </NoticeText>
        </Notice>
      ) : voices.length === 0 ? (
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground">
            {voicesLoading ? "Loading voices…" : "No voices loaded."}
          </span>
          {!voicesLoading && (
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => void refreshVoices()}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Load voices
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {/* The shared search field, then a dropdown per trait: each has more
              values than a segmented control holds. */}
          <div data-testid="agent-voice-toolbar" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <ShellSearchField
              type="search"
              value={search}
              onChange={setSearch}
              placeholder={`Search ${providerLabel ? `${providerLabel} ` : ""}voices`}
              aria-label="Search voices"
              className="w-full sm:w-72"
            />
            {(Object.keys(FILTER_LABELS) as FilterKey[]).map((key) => {
              const options = filterOptions[key];
              if (options.length === 0) return null;
              const active = filters[key];
              return (
                <Select
                  key={key}
                  value={active ?? "__all__"}
                  onValueChange={(v) => setFilter(key, v === "__all__" ? undefined : v)}
                >
                  <SelectTrigger className={cn(
                    "shrink-0 h-8 w-auto min-w-0 text-xs gap-1 px-2",
                    // An applied filter takes the opaque Hover tone, never an alpha fill under its words.
                    active && "border-primary/40 bg-accent text-foreground font-medium",
                  )}>
                    <SelectValue placeholder={FILTER_LABELS[key]} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all__">{FILTER_LABELS[key]}</SelectItem>
                    {options.map((opt) => (
                      <SelectItem key={opt} value={opt}>{labelCase(opt)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              );
            })}
            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setFilters({})}
                className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
                title="Clear filters"
                aria-label="Clear filters"
              >
                <X className="w-3.5 h-3.5" />
              </Button>
            )}
            {filtering ? (
              <span aria-live="polite" className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                {filteredVoices.length} {filteredVoices.length === 1 ? "result" : "results"}
              </span>
            ) : null}
          </div>

          {/* The voices on one surface, a hairline between the rows. A group's
              label is a plain row of the same surface. */}
          <div data-testid="agent-voice-list" className={SECTION_LIST_CLASS}>
            {filteredVoices.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                No voices match these filters.
              </div>
            ) : (
              [...grouped.entries()].map(([category, categoryVoices]) => (
                <div key={category}>
                  <div className="px-4 py-1.5 text-xs font-medium text-muted-foreground">
                    {labelCase(category)}
                  </div>
                  {categoryVoices.map((voice) => {
                    const isSelected = draftVoiceId === voice.voiceId;
                    const isCurrent = serverConfig.ttsVoiceId === voice.voiceId;
                    const isPlaying = playingVoiceId === voice.voiceId;
                    const labels = [voice.gender, voice.accent, voice.age].filter(Boolean);

                    return (
                      <div
                        key={voice.voiceId}
                        className={cn(
                          "flex items-center gap-2 px-4 py-2 cursor-pointer transition-colors border-t border-border",
                          isSelected ? MODEL_ROW_PRIMARY_FILL : MODEL_ROW_HOVER_FILL,
                        )}
                        onClick={() => setDraftVoiceId(voice.voiceId)}
                      >
                        <div className={cn(
                          "shrink-0 w-4 h-4 rounded-full [corner-shape:round] border flex items-center justify-center",
                          isSelected ? "border-primary bg-primary" : "border-input",
                        )}>
                          {isSelected && <Check className="w-2.5 h-2.5 text-primary-foreground" />}
                        </div>

                        <div className="flex-1 min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="text-sm font-medium text-foreground truncate shrink-0">
                            {voice.name}
                          </span>
                          {isCurrent && !isSelected && (
                            <span className="text-[10px] text-muted-foreground shrink-0">current</span>
                          )}
                          {labels.map((label) => (
                            <span key={label} className="text-[10px] text-muted-foreground/70 shrink-0">
                              {labelCase(label!)}
                            </span>
                          ))}
                          {voice.description && (
                            <span className="text-[10px] text-muted-foreground/50 truncate basis-full sm:basis-auto">
                              {voice.description}
                            </span>
                          )}
                        </div>

                        {voice.previewUrl && (
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={(e) => { e.stopPropagation(); handlePreview(voice); }}
                            className={cn(
                              "h-8 w-8 shrink-0",
                              isPlaying
                                ? "text-destructive hover:text-destructive"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                            title={isPlaying ? "Stop" : "Preview"}
                          >
                            {isPlaying
                              ? <Square className="w-3.5 h-3.5" />
                              : <Play className="w-3.5 h-3.5" />}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>

        </div>
      )}
    </section>
  );
}
