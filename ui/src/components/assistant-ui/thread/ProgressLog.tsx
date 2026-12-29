// The progress log: everything the progress line showed while a reply ran,
// opened from a chevron in the reply's footer. A quiet panel in the page's
// own surfaces and face (operator, 2026-09-06: a console look was "a bit
// much"): one line per step, notes as the agent's own words, thoughts as the
// thinking itself, the thing each step names in its kind's colour, and each
// tool step opening to labelled Args and Result boxes, which alone keep the
// mono face since they are code. The CLI console keeps its panel in the
// message body, so its row here carries no second copy.

import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowUp,
  Ban,
  Brain,
  Check,
  ChevronDown,
  FileWarning,
  History,
  Loader2,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { ChatHistoryOmissionNotice } from "@/components/chat/ChatHistoryOmissionNotice";
import { TodoItems } from "@/components/chat/TodoItems";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { useSurfacePress } from "@/hooks/useSurfacePress";
import { scrollerOf } from "@/lib/keep-in-place";
import { isToolResultOmission } from "@/lib/tool-result-omission";
import { parseToolsLoadResult } from "@/lib/tools-loaded";
import type { ProgressEntry, ProgressToolRef } from "@/lib/progress-entries";
import { cn } from "@/lib/utils";
import { PROGRESS_HINT_LINE_CLASS, PROGRESS_HINT_SEPARATOR, splitProgressLabel } from "@/lib/progress-hints";
import { ThreadScrollControllerContext } from "./contexts";
import { AnimatedCollapse, CopyablePre } from "./disclosure";
import {
  PROGRESS_LOG_TOP_GAP_PX,
  deriveProgressLogCloseScrollTarget,
  deriveProgressLogScrollState,
  type ProgressLogScrollState,
} from "./progress-log-scroll";
import { maskSecrets } from "./utils";

export function ProgressLogToggle({
  count,
  reminderCount = 0,
  open,
  onToggle,
  controlsId,
  className,
}: {
  count: number;
  reminderCount?: number;
  open: boolean;
  onToggle: () => void;
  controlsId: string;
  className?: string;
}) {
  const label =
    count > 0 || reminderCount === 0
      ? `${count} ${count === 1 ? "step" : "steps"}`
      : `${reminderCount} ${reminderCount === 1 ? "reminder" : "reminders"}`;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={controlsId}
      aria-label={`${open ? "Hide" : "Show"} what happened (${label})`}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground",
        className,
      )}
    >
      <ChevronDown
        className={cn("h-3.5 w-3.5 transition-transform duration-200", open && "rotate-180")}
        aria-hidden="true"
      />
      <span className="tabular-nums">{label}</span>
    </button>
  );
}

const ROW = "flex items-start gap-2 py-0.5 leading-relaxed";

/** A step's words: the verb, then the thing it names in its kind's colour. */
function EntryLabel({ entry, className }: { entry: ProgressEntry; className?: string }) {
  const parts = splitProgressLabel(entry.label, entry.verb, entry.hint);
  if (!parts) return <span className={className}>{entry.label}</span>;
  return (
    <span className={className}>
      {parts.verb}
      <span className="text-muted-foreground/60">{PROGRESS_HINT_SEPARATOR}</span>
      <span className={cn("font-medium", PROGRESS_HINT_LINE_CLASS[parts.hint.kind])} data-hint={parts.hint.kind}>
        {parts.hint.text}
      </span>
      {parts.suffix}
    </span>
  );
}
const ROW_ICON = "mt-[3px] h-3 w-3 shrink-0";

export function StatusMark({ status, refusal }: { status: ProgressEntry["status"]; refusal?: ProgressEntry["refusal"] }) {
  if (status === "failed" && refusal?.kind === "confirm_required") {
    return (
      <span
        data-tool-status="confirm_required"
        className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400"
      >
        <AlertCircle className="h-3 w-3" aria-hidden="true" />
        needs confirmation
      </span>
    );
  }
  if (status === "failed" && refusal?.kind === "refused") {
    return (
      <span
        data-tool-status="refused"
        className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400"
      >
        <Ban className="h-3 w-3" aria-hidden="true" />
        refused
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-destructive">
        <X className="h-3 w-3" aria-hidden="true" />
        failed
      </span>
    );
  }
  if (status === "running") {
    return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" aria-label="running" />;
  }
  return <Check className="h-3 w-3 shrink-0 text-emerald-500 dark:text-emerald-400" aria-label="done" />;
}

/** The agent's own words, as it wrote them. */
function NoteRow({ entry }: { entry: ProgressEntry }) {
  return (
    <div className={cn(ROW, "text-foreground")}>
      <Sparkles className={cn(ROW_ICON, "text-muted-foreground")} aria-hidden="true" />
      <EntryLabel entry={entry} className="min-w-0 break-words" />
    </div>
  );
}

/** A thought is the thinking itself, quoted, in italics, with its markdown. */
function ThoughtRow({ entry }: { entry: ProgressEntry }) {
  const text = maskSecrets((entry.text ?? entry.label).trim());
  return (
    <div className={cn(ROW, "text-muted-foreground")}>
      <Brain className={cn(ROW_ICON, "text-muted-foreground/70")} aria-hidden="true" />
      <div
        data-testid="progress-thought"
        // The panel's own 13px, not the prose plugin's size scale: the
        // thought reads at the same size as the rows around it.
        className="prose dark:prose-invert min-w-0 max-w-none text-[13px] italic leading-relaxed text-muted-foreground prose-p:my-0.5 prose-p:text-[13px] prose-p:leading-relaxed prose-strong:text-foreground/80 prose-headings:my-1 prose-headings:text-[13px] prose-headings:font-semibold prose-headings:text-foreground/80 prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-li:text-[13px] prose-code:text-[12px] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
      >
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={OUTSIDE_LINK_COMPONENTS}>{`“${text}”`}</ReactMarkdown>
      </div>
    </div>
  );
}

/** A CLI console run: its panel is in the message body. */
function ConsoleRow({ entry }: { entry: ProgressEntry }) {
  return (
    <div>
      <div className={cn(ROW, "text-foreground/80")}>
        <Terminal className={cn(ROW_ICON, "text-muted-foreground/70")} aria-hidden="true" />
        <EntryLabel entry={entry} className="min-w-0 truncate" />
        <StatusMark status={entry.status} refusal={entry.refusal} />
        <span className="text-[11px] text-muted-foreground">shown above</span>
      </div>
      {entry.refusal?.reason && (
        <p data-tool-refusal-reason className="ml-5 -mt-0.5 pb-1 text-xs leading-snug text-muted-foreground break-words">
          {maskSecrets(entry.refusal.reason)}
        </p>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-1.5">
      <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

// A filled well with no edge of its own: the log is the box. Its fill is the one a step's text has elsewhere in the
// chat, so it can be told from the log in both themes. The clear border keeps its size as it was.
const PRE = "rounded-md border border-transparent bg-muted p-2 font-mono text-[12px] leading-relaxed text-foreground/90";

/** The agent's own to-do list as the step left it, with the rows a list in a reply has. */
function OwnTodoDetail({ items }: { items: NonNullable<ProgressToolRef["ownTodos"]> }) {
  return (
    <div className="ml-5 pb-1">
      {items.length > 0 ? (
        <div className="ui-card">
          <TodoItems items={items} label="Its own to-do list" textClass="text-[13px]" />
        </div>
      ) : (
        <p className="text-muted-foreground">The list is empty.</p>
      )}
    </div>
  );
}

function ToolDetail({ tool, status }: { tool: ProgressToolRef; status: ProgressEntry["status"] }) {
  const omission = isToolResultOmission(tool.result) ? tool.result : null;
  const loaded =
    tool.toolName === "tools_load" && status !== "failed" && !omission
      ? parseToolsLoadResult(tool.result)
      : null;
  const argsText =
    tool.args && Object.keys(tool.args).length > 0
      ? maskSecrets(JSON.stringify(tool.args, null, 2))
      : "";
  const resultText =
    tool.result != null && !omission && !loaded
      ? maskSecrets(typeof tool.result === "string" ? tool.result : JSON.stringify(tool.result, null, 2))
      : "";

  return (
    <div className="ml-5 pb-1">
      {loaded && (
        <Section title="Tools loaded">
          <div className="text-[13px] text-foreground/80">
            {loaded.toolsets.length > 0 && <p>{loaded.toolsets.join(", ")}</p>}
            {loaded.tools.length > 0 && <p>{loaded.tools.join(", ")}</p>}
            {loaded.toolsets.length === 0 && loaded.tools.length === 0 && (
              <p className="text-muted-foreground">Nothing new was attached.</p>
            )}
          </div>
        </Section>
      )}
      {argsText && (
        <Section title="Args">
          <CopyablePre text={argsText} className={PRE} />
        </Section>
      )}
      {omission && (
        <Section title="Result">
          <ChatHistoryOmissionNotice subject="result" bytes={omission.bytes} />
        </Section>
      )}
      {resultText && (
        <Section title="Result">
          <CopyablePre text={resultText} sizeBadge className={cn(PRE, "max-h-[240px] overflow-y-auto")} />
        </Section>
      )}
    </div>
  );
}

/**
 * A tool step: the line, opening to its detail. Every row starts at the same
 * left edge; a row that opens says so with a chevron on the right.
 */
function ToolRow({ entry }: { entry: ProgressEntry }) {
  const [open, setOpen] = useState(false);
  // Once opened, keep the detail mounted so the slide shut can play.
  const [everOpened, setEverOpened] = useState(false);
  const tool = entry.tool;
  const omission = tool && isToolResultOmission(tool.result);
  const openable = Boolean(tool);
  const rowContent = (
    <>
      <Wrench className={cn(ROW_ICON, "text-muted-foreground/70")} aria-hidden="true" />
      <EntryLabel entry={entry} className="min-w-0 truncate" />
      {openable && (
        // Right beside the words it opens, not at the row's far end.
        <ChevronDown
          className={cn(ROW_ICON, "text-muted-foreground/70 transition-transform", open && "rotate-180")}
          aria-hidden="true"
        />
      )}
      <span className="flex-1" />
      {omission && (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[hsl(var(--tone-warning-fg))]">
          <FileWarning className="h-3 w-3" aria-hidden="true" />
          result not displayed
        </span>
      )}
      <StatusMark status={entry.status} refusal={entry.refusal} />
    </>
  );
  return (
    <div>
      {openable ? (
        <button
          type="button"
          onClick={() => {
            if (!open) setEverOpened(true);
            setOpen((value) => !value);
          }}
          aria-expanded={open}
          className={cn(ROW, "w-full cursor-pointer text-left text-foreground/80 hover:text-foreground")}
        >
          {rowContent}
        </button>
      ) : (
        <div className={cn(ROW, "w-full text-left text-foreground/80")}>{rowContent}</div>
      )}
      {entry.refusal?.reason && (
        <p data-tool-refusal-reason className="ml-5 -mt-0.5 pb-1 text-xs leading-snug text-muted-foreground break-words">
          {maskSecrets(entry.refusal.reason)}
        </p>
      )}
      {tool && everOpened && (
        <AnimatedCollapse open={open} slideOnMount>
          {tool.ownTodos ? <OwnTodoDetail items={tool.ownTodos} /> : <ToolDetail tool={tool} status={entry.status} />}
        </AnimatedCollapse>
      )}
    </div>
  );
}

export function ProgressLogRow({ entry }: { entry: ProgressEntry }) {
  if (entry.kind === "note") return <NoteRow entry={entry} />;
  if (entry.kind === "thinking") return <ThoughtRow entry={entry} />;
  if (entry.tool?.inlineDetail) return <ConsoleRow entry={entry} />;
  return <ToolRow entry={entry} />;
}

const INITIAL_SCROLL_STATE: ProgressLogScrollState = {
  reserveArrowSlot: false,
  showScrollTop: false,
};

function scrollTargetIntoScroller(scroller: HTMLElement, target: HTMLElement, topGapPx: number): void {
  const viewportTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
  const targetTop = target.getBoundingClientRect().top;
  scroller.scrollTop = Math.max(0, Math.round(scroller.scrollTop + targetTop - viewportTop - topGapPx));
}

export function ProgressLog({
  entries,
  open,
  id,
  onClose,
  live = false,
  tail,
  rules,
  reminderCount = 0,
  trailingReminders,
}: {
  entries: readonly ProgressEntry[];
  open: boolean;
  id: string;
  /** The header and panel body close the panel when this is given. */
  onClose?: () => void;
  /**
   * What the run is doing beyond its last step, live: the line's transient
   * tail ("Thinking", "Writing", "In progress"). Shown as a last, muted row
   * while the panel is live, never part of the record.
   */
  tail?: ProgressEntry;
  /**
   * The reply is still running: the panel is "What's happening", filling as
   * the steps land, and wears the app's rotating border while it does
   * (operator, 2026-09-06). Settled, it is "What happened".
   */
  live?: boolean;
  /** A turn's log: a node drawn before the entry with the id, where one reply's steps end and the next one's start. */
  rules?: ReadonlyMap<string, ReactNode>;
  /** Count of agent-set timer reminders folded into this log, shown in the panel header. */
  reminderCount?: number;
  /** Any reminders not attached to a step rule (trailing or from a 0-step turn). */
  trailingReminders?: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const headerButtonRef = useRef<HTMLButtonElement>(null);
  const upButtonRef = useRef<HTMLButtonElement>(null);
  const threadScroll = useContext(ThreadScrollControllerContext);

  const [prevOpen, setPrevOpen] = useState(open);
  const [holdClose, setHoldClose] = useState<false | "in-range">(false);
  const [scrollState, setScrollState] = useState<ProgressLogScrollState>(INITIAL_SCROLL_STATE);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setHoldClose(false);
    else if (scrollState.showScrollTop) setScrollState((current) => ({ ...current, showScrollTop: false }));
  }

  const scrollElement = useCallback(
    (target: HTMLElement, topGapPx: number) => {
      if (threadScroll) {
        threadScroll.scrollToElement(target, { topGapPx });
        return;
      }
      const scroller = scrollerOf(target);
      if (scroller) scrollTargetIntoScroller(scroller, target, topGapPx);
    },
    [threadScroll],
  );

  const handleClose = useCallback(() => {
    if (!open || !onClose) return;
    const panel = panelRef.current;
    if (panel) {
      const scroller = threadScroll?.getViewport() ?? scrollerOf(panel);
      if (scroller) {
        const isDocument = scroller === document.scrollingElement;
        const viewportRect = scroller.getBoundingClientRect();
        const viewportTop = isDocument ? 0 : viewportRect.top;
        const viewportHeight = isDocument
          ? window.innerHeight || scroller.clientHeight
          : scroller.clientHeight || viewportRect.bottom - viewportRect.top;
        const offset = threadScroll?.offsetOf(panel) ?? 0;
        const panelTop = panel.getBoundingClientRect().top - offset;
        const messageEl = panel.closest<HTMLElement>("[data-message-id]");
        const messageTop =
          messageEl && scroller.contains(messageEl) ? messageEl.getBoundingClientRect().top - offset : null;
        const closeScroll = deriveProgressLogCloseScrollTarget({
          panelTop,
          messageTop,
          viewportTop,
          viewportHeight,
        });
        if (closeScroll) {
          const targetEl = closeScroll.target === "message" && messageEl ? messageEl : panel;
          scrollElement(targetEl, closeScroll.topGapPx);
          setHoldClose("in-range");
        } else if (threadScroll && !threadScroll.isFollowing()) {
          setHoldClose("in-range");
        } else {
          setHoldClose(false);
        }
      }
    }
    onClose();
  }, [open, onClose, threadScroll, scrollElement]);

  // A click or tap anywhere on the open panel closes it; links, buttons,
  // openable steps, scrollbars, selection drags and scroll swipes keep their
  // own jobs (shared with ShowMoreClamp via useSurfacePress).
  useSurfacePress({
    surfaceRef: panelRef,
    enabled: open && Boolean(onClose),
    onPress: handleClose,
  });

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    const scroller = threadScroll?.getViewport() ?? scrollerOf(panel);
    if (!scroller) return;
    const isDocument = scroller === document.scrollingElement;

    const update = () => {
      const rows = rowsRef.current;
      const offset = threadScroll?.offsetOf(panel) ?? 0;
      const panelRect = panel.getBoundingClientRect();
      const viewportRect = scroller.getBoundingClientRect();
      const viewportTop = isDocument ? 0 : viewportRect.top;
      const viewportHeight = isDocument
        ? window.innerHeight || scroller.clientHeight
        : scroller.clientHeight || viewportRect.bottom - viewportRect.top;
      const next = deriveProgressLogScrollState({
        viewportTop,
        viewportHeight,
        panelTop: panelRect.top - offset,
        panelBottom: panelRect.bottom - offset,
        rowsHeight: rows ? rows.getBoundingClientRect().height : 0,
      });
      setScrollState((current) =>
        current.reserveArrowSlot === next.reserveArrowSlot && current.showScrollTop === next.showScrollTop
          ? current
          : next,
      );
    };

    update();
    const scrollTarget: EventTarget = isDocument ? window : scroller;
    scrollTarget.addEventListener("scroll", update, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(update);
      if (rowsRef.current) ro.observe(rowsRef.current);
      ro.observe(scroller);
    }
    return () => {
      scrollTarget.removeEventListener("scroll", update);
      ro?.disconnect();
    };
  }, [open, threadScroll]);

  // Keep keyboard focus off the up-arrow once scrolling brings the top back into view.
  useLayoutEffect(() => {
    if (scrollState.showScrollTop) return;
    const up = upButtonRef.current;
    if (!up || up.ownerDocument.activeElement !== up) return;
    if (headerButtonRef.current) headerButtonRef.current.focus({ preventScroll: true });
    else up.blur();
  }, [scrollState.showScrollTop]);

  const scrollToPanelTop = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const up = upButtonRef.current;
    if (up && up.ownerDocument.activeElement === up) {
      if (headerButtonRef.current) headerButtonRef.current.focus({ preventScroll: true });
      else up.blur();
    }
    scrollElement(panel, PROGRESS_LOG_TOP_GAP_PX);
  }, [scrollElement]);

  const count = entries.length;
  const title = live ? "What's happening" : "What happened";
  const header = (
    <>
      <History className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="text-foreground">{title}</span>
      {count > 0 && (
        <>
          <span className="text-muted-foreground/60">·</span>
          <span className="tabular-nums text-muted-foreground">
            {count} {count === 1 ? "step" : "steps"}
          </span>
        </>
      )}
      {reminderCount > 0 && (
        <>
          <span className="text-muted-foreground/60">·</span>
          <span className="tabular-nums text-muted-foreground" data-progress-log-reminders={reminderCount}>
            {reminderCount} {reminderCount === 1 ? "reminder" : "reminders"}
          </span>
        </>
      )}
      {onClose && <ChevronDown className="ml-auto h-3.5 w-3.5 rotate-180 text-muted-foreground" aria-hidden="true" />}
    </>
  );
  const headerClass = "flex w-full items-center gap-2 border-b border-border/60 bg-muted/50 px-3 py-2 text-left text-xs font-medium";
  return (
    <AnimatedCollapse open={open} slideOnMount hold={holdClose}>
      {/* The glow is an overlay ring 2 px outside the panel (search-border-glow),
          so the wrapper keeps 2 px of margin for it to show inside the slide. */}
      <div className={cn("m-0.5 mb-2 rounded-xl", live && "search-border-glow")} data-progress-log-live={live || undefined}>
        <div
          ref={panelRef}
          id={id}
          role="region"
          aria-label={title}
          className="overflow-clip rounded-xl border border-border/70 bg-muted/30 shadow-sm dark:bg-muted/20"
        >
          {onClose ? (
            <button
              ref={headerButtonRef}
              type="button"
              onClick={handleClose}
              aria-label={`Hide ${live ? "what's happening" : "what happened"}`}
              className={cn(headerClass, "cursor-pointer transition-colors hover:bg-muted/70")}
            >
              {header}
            </button>
          ) : (
            <div className={headerClass}>{header}</div>
          )}
          <div className="px-3 py-2 text-[13px]">
            <div ref={rowsRef} data-progress-log-rows>
              {entries.map((entry) => (
                <Fragment key={entry.id}>
                  {rules?.get(entry.id)}
                  <ProgressLogRow entry={entry} />
                </Fragment>
              ))}
              {trailingReminders}
              {live && tail && (
                // The run beyond its steps: "Thinking" before the first one,
                // "Writing" while the answer streams.
                <p className={cn(ROW, "italic text-muted-foreground")} data-progress-tail={tail.id}>
                  <Loader2
                    className={cn(ROW_ICON, "animate-spin motion-reduce:animate-none", tail.status === "failed" ? "text-destructive" : "text-muted-foreground/70")}
                    aria-hidden="true"
                  />
                  <span className="min-w-0">{tail.label}</span>
                </p>
              )}
            </div>
            {scrollState.reserveArrowSlot && (
              // In-flow row below the last step so the button never covers the last
              // row's words or status mark, sticky above the 38 px thread jump pills
              // and composer without doubling mobile/squeezed viewport bottom padding.
              <div
                data-progress-log-scroll-top-slot
                className="pointer-events-none sticky bottom-[var(--thread-sticky-bottom,2rem)] z-10 flex justify-end pt-2"
              >
                <button
                  ref={upButtonRef}
                  type="button"
                  onClick={scrollToPanelTop}
                  aria-label="Scroll to top of steps"
                  title="Scroll to top of steps"
                  aria-hidden={!scrollState.showScrollTop}
                  tabIndex={scrollState.showScrollTop ? 0 : -1}
                  className={cn(
                    "inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[hsl(var(--button-border))] bg-card text-foreground shadow-raised hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                    "transition-[transform,opacity] duration-200 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1),cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-opacity",
                    scrollState.showScrollTop
                      ? "scale-100 opacity-100 translate-y-0 pointer-events-auto"
                      : "scale-50 opacity-0 translate-y-1 pointer-events-none motion-reduce:scale-100 motion-reduce:translate-y-0",
                  )}
                >
                  <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </AnimatedCollapse>
  );
}
