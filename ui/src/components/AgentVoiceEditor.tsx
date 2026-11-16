import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Loader2, Play, RefreshCw, Save, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { MODEL_ROW_HOVER_FILL, MODEL_ROW_PRIMARY_FILL } from "@/components/model-row-surface";
import { AgentVoiceNotices, VoiceProviderNotConnected } from "@/components/agent-voice/AgentVoiceNotices";
import { CurrentVoice } from "@/components/agent-voice/CurrentVoice";
import { FastVoiceSetting } from "@/components/agent-voice/FastVoiceSetting";
import { VoiceSourceChoice } from "@/components/agent-voice/VoiceSourceChoice";
import { useAgentVoice } from "@/components/agent-voice/useAgentVoice";
import { cn } from "@/lib/utils";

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

/**
 * An agent's voice, in both of its homes: the agent page's Voice section (`/agents/<id>/settings/voice`) and Chat
 * settings › All chats › Voice (`ChatAgentVoice`, Frank, 2026-11-15: "make a voice menu item"). The notices, where
 * the voice comes from (its own, or the Voice Models lists), Fast voice, and the provider's voices to search, filter, preview and choose, saved with Save; what is read and saved is
 * `useAgentVoice`'s. On the agent page it is the page's section, an `h2` titled Voice; in the dialog, whose frame
 * titles the pane, it is a group under it (`nested`, an `h3` titled "Voice for <agent>").
 */
export function AgentVoiceEditor({ agentId, title = "Voice", nested = false }: { agentId: string; title?: string; nested?: boolean }) {
  const headingId = useId();
  const header = (props: { count?: ReactNode; description?: ReactNode; actions?: ReactNode }) =>
    nested ? (
      <SubsectionHeader
        headingId={headingId}
        title={title}
        note={props.count}
        description={props.description}
        action={props.actions ? <div className="flex items-center gap-2">{props.actions}</div> : undefined}
      />
    ) : (
      <SectionHeader headingId={headingId} title={title} count={props.count} description={props.description} actions={props.actions} />
    );
  const agentVoice = useAgentVoice(agentId);
  const { loading, config: serverConfig, providerLabel, providerConnected, voices, voicesLoading, refreshVoices, saving } = agentVoice;

  // The voice chosen in the list, saved with Save; it follows the saved voice whenever that changes (loaded, saved).
  const savedVoiceId = serverConfig.ttsVoiceId ?? "";
  const [draftVoiceId, setDraftVoiceId] = useState<string>(savedVoiceId);
  const [draftFor, setDraftFor] = useState(savedVoiceId);
  if (draftFor !== savedVoiceId) {
    setDraftFor(savedVoiceId);
    setDraftVoiceId(savedVoiceId);
  }

  // Search + filters
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Partial<Record<FilterKey, string>>>({});

  // Preview playback
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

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

  const isDirty = draftVoiceId !== savedVoiceId;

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
    const updated = await agentVoice.saveVoice(draftVoiceId);
    if (updated) setDraftVoiceId(updated.ttsVoiceId ?? "");
  }, [agentVoice, draftVoiceId]);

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
      <section aria-labelledby={headingId} data-testid="agent-voice" className="space-y-5">
        {header({})}
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          Loading the voice settings…
        </div>
      </section>
    );
  }

  const filtering = Boolean(search.trim()) || hasActiveFilters;

  // One section on the page frame: its header, the notices and the Fast voice
  // switch on the page, then the voices on one surface. No card holds the rest.
  return (
    <section aria-labelledby={headingId} data-testid="agent-voice" className="space-y-5">
      {header({
        count: voices.length > 0 ? <SectionCount value={voices.length} label={voices.length === 1 ? "voice" : "voices"} /> : undefined,
        description: <CurrentVoice config={serverConfig} voices={voices} />,
        actions: (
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
        ),
      })}
      <AgentVoiceNotices voice={agentVoice} />
      <VoiceSourceChoice voice={agentVoice} className="max-w-2xl" />
      <FastVoiceSetting fastVoice={agentVoice.fastVoice} className="max-w-2xl" />

      {!providerConnected ? (
        <VoiceProviderNotConnected voice={agentVoice} />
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
                        {/* The row takes a click anywhere; its name and traits are a button, so a keyboard can choose it too. */}
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          data-voice-choice={voice.voiceId}
                          onClick={(event) => {
                            event.stopPropagation();
                            setDraftVoiceId(voice.voiceId);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left"
                        >
                          <span aria-hidden="true" className={cn(
                            "shrink-0 w-4 h-4 rounded-full [corner-shape:round] border flex items-center justify-center",
                            isSelected ? "border-primary bg-primary" : "border-input",
                          )}>
                            {isSelected && <Check className="w-2.5 h-2.5 text-primary-foreground" />}
                          </span>

                          <span className="flex-1 min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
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
                          </span>
                        </button>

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
                            aria-label={isPlaying ? `Stop ${voice.name}` : `Preview ${voice.name}`}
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
