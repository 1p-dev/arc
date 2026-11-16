import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, Play, RefreshCw, Save, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SECTION_LIST_CLASS, SectionCount } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { MODEL_ROW_HOVER_FILL, MODEL_ROW_PRIMARY_FILL } from "@/components/model-row-surface";
import { cn } from "@/lib/utils";
import { VoiceProviderNotConnected } from "./AgentVoiceNotices";
import type { AgentVoice } from "./useAgentVoice";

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

/**
 * The provider's voices to search, filter, preview and choose, in both of the agent's voice homes (`AgentVoiceEditor`).
 * Its own toolbar carries what acts on the list: the search with the count, Refresh and Save on its first row, the
 * trait filters in one row under it. The list is bounded and scrolls inside its surface (Frank, 2026-11-16: the
 * Voice page "has gotten a bit messy"), so a long catalogue never pushes the Global settings under it out of reach;
 * that is the one place it departs from ui-design's "let the page own scrolling". A category's label stays at the
 * top of the list while its voices scroll under it.
 */
export function VoicePicker({
  voice,
  draftVoiceId,
  onChoose,
  onSave,
}: {
  voice: AgentVoice;
  draftVoiceId: string;
  onChoose: (voiceId: string) => void;
  onSave: () => void;
}) {
  const { config, providerLabel, providerConnected, voices, voicesLoading, refreshVoices, saving } = voice;
  const isDirty = draftVoiceId !== (config.ttsVoiceId ?? "");

  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Partial<Record<FilterKey, string>>>({});

  // Preview playback
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const handlePreview = useCallback((entry: VoiceProviderVoiceRecord) => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (playingVoiceId === entry.voiceId) {
      setPlayingVoiceId(null);
      return;
    }
    if (!entry.previewUrl) return;
    const audio = new Audio(entry.previewUrl);
    audio.onended = () => setPlayingVoiceId(null);
    audio.onerror = () => setPlayingVoiceId(null);
    audioRef.current = audio;
    setPlayingVoiceId(entry.voiceId);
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

  const filterOptions = useMemo(() => ({
    gender: collectFilterOptions(voices, "gender"),
    accent: collectFilterOptions(voices, "accent"),
    age: collectFilterOptions(voices, "age"),
    useCase: collectFilterOptions(voices, "useCase"),
  }), [voices]);

  const hasActiveFilters = Object.values(filters).some(Boolean);

  const filteredVoices = useMemo(() => {
    let result = voices;
    for (const [key, value] of Object.entries(filters)) {
      if (value) result = result.filter((v) => v[key as FilterKey] === value);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((v) => voiceMatchesLabel(v, q));
    }
    return result;
  }, [voices, search, filters]);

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

  const setFilter = useCallback((key: FilterKey, value: string | undefined) => {
    setFilters((prev) => {
      const next = { ...prev };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
  }, []);

  if (!providerConnected) return <VoiceProviderNotConnected voice={voice} />;

  if (voices.length === 0) {
    return (
      <div className="flex items-center gap-2">
        <span className="text-sm text-muted-foreground">{voicesLoading ? "Loading voices…" : "No voices loaded."}</span>
        {!voicesLoading && (
          <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => void refreshVoices()}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Load voices
          </Button>
        )}
      </div>
    );
  }

  const filtering = Boolean(search.trim()) || hasActiveFilters;
  const filterKeys = (Object.keys(FILTER_LABELS) as FilterKey[]).filter((key) => filterOptions[key].length > 0);

  return (
    <div data-voice-picker className="space-y-3">
      <div data-testid="agent-voice-toolbar" className="space-y-2">
        {/* The search, what it finds, then Refresh and Save, which act on the list. */}
        <div className="flex items-center gap-2">
          <ShellSearchField
            type="search"
            value={search}
            onChange={setSearch}
            placeholder={`Search ${providerLabel ? `${providerLabel} ` : ""}voices`}
            aria-label="Search voices"
            className="min-w-0 flex-1 sm:max-w-72"
          />
          <span aria-live="polite" data-voice-count className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
            {filtering ? (
              `${filteredVoices.length} ${filteredVoices.length === 1 ? "result" : "results"}`
            ) : (
              <SectionCount value={voices.length} label={voices.length === 1 ? "voice" : "voices"} />
            )}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-2">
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
            {isDirty && (
              <Button onClick={onSave} disabled={saving} size="sm" className="h-8 text-xs">
                {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1.5 h-3.5 w-3.5" />}
                Save
              </Button>
            )}
          </div>
        </div>
        {/* A dropdown per trait, in one row: each has more values than a segmented control holds. A row too narrow
            scrolls sideways, never the page. */}
        {filterKeys.length > 0 ? (
          <div data-voice-filters className="-mx-1 flex items-center gap-2 overflow-x-auto px-1 pb-0.5">
            {filterKeys.map((key) => {
              const active = filters[key];
              return (
                <Select key={key} value={active ?? "__all__"} onValueChange={(v) => setFilter(key, v === "__all__" ? undefined : v)}>
                  <SelectTrigger
                    className={cn(
                      "h-8 w-auto min-w-0 shrink-0 gap-1 px-2 text-xs",
                      // An applied filter takes the opaque Hover tone, never an alpha fill under its words.
                      active && "border-primary/40 bg-accent font-medium text-foreground",
                    )}
                  >
                    <SelectValue placeholder={FILTER_LABELS[key]} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all__">{FILTER_LABELS[key]}</SelectItem>
                    {filterOptions[key].map((opt) => (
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
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {/* The voices on one surface, a hairline between the rows, bounded and scrolling inside it. A group's label is
          a plain row of the same surface that stays at the top while its voices pass under it. */}
      <div
        data-testid="agent-voice-list"
        className={cn(SECTION_LIST_CLASS, "max-h-[min(26rem,55vh)] scroll-pt-8 overflow-y-auto")}
      >
        {filteredVoices.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-muted-foreground">No voices match these filters.</div>
        ) : (
          [...grouped.entries()].map(([category, categoryVoices]) => (
            <div key={category}>
              <div className="sticky top-0 z-[1] bg-card px-4 py-1.5 text-xs font-medium text-muted-foreground">
                {labelCase(category)}
              </div>
              {categoryVoices.map((entry) => {
                const isSelected = draftVoiceId === entry.voiceId;
                const isCurrent = config.ttsVoiceId === entry.voiceId;
                const isPlaying = playingVoiceId === entry.voiceId;
                const labels = [entry.gender, entry.accent, entry.age].filter(Boolean);

                return (
                  <div
                    key={entry.voiceId}
                    className={cn(
                      "flex cursor-pointer items-center gap-2 border-t border-border px-4 py-2 transition-colors",
                      isSelected ? MODEL_ROW_PRIMARY_FILL : MODEL_ROW_HOVER_FILL,
                    )}
                    onClick={() => onChoose(entry.voiceId)}
                  >
                    {/* The row takes a click anywhere; its name and traits are a button, so a keyboard can choose it too. */}
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      data-voice-choice={entry.voiceId}
                      onClick={(event) => {
                        event.stopPropagation();
                        onChoose(entry.voiceId);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border [corner-shape:round]",
                          isSelected ? "border-primary bg-primary" : "border-input",
                        )}
                      >
                        {isSelected && <Check className="h-2.5 w-2.5 text-primary-foreground" />}
                      </span>

                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="shrink-0 truncate text-sm font-medium text-foreground">{entry.name}</span>
                        {isCurrent && !isSelected && <span className="shrink-0 text-[10px] text-muted-foreground">current</span>}
                        {labels.map((label) => (
                          <span key={label} className="shrink-0 text-[10px] text-muted-foreground/70">
                            {labelCase(label!)}
                          </span>
                        ))}
                        {entry.description && (
                          <span className="basis-full truncate text-[10px] text-muted-foreground/50 sm:basis-auto">
                            {entry.description}
                          </span>
                        )}
                      </span>
                    </button>

                    {entry.previewUrl && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePreview(entry);
                        }}
                        className={cn(
                          "h-8 w-8 shrink-0",
                          isPlaying ? "text-destructive hover:text-destructive" : "text-muted-foreground hover:text-foreground",
                        )}
                        title={isPlaying ? "Stop" : "Preview"}
                        aria-label={isPlaying ? `Stop ${entry.name}` : `Preview ${entry.name}`}
                      >
                        {isPlaying ? <Square className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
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
  );
}
