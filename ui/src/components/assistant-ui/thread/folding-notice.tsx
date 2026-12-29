/**
 * A notice that is one line, with the rest behind an arrow. It arrives closed: a scheduled task's instruction or a
 * job's summary can fill the screen, and the line says what it is. Every folding notice in the thread is drawn here,
 * so they open, read and announce themselves alike. An arrow shows only where something is hidden.
 *
 * `FoldingNotice` is a notice with a label; `FoldingText` is the words of one that has none.
 */
import { useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import { Notice, NoticeText, type NoticeProps } from "@/components/ui/notice";
import { useIsBelowSmViewport } from "@/hooks/use-viewport";
import { keepInPlace } from "@/lib/keep-in-place";
import { cn } from "@/lib/utils";
import { NowContext } from "./contexts";
import { MessageTime } from "./message-parts";
import { formatShortDate, isOtherDayMessageTime } from "./utils";

const FOLD_S = 0.2;

/** Whether the line cuts `text` off, followed as the width or the font changes. `paused` keeps the last answer. */
function useCut(text: string | undefined, paused = false) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    if (!el || paused) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, text, paused]);
  return { measured: setEl, cut: cut && !!text };
}

const hasLines = (text: string | undefined) => !!text && text.trim().includes("\n");

const Arrow = ({ open }: { open: boolean }) =>
  open ? <ChevronDown aria-hidden="true" className="h-3 w-3" /> : <ChevronRight aria-hidden="true" className="h-3 w-3" />;

interface FoldingLineProps {
  /** What the notice is. Never cut: alone on its line it wraps, so what failed can always be read. */
  label: string;
  /** Which one, at the right: a task's or a job's name. Cut when the line is short. */
  name?: string;
  /** The notice's own words: the line shows their start, the arrow opens them whole. */
  words?: string;
  /** What only the arrow shows. */
  more?: ReactNode;
  /** When the notice arrived, shown quietly at the right end of the line before the arrow slot. */
  time?: Date;
}

function FoldingLine({ label, name, words, more, time }: FoldingLineProps) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const now = useContext(NowContext);
  const belowSm = useIsBelowSmViewport();
  const beside = name || words;
  const validTime = time && !Number.isNaN(time.getTime()) ? time : undefined;
  // Below `sm`, an other-day notice with grey beside-text puts only the short
  // date on the closed line and keeps its arrow (never gated on `cut`) so the
  // full time is always reachable in the opened body.
  const shortDateOnLine = Boolean(validTime && beside && belowSm && isOtherDayMessageTime(validTime, now));
  // Not measured while open: a line that comes to fit must not empty what stands open.
  const { measured, cut } = useCut(beside, open);
  const folds = open || cut || !!more || hasLines(words) || shortDateOnLine;
  // Held both ways: at the end of a chat the thread would follow the growth and carry off what is read above.
  const { box, inner, collapsed } = useHeightReveal(open, FOLD_S, "both ways");

  const line = validTime ? (
    <>
      {/* Time never shrinks; beside (flex-basis 0) gives way first, and the label wraps last before anything can overflow. */}
      <span className={beside ? "min-w-0 shrink" : "min-w-0 flex-1"}>{label}</span>
      {beside && (
        <span
          ref={measured}
          className={cn(
            "min-w-0 flex-1 truncate font-normal text-muted-foreground",
            name && "text-right pr-1",
            // Open, the words stand whole below; their place on the line stays.
            !name && open && "invisible",
          )}
        >
          {beside}
        </span>
      )}
      <time
        dateTime={validTime.toISOString()}
        title={validTime.toLocaleString()}
        data-notice-time=""
        className="shrink-0 whitespace-nowrap text-xs font-normal tabular-nums text-muted-foreground"
      >
        {shortDateOnLine ? (
          <>
            <span aria-hidden="true">{formatShortDate(validTime)}</span>
            <span className="sr-only">
              <MessageTime date={validTime} />
            </span>
          </>
        ) : (
          <MessageTime date={validTime} />
        )}
      </time>
      {/* Its place is kept when there is no arrow, so times align down the stack and an arrow never cuts a text that fitted. */}
      <span className="h-3 w-3 shrink-0 text-muted-foreground">{folds && <Arrow open={open} />}</span>
    </>
  ) : (
    <>
      {/* A long one (an account's name) wraps before it could push the arrow out. */}
      <span className={beside ? "max-w-[75%] shrink-0" : "min-w-0"}>{label}</span>
      {beside && (
        <span
          ref={measured}
          className={cn(
            "min-w-0 truncate font-normal text-muted-foreground",
            name && "ml-auto max-w-[60%]",
            // Open, the words stand whole below; their place on the line stays.
            !name && open && "invisible",
          )}
        >
          {beside}
        </span>
      )}
      {/* Its place is kept when there is no arrow, so an arrow coming in never cuts a text that fitted. */}
      <span className={cn("h-3 w-3 shrink-0 text-muted-foreground", !name && "ml-auto")}>{folds && <Arrow open={open} />}</span>
    </>
  );
  const lineClass = "notice-title flex w-full min-w-0 items-center gap-2 text-left";

  return (
    <div>
      {folds ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(!open)}
          className={cn(lineClass, "cursor-pointer")}
        >
          {line}
        </button>
      ) : (
        <div className={lineClass}>{line}</div>
      )}
      {/* Closed, the body is out of the tab order and the accessibility tree. */}
      <div ref={box} id={bodyId} className={cn("overflow-hidden", collapsed && "invisible")}>
        {/* Always here, so the height is known to be closed before the first opening. */}
        <div ref={inner} className="flow-root">
          {folds && (
            <NoticeText className="whitespace-pre-wrap pt-0.5 text-muted-foreground">
              {name && cut && <div className="text-foreground">{name}</div>}
              {words && <div>{words}</div>}
              {more && <div>{more}</div>}
              {shortDateOnLine && validTime && (
                <div data-notice-full-time="" className="mt-1 first:mt-0 text-xs tabular-nums text-muted-foreground">
                  <MessageTime date={validTime} />
                </div>
              )}
            </NoticeText>
          )}
        </div>
      </div>
    </div>
  );
}

type FoldingNoticeProps = FoldingLineProps & Omit<NoticeProps, "children"> & { icon: ReactNode };

export function FoldingNotice({ icon, label, name, words, more, time, ...notice }: FoldingNoticeProps) {
  return (
    <Notice thread {...notice}>
      {icon}
      <FoldingLine label={label} name={name} words={words} more={more} time={time} />
    </Notice>
  );
}

/**
 * Words with no label before them: one line, which the arrow unfolds where it stands. `stacked` for lines close under
 * one another, where a tall place to press would lie over the next line's arrow.
 */
export function FoldingText({ text, stacked = false }: { text: string; stacked?: boolean }) {
  const [open, setOpen] = useState(false);
  // Unfolded nothing is cut, and the arrow must stay.
  const { measured, cut } = useCut(text, open);
  const row = useRef<HTMLDivElement>(null);
  const topBefore = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = topBefore.current;
    topBefore.current = null;
    if (before !== null && row.current) keepInPlace(row.current, before);
  }, [open]);

  return (
    <div ref={row} className="flex min-w-0 items-start gap-2">
      <span ref={measured} className={cn("min-w-0", open ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate")}>
        {text}
      </span>
      <span className="ml-auto flex h-[1lh] w-3 shrink-0 items-center text-muted-foreground">
        {(open || cut || hasLines(text)) && (
          <button
            type="button"
            aria-expanded={open}
            aria-label="Whole notice"
            onClick={() => {
              topBefore.current = row.current?.getBoundingClientRect().top ?? null;
              setOpen(!open);
            }}
            // The arrow is small; the place to press is not.
            className={cn("relative after:absolute after:-inset-x-3 after:content-['']", stacked ? "after:-inset-y-1" : "after:-inset-y-3")}
          >
            <Arrow open={open} />
          </button>
        )}
      </span>
    </div>
  );
}
