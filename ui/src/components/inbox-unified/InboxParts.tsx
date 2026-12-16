/**
 * The unified Inbox's own parts, drawn once and used by every form: the panel from
 * the header icon, the page from the sidebar row and the phone's sheet. Mockup only: they live under src/ so
 * Tailwind generates their classes, and they become the real components when the Inbox is built.
 *
 * - `InboxSectionHeader`: a section's one header, a real h2 with its count (ui-design, "one header").
 * - `InboxRow`: one flat row, email-client style: no box per row, dividers between (ui-surfaces, Edges and dividers).
 * - `InboxList`: "Needs you" then "Updates", from those two.
 * - `InboxControls`: the sound switch and the Desk/Sleep mode, the bell's former controls.
 * - `InboxTopBar`: the panel's top bar (title or back, the controls, open as a page, close).
 * - `AnswerBar`: the entry's decide bar over the real composer, with the real `QuestionActions`.
 * - `InboxEmpty`: the empty state.
 */
import type { ReactNode } from "react";
import { Briefcase, ChevronDown, ChevronLeft, Inbox as InboxIcon, Maximize2, Volume2, VolumeX, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { QuestionActions } from "@/components/operator/QuestionActions";
import { cn } from "@/lib/utils";

export type InboxKind = "question" | "command" | "vault" | "share" | "takeon" | "job" | "finished" | "reply";

export type InboxItem = {
  id: string;
  kind: InboxKind;
  /** Who asked or reported: an agent, or a person for a share request. */
  from: string;
  /** The avatar's pastel, from the agent's own palette. */
  face: string;
  project: string;
  /** The ask or what happened, in one line. */
  title: string;
  /** The line under it: the first words of the body. */
  preview: string;
  /** Minutes ago. */
  ago: number;
  unread?: boolean;
};

/** One word per kind, in a fixed slot at the row's end (the entry design's "one state word"). */
const KIND_WORD: Record<InboxKind, string> = {
  question: "Question",
  command: "Command",
  vault: "Vault",
  share: "Share",
  takeon: "Take on",
  job: "Job",
  finished: "Finished",
  reply: "Reply",
};

export function agoLabel(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** The sender's mark: an agent's or a person's face, and for a job the jobs' own briefcase (real marks). */
function Face({ item }: { item: InboxItem }) {
  if (item.kind === "job") {
    return (
      <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--tile-chip))] text-muted-foreground [corner-shape:round]">
        <Briefcase className="h-4 w-4" strokeWidth={1.75} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-[#2b2824] [corner-shape:round]"
      style={{ background: item.face }}
    >
      {item.from.slice(0, 1)}
    </span>
  );
}

export function InboxSectionHeader({ title, count, note }: { title: string; count: number; note?: string }) {
  return (
    <div className="flex items-baseline gap-2 px-3 pb-1 pt-4">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
      {note ? <span className="ml-auto text-xs text-muted-foreground">{note}</span> : null}
    </div>
  );
}

/**
 * One row: the unread dot's slot (always kept, so nothing moves when a row is read), the face, then the sender and
 * project on the first line with the kind word and time, the ask on the second. Unread is the Inbox list's own mark: the 8px
 * dot and the subject in semibold. The whole row is the click.
 */
export function InboxRow({ item, needsYou, onOpen }: { item: InboxItem; needsYou: boolean; onOpen?: (id: string) => void }) {
  const unread = item.unread === true;
  return (
    <li className="group relative">
      <button
        type="button"
        onClick={() => onOpen?.(item.id)}
        aria-label={unread ? `Unread: ${item.from}, ${item.title}` : undefined}
        className="flex w-full items-start gap-2 rounded-[10px] py-2.5 pl-1 pr-3 text-left transition-colors duration-150 hover:bg-accent focus-visible:outline-offset-[-2px]"
      >
        <span aria-hidden="true" className="flex h-8 w-2.5 shrink-0 items-center justify-center">
          {unread ? <span className="h-2 w-2 rounded-full bg-foreground [corner-shape:round]" /> : null}
        </span>
        <Face item={item} />
        <span className="ml-1 min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn("truncate text-sm text-foreground", unread ? "font-semibold" : "font-medium")}>{item.from}</span>
            <span className="truncate text-xs text-muted-foreground">{item.project}</span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{KIND_WORD[item.kind]}</span>
            <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{agoLabel(item.ago)}</span>
          </span>
          <span className={cn("mt-0.5 block truncate text-sm", needsYou || unread ? "text-foreground" : "text-muted-foreground")}>
            <span className={unread ? "font-semibold" : undefined}>{item.title}</span>
            <span className="ml-2 text-muted-foreground">{item.preview}</span>
          </span>
        </span>
      </button>
      {/* The divider between rows: one step under the hairline, from the text's edge (ui-surfaces). */}
      <span aria-hidden="true" className="pointer-events-none absolute bottom-0 left-[3.75rem] right-3 border-b border-border group-last:hidden" />
    </li>
  );
}

/** How many rows show before the counted "N more" (ui-design, "Live lists by what matters now": the latest ~24). */
export const INBOX_SHOWN = 24;

export function InboxList({
  needsYou,
  updates,
  onOpen,
  className,
  failed = false,
}: {
  needsYou: readonly InboxItem[];
  updates: readonly InboxItem[];
  onOpen?: (id: string) => void;
  className?: string;
  /** The read failed: the failure alone, never a stale or empty list (ui-design, "A results area says one thing"). */
  failed?: boolean;
}) {
  if (failed) {
    return (
      <div className={cn("px-3 pt-4", className)}>
        <Notice tone="danger" role="alert">
          <NoticeText>Couldn&rsquo;t load the Inbox. Nothing in it is lost; try again in a moment.</NoticeText>
          <NoticeEnd>
            <Button type="button" variant="outline" size="sm">
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      </div>
    );
  }
  if (needsYou.length === 0 && updates.length === 0) return <InboxEmpty />;
  // What needs the operator always shows; updates fill the rest of the ~24, the others wait behind "N more".
  const room = Math.max(0, INBOX_SHOWN - needsYou.length);
  const shownUpdates = updates.slice(0, room);
  const more = updates.length - shownUpdates.length;
  return (
    <div className={cn("pb-4", className)}>
      <section aria-label="Needs you">
        <InboxSectionHeader title="Needs you" count={needsYou.length} />
        {needsYou.length > 0 ? (
          <ul>{needsYou.map((item) => <InboxRow key={item.id} item={item} needsYou onOpen={onOpen} />)}</ul>
        ) : (
          <p className="px-3 py-2 text-sm text-muted-foreground">Nothing needs you right now.</p>
        )}
      </section>
      <section aria-label="Updates" className="mt-2">
        <InboxSectionHeader title="Updates" count={updates.length} />
        <ul>{shownUpdates.map((item) => <InboxRow key={item.id} item={item} needsYou={false} onOpen={onOpen} />)}</ul>
        {more > 0 ? (
          <button
            type="button"
            className="mt-1 flex h-9 w-full items-center gap-1.5 rounded-[10px] pl-[3.75rem] pr-3 text-left text-sm text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
          >
            <span className="tabular-nums">{more} more</span>
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </section>
    </div>
  );
}

export type InboxMode = "desk" | "sleep";

export function InboxControls({ sound, mode, compact = false }: { sound: boolean; mode: InboxMode; compact?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <label className="flex items-center gap-2 text-xs text-foreground">
        {sound ? (
          <Volume2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        ) : (
          <VolumeX className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        )}
        {compact ? <span className="sr-only">Sound</span> : <span>Sound</span>}
        <Switch checked={sound} aria-label="Sound" />
      </label>
      <SegmentedFilter<InboxMode>
        value={mode}
        onChange={() => {}}
        label="Notification mode"
        options={[
          { value: "desk", label: "Desk" },
          { value: "sleep", label: "Sleep" },
        ]}
        onCard
      />
    </div>
  );
}

const ROUND_BUTTON =
  "flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground [corner-shape:round]";

/** The panel's top bar: the title with its count, or the way back to the list; then the controls, the page and close. */
export function InboxTopBar({
  title,
  count,
  back,
  controls,
  page = true,
  close = true,
}: {
  title: ReactNode;
  count?: number;
  back?: boolean;
  controls?: ReactNode;
  page?: boolean;
  close?: boolean;
}) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-2 px-3">
      {back ? (
        <button type="button" className={ROUND_BUTTON} aria-label="Back to the Inbox">
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
      <h2 className={cn("mr-auto flex min-w-0 items-baseline gap-2 truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground", !back && "pl-1")}>
        <span className="truncate">{title}</span>
        {count !== undefined ? <span className="text-xs font-normal tabular-nums text-muted-foreground">{count}</span> : null}
      </h2>
      {controls}
      {page ? (
        <button type="button" className={ROUND_BUTTON} aria-label="Open the Inbox page">
          <Maximize2 className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : null}
      {close ? (
        <button type="button" className={ROUND_BUTTON} aria-label="Close">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The entry's decide bar, docked over the real composer (`Thread`'s `aboveComposer`): the ask in one bold line, what
 * a choice does under it, then the real question buttons with Explain more last.
 */
export function AnswerBar({
  ask,
  note,
  options,
  recommendation,
}: {
  ask: string;
  note: string;
  options: readonly string[];
  recommendation?: string;
}) {
  return (
    <div className="relative mx-auto w-full max-w-[795px] bg-background px-3 pb-2 pt-3">
      {/* The thread ends above the bar under a quiet scroll-edge fade, as it ends above the composer (ui-surfaces, Edges and dividers). */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-full h-6 bg-gradient-to-t from-background to-transparent" />
      <p className="text-sm font-semibold text-foreground">{ask}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>
      <div className="mt-2">
        <QuestionActions
          options={options}
          recommendation={recommendation}
          onAnswer={() => {}}
          explain={{ askedAt: null, ask: async () => ({ ok: true as const }) }}
        />
      </div>
    </div>
  );
}

export function InboxEmpty() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
      <InboxIcon className="h-6 w-6 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <p className="mt-3 text-sm font-medium text-foreground">Nothing needs you</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">Questions, approvals and updates from your agents land here.</p>
    </div>
  );
}
