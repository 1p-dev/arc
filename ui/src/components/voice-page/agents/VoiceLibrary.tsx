import { useMemo, useState } from "react";
import { Loader2, RefreshCw, X } from "lucide-react";
import { Link } from "react-router-dom";
import type { AgentVoice } from "@/components/agent-voice/useAgentVoice";
import { SECTION_LIST_CLASS, SectionCount } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { ReadFailed } from "../ReadFailed";
import { voiceTraits } from "./agent-voice-words";
import type { useVoiceSample } from "./useVoiceSample";
import { VoiceChoiceRow } from "./VoiceChoiceRow";
import {
  findVoices,
  traitLabel,
  traitOptions,
  VOICE_TRAIT_LABELS,
  VOICE_TRAITS,
  voiceGroups,
  type VoiceFilters,
  type VoiceTrait,
} from "./voice-filters";

const EVERY = "__all__";

/**
 * A provider's voices in the Change window: which provider, a search, a filter for each trait the voices state, and the
 * list, which scrolls on its own. Its rows are choices of the window's radio group.
 */
export function VoiceLibrary({
  voice,
  chosen,
  player,
  onProvider,
}: {
  voice: AgentVoice;
  chosen: string;
  player: ReturnType<typeof useVoiceSample>;
  onProvider: (provider: string) => void;
}) {
  const { voices, voicesLoading, providers, provider, providerLabel, connection } = voice;
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<VoiceFilters>({});
  // Another provider's voices have traits of their own, so the filters start again with them.
  const [filtersFor, setFiltersFor] = useState(provider);
  if (filtersFor !== provider) {
    setFiltersFor(provider);
    setFilters({});
  }
  const options = useMemo(() => traitOptions(voices), [voices]);
  const found = useMemo(() => findVoices(voices, search, filters), [voices, search, filters]);
  const groups = useMemo(() => voiceGroups(found, providerLabel), [found, providerLabel]);
  const { services } = voice;
  const waiting = !services.known && !services.failed;
  const showLoading = useDelayedTrue(waiting || (voicesLoading && voices.length === 0), LOADER_DELAY_MS);
  const filtering = Boolean(search.trim()) || Object.keys(filters).length > 0;
  const traits = VOICE_TRAITS.filter((trait) => options[trait].length > 0);

  const setFilter = (trait: VoiceTrait, value: string) =>
    setFilters((had) => {
      const next = { ...had };
      if (value === EVERY) delete next[trait];
      else next[trait] = value;
      return next;
    });

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        {providers.length > 1 ? (
          <SegmentedFilter<string>
            label="Voices from"
            value={provider ?? ""}
            options={providers.map((id) => ({ value: id, label: voiceProviderLabel(id) }))}
            onChange={onProvider}
          />
        ) : null}
        <ShellSearchField
          type="search"
          value={search}
          onChange={setSearch}
          placeholder="Search voices"
          aria-label="Search voices"
          className="min-w-0 flex-1 basis-48"
        />
      </div>
      {voices.length > 0 ? (
        <div className="flex shrink-0 items-center gap-2 overflow-x-auto scrollbar-none">
          {traits.map((trait) => (
            <Select key={trait} value={filters[trait] ?? EVERY} onValueChange={(value) => setFilter(trait, value)}>
              <SelectTrigger
                aria-label={VOICE_TRAIT_LABELS[trait]}
                className={cn(
                  "h-8 w-auto min-w-0 shrink-0 gap-1 px-2 text-xs",
                  filters[trait] && "border-primary/40 bg-accent font-medium text-foreground",
                )}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EVERY}>{VOICE_TRAIT_LABELS[trait]}</SelectItem>
                {options[trait].map((value) => (
                  <SelectItem key={value} value={value}>
                    {traitLabel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ))}
          {Object.keys(filters).length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Clear filters"
              title="Clear filters"
              onClick={() => setFilters({})}
              className="h-8 w-8 shrink-0 text-muted-foreground"
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          ) : null}
          {/* Off a phone, where the filters fill the line. */}
          <span
            aria-live="polite"
            data-voice-count
            className="ml-auto hidden shrink-0 text-xs tabular-nums text-muted-foreground sm:inline"
          >
            {filtering ? (
              `${found.length} ${found.length === 1 ? "result" : "results"}`
            ) : (
              <SectionCount value={voices.length} label={voices.length === 1 ? "voice" : "voices"} />
            )}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Refresh voices"
            title="Refresh voices"
            disabled={voicesLoading}
            onClick={() => void voice.refreshVoices()}
            className="h-8 w-8 shrink-0 text-muted-foreground max-sm:ml-auto"
          >
            {voicesLoading ? (
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw aria-hidden="true" className="h-4 w-4" />
            )}
          </Button>
        </div>
      ) : null}
      {services.failed ? (
        <ReadFailed onRetry={services.readAgain}>The voice services could not be read.</ReadFailed>
      ) : waiting ? (
        <p role="status" className="text-sm text-muted-foreground">
          {showLoading ? "Loading voices…" : ""}
        </p>
      ) : !voice.providerConnected ? (
        <Notice data-voice-provider-not-connected>
          <NoticeText>
            {connection && "message" in connection
              ? connection.message
              : providerLabel
                ? `${providerLabel} is not connected.`
                : "No voice service is connected."}{" "}
            <Link to="/admin/accounts" className="font-medium text-primary underline underline-offset-2">
              Open Accounts &amp; Pools
            </Link>
          </NoticeText>
        </Notice>
      ) : voices.length === 0 ? (
        voicesLoading ? (
          <p role="status" className="text-sm text-muted-foreground">
            {showLoading ? "Loading voices…" : ""}
          </p>
        ) : (
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            The voices could not be loaded.
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => void voice.refreshVoices()}>
              Try again
            </Button>
          </div>
        )
      ) : (
        <div
          data-voice-list
          className={cn(SECTION_LIST_CLASS, "min-h-0 flex-1 scroll-pt-8 overflow-y-auto overscroll-contain rounded-b-none")}
        >
          {groups.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">No voice matches.</p>
          ) : (
            groups.map((group) => (
              <div key={group.label} role="group" aria-label={group.label} className="divide-y divide-border">
                {/* Sticks while its group is read and leaves with the group's last row: the margin, a row high and taken
                    back by the rows, is the room it stops in, so it never stands alone over the next heading. */}
                <p
                  aria-hidden="true"
                  className="sticky top-0 z-[1] mb-[3.25rem] bg-card px-4 py-1.5 text-xs font-medium text-muted-foreground"
                >
                  {group.label}
                </p>
                <div className="-mt-[3.25rem] divide-y divide-border">
                  {group.voices.map((entry) => (
                    <VoiceChoiceRow
                      key={entry.voiceId}
                      value={entry.voiceId}
                      name={entry.name}
                      line={[
                        ...(voice.ownVoice && voice.config.ttsVoiceId === entry.voiceId ? ["In use now"] : []),
                        voiceTraits(entry),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      selected={chosen === entry.voiceId}
                      sample={
                        entry.previewUrl ? { voiceId: entry.voiceId, name: entry.name, url: entry.previewUrl } : undefined
                      }
                      player={player}
                    />
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </>
  );
}
