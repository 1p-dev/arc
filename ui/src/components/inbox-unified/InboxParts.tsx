/**
 * The unified Inbox's own parts, drawn once and used by every form: the panel from the corner's tray icon, the page
 * from the sidebar row and the phone's sheet (the approved mockups, 16 Dec 2026).
 *
 * - `InboxSectionHeader`: a section's one header, a real h2 with its count (ui-design, "one header").
 * - `InboxRow`: one flat row, email-client style: no box per row, dividers between (ui-surfaces, Edges and dividers).
 * - `InboxList`: "Needs you" then "Updates"; or one list (History, Waiting on others).
 * - `InboxControls`: the sound switch (`InboxSoundSwitch`) and the notification mode switch (`InboxModeSwitch`), the
 *   bell's former controls.
 * - `InboxTopBar`: the top bar: the tabs or the way back, the controls, open as a page, close.
 * - `InboxEmpty`: the empty state.
 * - `InboxPickOne`: the wide page's right side with nothing open: the counts and Open the oldest.
 */
import { Fragment, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  Briefcase,
  ChevronDown,
  ChevronLeft,
  Inbox as InboxIcon,
  Loader2,
  Maximize2,
  MoreHorizontal,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { SegmentedFilter, type SegmentedFilterOption } from "@/components/SegmentedFilter";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { agoLabel } from "./inbox-ago";
import { oldestAsk, pickOneSummary, type PickOneItem } from "./inbox-items";
import type { ModeSegment, ModeSwitchModel, ModeSwitchSelection } from "./inbox-mode";

export type InboxAvatar = { id?: string; name?: string; identity?: { avatarUrl?: string } | null; person?: boolean };

export type InboxKind = "question" | "command" | "vault" | "share" | "takeon" | "job" | "finished" | "reply" | "held";

/**
 * How the row's state word is marked: "ask" waits on the operator's answer (a red dot), "working" means the agent is
 * on his reply, "new" a reply he hasn't read, "held" a failed queued message waiting in its chat. Unmarked words are quiet.
 */
export type InboxStateMark = "ask" | "working" | "new" | "updated" | "held";

export type InboxItem = {
  /** Unique across every kind ("entry:<id>", "approval:<id>", ...). */
  id: string;
  kind: InboxKind;
  /** The word in the row's fixed slot, when it isn't the kind's own (a state, or a History outcome). */
  kindWord?: string;
  stateMark?: InboxStateMark;
  /** The entry's display tag ("#release"), in the who line. */
  tag?: string;
  /** The entry's deadline ("Due 22:46", "Due Mon", or "Was due 22:46" once passed), in the who line. */
  due?: string;
  /** Who asked or reported: an agent, or a person for a share request. */
  from: string;
  /** A fill for the sender's initial, when there is one and no picture. */
  face?: string;
  /** The sender as the app draws them: an agent's own picture or its generated face, or a person's. */
  avatar?: InboxAvatar;
  project: string;
  /** The ask or what happened, in one line. */
  title: string;
  /** The line under it: the first words of the body. */
  preview: string;
  /** Minutes ago. */
  ago: number;
  unread?: boolean;
  /** True on Updates notices that offer the row's Dismiss cross. */
  dismissible?: boolean;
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
  held: "Held",
};

/**
 * The sender's mark, shared by the Inbox list (32px) and the opened entry card (24px): an agent's or person's picture
 * with its fallback swap when there is an avatar, else the sender's initial, never a generated face.
 */
export function InboxSenderMark({
  from,
  avatar,
  face,
  size = "md",
}: {
  from: string;
  avatar?: InboxAvatar;
  face?: string;
  size?: "sm" | "md";
}) {
  const box = size === "sm" ? "h-6 w-6" : "h-8 w-8";
  if (avatar) {
    // The app's own face for the sender: an uploaded picture, else the face this instance generates, swapped in if the
    // picture fails (lib/agentAvatar).
    return (
      <img
        aria-hidden="true"
        alt=""
        src={getAgentAvatarUrl(avatar)}
        onError={handleAvatarError(avatar)}
        className={cn(box, "shrink-0 rounded-full bg-[hsl(var(--tile-chip))] object-cover [corner-shape:round]")}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        box,
        "flex shrink-0 items-center justify-center rounded-full font-semibold [corner-shape:round]",
        size === "sm" ? "text-[10px]" : "text-xs",
        face ? "text-[#2b2824]" : "bg-[hsl(var(--tile-chip))] text-foreground",
      )}
      style={face ? { background: face } : undefined}
    >
      {from.trim().slice(0, 1).toUpperCase()}
    </span>
  );
}

/** The sender's mark: an agent's or a person's initial, and for a job the jobs' own briefcase (real marks). */
function Face({ item }: { item: InboxItem }) {
  if (item.kind === "job" || item.kind === "finished") {
    return (
      <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--tile-chip))] text-muted-foreground [corner-shape:round]">
        <Briefcase className="h-4 w-4" strokeWidth={1.75} />
      </span>
    );
  }
  return <InboxSenderMark from={item.from} avatar={item.avatar} face={item.face} size="md" />;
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

/** The row's one state word, in its slot at the title line's end (beside the who line when the row is narrow). */
function RowState({ item, className }: { item: InboxItem; className?: string }) {
  const mark = item.stateMark;
  return (
    <span
      data-inbox-state={mark ?? ""}
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-xs leading-5",
        mark === "held"
          ? "font-medium text-[hsl(var(--tone-warning-fg))]"
          : mark === "ask" || mark === "new"
            ? "font-medium text-foreground"
            : "text-muted-foreground",
        className,
      )}
    >
      {mark === "ask" ? <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--tone-danger))] [corner-shape:round]" /> : null}
      {mark === "held" ? <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--tone-warning))] [corner-shape:round]" /> : null}
      {/* Still, never spinning: nothing moves on an idle page (ui-motion). */}
      {mark === "working" ? <Loader2 aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={2} /> : null}
      {item.kindWord ?? KIND_WORD[item.kind]}
    </span>
  );
}

/** Who sent it, its project, its tag and its deadline, each its own run of text between quiet dots. */
function RowWho({ item, className }: { item: InboxItem; className?: string }) {
  const parts = [item.from, item.project, item.tag, item.due].filter((part): part is string => Boolean(part));
  return (
    <span className={cn("min-w-0 truncate text-xs leading-5 text-muted-foreground", className)}>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 ? <span aria-hidden="true"> · </span> : null}
          <span>{part}</span>
        </Fragment>
      ))}
    </span>
  );
}

/**
 * One row: the unread dot's slot (always kept, so nothing moves when a row is read), the face, then three lines: the
 * title on its own (up to two lines, never cut off by the one-liner) with the state word and age, the one-liner, and
 * who · project · tag · due. Unread is the Inbox list's own mark: the 8px dot and the title in semibold. The whole row
 * is the click.
 *
 * The row sizes itself by its own width (a container query on the row), not the window's, so the same row serves the
 * page, the panel, the phone's sheet and a narrow list beside an open entry: below 30rem the state word sits at the
 * end of the who line and the title takes the first line's width. (The class names are written out in full, as
 * Tailwind finds them only so.)
 */
export function InboxRow({
  item,
  onOpen,
  onDismiss,
  phone = false,
  marked = false,
}: {
  item: InboxItem;
  onOpen?: (id: string) => void;
  onDismiss?: (id: string) => void;
  phone?: boolean;
  /** The row `openInbox(id)` was asked to show: shown selected, and scrolled into view. */
  marked?: boolean;
}) {
  const unread = item.unread === true;
  return (
    <li className="group relative [container-type:inline-size]" data-inbox-row={item.id}>
      <button
        type="button"
        onClick={() => onOpen?.(item.id)}
        aria-label={unread ? `Unread: ${item.from}, ${item.title}` : undefined}
        aria-current={marked ? "true" : undefined}
        ref={marked ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
        className={cn(
          "flex w-full items-start gap-2 rounded-[10px] py-2.5 pl-1 pr-3 text-left transition-colors duration-150 hover:bg-accent focus-visible:outline-offset-[-2px]",
          onDismiss && phone && "pr-11",
          marked && "bg-accent",
        )}
      >
        <span aria-hidden="true" className="flex h-8 w-2.5 shrink-0 items-center justify-center">
          {unread ? <span className="h-2 w-2 rounded-full bg-foreground [corner-shape:round]" /> : null}
        </span>
        <Face item={item} />
        <span className="ml-1 grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-3">
          <span
            data-inbox-title=""
            className={cn(
              "col-[1/2] row-[1] line-clamp-2 text-sm leading-5 text-foreground [overflow-wrap:anywhere] [@container(max-width:30rem)]:col-[1/3]",
              unread ? "font-semibold" : "font-medium",
            )}
          >
            {item.title}
          </span>
          <RowState
            item={item}
            className="col-[2/3] row-[1] [@container(max-width:30rem)]:col-[2/4] [@container(max-width:30rem)]:row-[3] [@container(max-width:30rem)]:mt-0.5 [@container(max-width:30rem)]:justify-self-end"
          />
          <span className={cn("col-[3/4] row-[1] w-8 text-right text-xs leading-5 tabular-nums text-muted-foreground", onDismiss && !phone && "group-hover:invisible group-focus-within:invisible")}>{agoLabel(item.ago)}</span>
          {item.preview ? (
            <span data-inbox-line="" className="col-[1/4] row-[2] mt-0.5 truncate text-sm leading-5 text-muted-foreground">
              {item.preview}
            </span>
          ) : null}
          <RowWho item={item} className="col-[1/4] row-[3] mt-0.5 [@container(max-width:30rem)]:col-[1/2]" />
        </span>
      </button>
      {onDismiss ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          title="Dismiss"
          aria-label={`Dismiss ${item.title}`}
          onClick={() => onDismiss(item.id)}
          className={cn(
            "absolute right-1 top-1/2 -translate-y-1/2 rounded-full text-muted-foreground hover:bg-background/80 hover:text-foreground",
            phone
              ? "h-11 w-11 opacity-100"
              : "pointer-events-none right-3.5 top-1.5 h-7 w-7 translate-y-0 bg-accent/95 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100",
          )}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      ) : null}
      {/* The divider between rows: one step under the hairline, from the text's edge (ui-surfaces). */}
      <span aria-hidden="true" className="pointer-events-none absolute bottom-0 left-[3.75rem] right-3 border-b border-border group-last:hidden" />
    </li>
  );
}

/** How many rows show before the counted "N more" (ui-design, "Live lists by what matters now": the latest ~24). */
export const INBOX_SHOWN = 24;

/** The failure alone, never a stale or empty list (ui-design, "A results area says one thing"). */
function InboxFailed({ onRetry, className }: { onRetry?: () => void; className?: string }) {
  return (
    <div className={cn("px-3 pt-4", className)}>
      <Notice tone="danger" role="alert">
        <NoticeText>Couldn&rsquo;t load the Inbox. Nothing in it is lost; try again in a moment.</NoticeText>
        <NoticeEnd>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        </NoticeEnd>
      </Notice>
    </div>
  );
}

function MoreRows({ count, onShow }: { count: number; onShow: () => void }) {
  return (
    <button
      type="button"
      onClick={onShow}
      className="mt-1 flex h-9 w-full items-center gap-1.5 rounded-[10px] pl-[3.75rem] pr-3 text-left text-sm text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
    >
      <span className="tabular-nums">{count} more</span>
      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
}

export function InboxList({
  needsYou,
  updates,
  onOpen,
  onDismiss,
  phone = false,
  markedId,
  className,
  failed = false,
  onRetry,
  loading = false,
}: {
  needsYou: readonly InboxItem[];
  updates: readonly InboxItem[];
  onOpen?: (id: string) => void;
  onDismiss?: (id: string) => void;
  phone?: boolean;
  markedId?: string | null;
  className?: string;
  failed?: boolean;
  onRetry?: () => void;
  /** Nothing read yet: draw nothing rather than claim it is empty. */
  loading?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  if (failed) return <InboxFailed onRetry={onRetry} className={className} />;
  if (loading && needsYou.length === 0 && updates.length === 0) return <div className={className} aria-busy="true" />;
  if (needsYou.length === 0 && updates.length === 0) return <InboxEmpty />;
  // What needs the operator always shows; updates fill the rest of the ~24, the others wait behind "N more".
  const room = Math.max(0, INBOX_SHOWN - needsYou.length);
  const shownUpdates = showAll ? updates : updates.slice(0, room);
  const more = updates.length - shownUpdates.length;
  return (
    <div className={cn("pb-4", className)}>
      <section aria-label="Needs you">
        <InboxSectionHeader title="Needs you" count={needsYou.length} />
        {needsYou.length > 0 ? (
          <ul>
            {needsYou.map((item) => (
              <InboxRow key={item.id} item={item} onOpen={onOpen} marked={item.id === markedId} />
            ))}
          </ul>
        ) : (
          <p className="px-3 py-2 text-sm text-muted-foreground">Nothing needs you right now.</p>
        )}
      </section>
      <section aria-label="Updates" className="mt-2">
        <InboxSectionHeader title="Updates" count={updates.length} />
        <ul>
          {shownUpdates.map((item) => (
            <InboxRow key={item.id} item={item} onOpen={onOpen} onDismiss={item.dismissible ? onDismiss : undefined} phone={phone} marked={item.id === markedId} />
          ))}
        </ul>
        {more > 0 ? <MoreRows count={more} onShow={() => setShowAll(true)} /> : null}
      </section>
    </div>
  );
}

/**
 * One list without sections: History (the outcome in the kind's slot) and Waiting on others (read-only asks to
 * someone else). The same rows; "Load more" reads the next page.
 */
export function InboxPlainList({
  title,
  items,
  onOpen,
  markedId,
  emptyText,
  failed = false,
  onRetry,
  loading = false,
  hasMore = false,
  onLoadMore,
  className,
}: {
  title: string;
  items: readonly InboxItem[];
  onOpen?: (id: string) => void;
  markedId?: string | null;
  emptyText: string;
  failed?: boolean;
  onRetry?: () => void;
  loading?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  className?: string;
}) {
  if (failed) return <InboxFailed onRetry={onRetry} className={className} />;
  if (loading && items.length === 0) return <div className={className} aria-busy="true" />;
  return (
    <div className={cn("pb-4", className)}>
      <section aria-label={title}>
        <InboxSectionHeader title={title} count={items.length} />
        {items.length > 0 ? (
          <ul>
            {items.map((item) => (
              <InboxRow key={item.id} item={item} onOpen={onOpen} marked={item.id === markedId} />
            ))}
          </ul>
        ) : (
          <p className="px-3 py-2 text-sm text-muted-foreground">{emptyText}</p>
        )}
        {hasMore ? (
          <button
            type="button"
            onClick={onLoadMore}
            className="mt-1 flex h-9 w-full items-center gap-1.5 rounded-[10px] pl-[3.75rem] pr-3 text-left text-sm text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
          >
            Load more
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </section>
    </div>
  );
}

/** The sound switch. `wordless` leaves its word to a screen reader and its icon to the eye. */
export function InboxSoundSwitch({ sound, onSound, wordless = false }: { sound: boolean; onSound: (on: boolean) => void; wordless?: boolean }) {
  return (
    <label className="flex shrink-0 items-center gap-2 text-xs text-foreground" title={wordless ? "Sound" : undefined}>
      {sound ? (
        <Volume2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      ) : (
        <VolumeX className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      )}
      {wordless ? <span className="sr-only">Sound</span> : <span>Sound</span>}
      <Switch checked={sound} onCheckedChange={(on) => onSound(Boolean(on))} aria-label="Sound" />
    </label>
  );
}

/**
 * The Inbox notification mode switch. Its segments are the operator's own day mode (named as it is named, e.g.
 * "Desk"), Away (when present on the install) and Sleep (`inbox-mode.ts`). Every other mode, and the alert
 * settings, are in the ⋯ menu.
 */
export function InboxModeSwitch({
  mode,
  onMode,
  onOpenAlertSettings,
  menu = true,
  sound,
}: {
  mode: ModeSwitchModel;
  onMode: (modeId: string) => void | boolean | Promise<void | boolean>;
  onOpenAlertSettings?: () => void;
  /** False on the phone, where the strip's one overflow menu is the only one: no second ⋯ for modes. */
  menu?: boolean;
  /** The sound, when its switch has no room beside this: the menu holds it. */
  sound?: { on: boolean; onChange: (on: boolean) => void };
}) {
  const lastTouchRef = useRef(false);
  const onPointerDownCapture = (event: { pointerType: string }) => {
    lastTouchRef.current = event.pointerType === "touch";
  };
  const onKeyDownCapture = () => {
    lastTouchRef.current = false;
  };
  const choose = (segment: ModeSegment) => {
    const byTouch = lastTouchRef.current;
    lastTouchRef.current = false;
    const res = onMode(segment.modeId);
    if (!byTouch) return;
    if (res && typeof (res as PromiseLike<unknown>).then === "function") {
      void (res as PromiseLike<unknown>).then((ok) => ok !== false && toast(segment.description));
    } else if (res !== false) {
      toast(segment.description);
    }
  };
  const options: SegmentedFilterOption<ModeSwitchSelection>[] = mode.away
    ? [
        { value: "day", label: mode.day.label, truncate: true, tooltip: mode.day.description, className: "max-w-[6.5rem]" },
        { value: "away", label: mode.away.label, tooltip: mode.away.description, className: "shrink-0 whitespace-nowrap" },
        { value: "sleep", label: mode.sleep.label, tooltip: mode.sleep.description, className: "shrink-0 whitespace-nowrap" },
      ]
    : [
        { value: "day", label: mode.day.label, truncate: true, tooltip: mode.day.description, className: "max-w-[9rem]" },
        { value: "sleep", label: mode.sleep.label, tooltip: mode.sleep.description, className: "shrink-0 whitespace-nowrap" },
      ];
  return (
    <div className="flex min-w-0 max-w-full items-center gap-1.5" onPointerDownCapture={onPointerDownCapture} onKeyDownCapture={onKeyDownCapture}>
      <SegmentedFilter<ModeSwitchSelection>
        value={mode.selected}
        onChange={(next) => choose(next === "sleep" ? mode.sleep : next === "away" && mode.away ? mode.away : mode.day)}
        label="Notification mode"
        options={options}
        className="min-w-0 max-w-full"
        itemClassName="px-2.5"
        onCard
      />
      {menu && (sound || mode.others.length > 0 || onOpenAlertSettings) ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={ROUND_BUTTON} aria-label={sound ? "Sound and more modes" : "More modes"}>
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onPointerDownCapture={onPointerDownCapture} onKeyDownCapture={onKeyDownCapture}>
            {sound ? (
              <>
                <DropdownMenuCheckboxItem checked={sound.on} onCheckedChange={(on) => sound.onChange(Boolean(on))}>
                  Sound
                </DropdownMenuCheckboxItem>
                {mode.others.length > 0 || onOpenAlertSettings ? <DropdownMenuSeparator /> : null}
              </>
            ) : null}
            {mode.others.map((other) => (
              <DropdownMenuItem key={other.modeId} onSelect={() => choose(other)}>
                {other.label}
              </DropdownMenuItem>
            ))}
            {onOpenAlertSettings ? (
              <>
                {mode.others.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem onSelect={onOpenAlertSettings}>Alert settings</DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

/** The two together, as the panel, the phone's sheet and the page of one column have them. */
export function InboxControls({
  sound,
  onSound,
  mode,
  onMode,
  onOpenAlertSettings,
  compact = false,
}: {
  sound: boolean;
  onSound: (on: boolean) => void;
  mode: ModeSwitchModel | null;
  onMode: (modeId: string) => void | boolean | Promise<void | boolean>;
  onOpenAlertSettings?: () => void;
  compact?: boolean;
}) {
  return (
    <div className="flex min-w-0 max-w-full items-center gap-3">
      <InboxSoundSwitch sound={sound} onSound={onSound} wordless={compact} />
      {mode ? <InboxModeSwitch mode={mode} onMode={onMode} onOpenAlertSettings={onOpenAlertSettings} menu={!compact} /> : null}
    </div>
  );
}

const ROUND_BUTTON =
  "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground [corner-shape:round]";

/**
 * The top bar: on the list, the tabs (Inbox, History, and Waiting on others when there are any); on an open item, the
 * way back and its title. Then the controls, open as a page, and close.
 */
export function InboxTopBar({
  title,
  tabs,
  onBack,
  controls,
  wrapControls = false,
  clearsSidebarIcon = false,
  onOpenPage,
  onClose,
}: {
  title?: ReactNode;
  tabs?: ReactNode;
  onBack?: () => void;
  controls?: ReactNode;
  /** On the phone page, let the controls wrap under the title so the title keeps its own row. */
  wrapControls?: boolean;
  /** True when the list sits in the desktop page frame's list place beside the app rail, clearing the top-left sidebar icon. */
  clearsSidebarIcon?: boolean;
  onOpenPage?: () => void;
  onClose?: () => void;
}) {
  return (
    <div
      data-inbox-top-bar-row={wrapControls ? "wrap" : "single"}
      data-clears-sidebar-icon={clearsSidebarIcon ? "" : undefined}
      className={cn(
        "flex shrink-0 items-center gap-2",
        clearsSidebarIcon ? "h-[52px] pl-12 pr-3" : "px-3",
        !clearsSidebarIcon && (wrapControls ? "min-h-14 flex-wrap py-2 sm:h-14 sm:flex-nowrap sm:py-0" : "h-14"),
      )}
    >
      {onBack ? (
        <button type="button" className={ROUND_BUTTON} aria-label="Back to the Inbox" onClick={onBack}>
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
      {tabs ? (
        <div className="mr-auto min-w-0 flex-1">{tabs}</div>
      ) : (
        <h2
          className={cn(
            "mr-auto min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground",
            !onBack && "pl-1",
            wrapControls && "flex-1 sm:flex-initial",
          )}
        >
          {title}
        </h2>
      )}
      {controls ? (
        wrapControls ? (
          <div data-inbox-top-bar-controls="" className="flex w-full items-center sm:w-auto">
            {controls}
          </div>
        ) : (
          controls
        )
      ) : null}
      {onOpenPage ? (
        <button type="button" className={ROUND_BUTTON} aria-label="Open the Inbox page" onClick={onOpenPage}>
          <Maximize2 className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : null}
      {onClose ? (
        <button type="button" className={ROUND_BUTTON} aria-label="Close" onClick={onClose}>
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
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

/**
 * The wide page's right side with nothing open: the counts and Open the oldest. Nothing opens by itself, since opening
 * an entry marks it read before he has looked at it.
 */
export function InboxPickOne({ items, onOpen }: { items: readonly PickOneItem[]; onOpen: (id: string) => void }) {
  const summary = pickOneSummary(items);
  const oldest = oldestAsk(items);
  return (
    <div data-inbox-pick-one="" className="flex h-full flex-col items-center justify-center px-8 text-center">
      <InboxIcon className="h-6 w-6 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <p className="mt-3 text-sm font-medium text-foreground">{summary || "Nothing open"}</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">
        {oldest ? "Pick one on the left. Nothing opens by itself, so nothing is marked read before you look." : "Pick one on the left to read it here."}
      </p>
      {oldest ? (
        <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => onOpen(oldest.id)}>
          Open the oldest
        </Button>
      ) : null}
    </div>
  );
}
