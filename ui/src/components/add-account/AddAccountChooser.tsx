import { useEffect, useId, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SubsectionHeader } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import {
  ALL_PROVIDERS,
  ALL_PROVIDERS_LABEL,
  groupViewWords,
  providerGroup,
  type ProviderGroupView,
} from "@/lib/provider-groups";
import { cn } from "@/lib/utils";
import type { ProviderChoice } from "./catalogue";
import { arrangeChoices, groupCounts, offeredGroups } from "./choose";
import {
  BODY_DESKTOP,
  BODY_PHONE,
  CARD_GRID,
  PHONE_HEADER,
  PHONE_STRIP_TAB,
  RAIL,
  RAIL_FRAME,
  RAIL_SECTION_TITLE,
  RESULTS,
} from "./frame";
import { ProviderChoiceCard } from "./ProviderChoiceCard";

/**
 * The dialog's first step: find a provider. On a desktop a rail in the sidebar's
 * tone holds the dialog's title and the groups (the Tabs `rail` variant, each
 * with how many providers it holds), and the pane beside it the chosen group's
 * title over the search and the cards; on a phone the title, the search and the
 * groups as a sideways strip of underline tabs head a sheet of cards in one
 * column. The rail and the strip are one Radix tab list, so the arrow keys move
 * between groups and the choice is announced.
 *
 * The search narrows every group at once, so each group's count says where the
 * matches are; a group with none says so and offers all of them. Enter picks the
 * one card a search leaves. The recommended cards (`choose.ts`) come first under
 * their own heading.
 */
export function AddAccountChooser({
  wide,
  close,
  choices,
  loaded,
  connected,
  group,
  onGroupChange,
  query,
  onQueryChange,
  onPick,
  searchRef,
  memoryOnly = false,
}: {
  wide: boolean;
  /** The dialog's close button, drawn where this step's header puts it. */
  close: ReactNode;
  choices: readonly ProviderChoice[];
  /** The connectable list has answered (or failed): until then the cards' facts are still coming. */
  loaded: boolean;
  connected: ReadonlyMap<string, number>;
  group: ProviderGroupView;
  onGroupChange: (group: ProviderGroupView) => void;
  query: string;
  onQueryChange: (query: string) => void;
  onPick: (choice: ProviderChoice) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  /** Single-scope Memory Accounts chooser (Fold / Fold Community only, no AI group rail). */
  memoryOnly?: boolean;
}) {
  const counts = useMemo(() => groupCounts(choices, query), [choices, query]);
  const groups = useMemo(() => offeredGroups(choices, group), [choices, group]);
  const { recommended, others } = useMemo(
    () => arrangeChoices(choices, { group, query }),
    [choices, group, query],
  );
  const shown = recommended.length + others.length;
  const words = groupViewWords(group);
  const statusId = useId();
  const showSkeleton = useDelayedTrue(!loaded, LOADER_DELAY_MS);
  // On a phone the groups are a strip wider than the screen: the chosen one is brought into view, as it is when the
  // dialog opens on a kind's group further along.
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = stripRef.current;
    if (wide || !strip) return;
    // Measured against the strip itself, so the sheet's rising transform cannot throw it off.
    const frame = requestAnimationFrame(() => {
      const tab = strip.querySelector<HTMLElement>('[data-state="active"]');
      if (!tab) return;
      const from = strip.getBoundingClientRect();
      const at = tab.getBoundingClientRect();
      strip.scrollLeft += at.left - from.left - (from.width - at.width) / 2;
    });
    return () => cancelAnimationFrame(frame);
  }, [wide, group]);

  const search = (
    <ShellSearchField
      ref={searchRef}
      // A text field in the searchbox role: the browser's own clear button for type="search" is off the palette.
      type="text"
      role="searchbox"
      enterKeyHint="search"
      value={query}
      onChange={onQueryChange}
      placeholder="Search providers or what you need"
      aria-label="Search providers"
      aria-describedby={statusId}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        const only = shown === 1 ? (recommended[0] ?? others[0]) : undefined;
        if (only) {
          event.preventDefault();
          onPick(only);
        }
      }}
      // Above the cards, so its shadow falls over the top of the list, whose own opaque tone (FRAME_SCROLLER) would
      // cover it from below. A floating pill, opaque and backed, so its words stay sharp on a layer of their own.
      className="z-10 h-10 w-full text-sm [@media(pointer:coarse)]:h-11"
    />
  );

  const tabs = [
    { value: ALL_PROVIDERS as ProviderGroupView, label: ALL_PROVIDERS_LABEL },
    ...groups.map((id) => ({ value: id as ProviderGroupView, label: providerGroup(id).label })),
  ];
  const triggers = tabs.map((tab) => (
    <TabsTrigger
      key={tab.value}
      value={tab.value}
      variant={wide ? "rail" : "underline"}
      data-provider-group={tab.value}
      className={cn(!wide && PHONE_STRIP_TAB, wide && "justify-between")}
    >
      <span className="truncate">{tab.label}</span>{" "}
      <span className={cn("tabular-nums text-muted-foreground", wide ? "text-xs" : "ml-1.5 text-xs font-normal")}>
        {counts[tab.value]}
      </span>
    </TabsTrigger>
  ));

  const results = (
    <div className={RESULTS} data-add-account-results>
      {!loaded && shown === 0 ? (
        showSkeleton ? (
          <div className={CARD_GRID} aria-busy="true">
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className="h-[6.5rem] rounded-xl" />
            ))}
          </div>
        ) : null
      ) : shown === 0 ? (
        <NothingHere group={group} query={query} total={counts[ALL_PROVIDERS]} onShowAll={() => onGroupChange(ALL_PROVIDERS)} />
      ) : (
        <>
          {recommended.length > 0 ? (
            <ChoiceSection
              title="Recommended"
              description="Billed inside a plan you pay for, which costs far less than a key for the same models."
              choices={recommended}
              connected={connected}
              recommended
              onPick={onPick}
            />
          ) : null}
          {others.length > 0 ? (
            <ChoiceSection
              title={recommended.length > 0 ? "More providers" : undefined}
              choices={others}
              connected={connected}
              onPick={onPick}
            />
          ) : null}
        </>
      )}
    </div>
  );

  if (memoryOnly) {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-add-account-step="choose"
        data-provider-group="memory"
        data-add-account-pane
      >
        <div className={cn("shrink-0 pt-5", wide ? "pl-8 pr-6" : "px-4")}>
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <DialogTitle className="text-xl font-semibold leading-8 text-foreground" data-add-account-pane-title>
                Add a memory account
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-sm text-muted-foreground">
                Choose Fold or a Fold Community server, connect it, then choose its spaces and whether agents use it automatically.
              </DialogDescription>
            </div>
            {close}
          </div>
        </div>
        <QuietScroller frameClassName="flex-1" className={wide ? BODY_DESKTOP : BODY_PHONE}>
          {results}
        </QuietScroller>
      </div>
    );
  }

  return (
    <Tabs
      value={group}
      onValueChange={(value) => onGroupChange(value as ProviderGroupView)}
      orientation={wide ? "vertical" : "horizontal"}
      className={cn("flex min-h-0 min-w-0 flex-1", wide ? "flex-row" : "flex-col")}
      data-add-account-step="choose"
    >
      <p id={statusId} role="status" className="sr-only">
        {query ? `${shown} ${shown === 1 ? "provider matches" : "providers match"}` : ""}
      </p>
      {wide ? (
        <>
          <QuietScroller frameClassName={RAIL_FRAME} className={RAIL}>
            <div className="px-[9px]">
              <DialogTitle className="text-[15px] font-semibold leading-6 text-foreground">Add an account</DialogTitle>
              <DialogDescription className="mt-0.5 text-xs leading-4 text-muted-foreground">
                Choose a provider, connect it, then choose what it is used for.
              </DialogDescription>
            </div>
            <div>
              <p className={RAIL_SECTION_TITLE} aria-hidden="true">
                What it is for
              </p>
              <TabsList variant="rail" aria-label="What it is for">
                {triggers}
              </TabsList>
            </div>
          </QuietScroller>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-add-account-pane>
            <div className="shrink-0 space-y-4 pl-8 pr-6 pt-5">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p aria-hidden="true" className="text-xl font-semibold leading-8 text-foreground" data-add-account-pane-title>
                    {words.label}
                  </p>
                  <p className="text-sm text-muted-foreground">{words.blurb}</p>
                </div>
                {close}
              </div>
              <div className="pr-2">{search}</div>
            </div>
            <TabsContent asChild value={group} className={BODY_DESKTOP} tabIndex={-1}>
              <QuietScroller frameClassName="flex-1">{results}</QuietScroller>
            </TabsContent>
          </div>
        </>
      ) : (
        <>
          <div className={PHONE_HEADER}>
            <div className="flex min-w-0 items-start justify-between gap-3 px-4">
              <div className="min-w-0">
                <DialogTitle className="text-xl font-semibold leading-7 text-foreground">Add an account</DialogTitle>
                <DialogDescription className="mt-0.5 text-xs leading-4 text-muted-foreground">
                  {words.blurb}
                </DialogDescription>
              </div>
              {close}
            </div>
            <div className="mt-3 px-4">{search}</div>
            <TabsList ref={stripRef} variant="underline" aria-label="What it is for" className="mt-1 gap-5 px-4">
              {triggers}
            </TabsList>
          </div>
          <TabsContent asChild value={group} className={BODY_PHONE} tabIndex={-1}>
            <QuietScroller frameClassName="flex-1">{results}</QuietScroller>
          </TabsContent>
        </>
      )}
    </Tabs>
  );
}

function ChoiceSection({
  title,
  description,
  choices,
  connected,
  recommended = false,
  onPick,
}: {
  title?: string;
  description?: string;
  choices: readonly ProviderChoice[];
  connected: ReadonlyMap<string, number>;
  recommended?: boolean;
  onPick: (choice: ProviderChoice) => void;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={title ? headingId : undefined} className="space-y-3" data-choice-section={recommended ? "recommended" : "more"}>
      {title ? <SubsectionHeader headingId={headingId} title={title} description={description} /> : null}
      <ul className={CARD_GRID}>
        {choices.map((choice) => (
          <li key={choice.id} className="min-w-0">
            <ProviderChoiceCard
              choice={choice}
              connected={connected.get(choice.id) ?? 0}
              recommended={recommended}
              onPick={onPick}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function NothingHere({
  group,
  query,
  total,
  onShowAll,
}: {
  group: ProviderGroupView;
  query: string;
  total: number;
  onShowAll: () => void;
}) {
  const label = groupViewWords(group).label;
  if (!query) {
    return (
      <p className="py-6 text-sm text-muted-foreground" data-add-account-empty>
        Nothing in {label} can be connected here yet.
      </p>
    );
  }
  return (
    <div className="space-y-3 py-6" data-add-account-empty>
      <p className="text-sm text-muted-foreground">
        {group === ALL_PROVIDERS
          ? `No provider matches “${query}”. A custom provider connects any OpenAI-compatible or Ollama endpoint.`
          : `Nothing in ${label} matches “${query}”.`}
      </p>
      {group !== ALL_PROVIDERS && total > 0 ? (
        <Button type="button" variant="secondary" size="sm" className="[@media(pointer:coarse)]:min-h-11" onClick={onShowAll}>
          {total === 1 ? "Show the match in All providers" : `Show all ${total} matches`}
        </Button>
      ) : null}
    </div>
  );
}
