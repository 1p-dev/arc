// The progress log: everything the progress line showed while a reply ran,
// opened from a chevron in the reply's footer. A quiet panel in the page's
// own surfaces and face (operator, 2026-09-06: a console look was "a bit
// much"): one line per step, notes as the agent's own words, thoughts as the
// thinking itself, the thing each step names in its kind's colour, and each
// tool step opening to labelled Args and Result boxes, which alone keep the
// mono face since they are code. The CLI console keeps its panel in the
// message body, so its row here carries no second copy.

import { Fragment, useEffect, useState, type ReactNode } from "react";
import {
  AlertCircle,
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
import { isToolResultOmission } from "@/lib/tool-result-omission";
import { parseToolsLoadResult } from "@/lib/tools-loaded";
import type { ProgressEntry, ProgressToolRef } from "@/lib/progress-entries";
import { cn } from "@/lib/utils";
import { PROGRESS_HINT_LINE_CLASS, PROGRESS_HINT_SEPARATOR, splitProgressLabel } from "@/lib/progress-hints";
import { AnimatedCollapse, CopyablePre } from "./disclosure";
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

const PRE = "rounded-md border border-border/60 bg-background/70 p-2 font-mono text-[12px] leading-relaxed text-foreground/90";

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
  // The detail slides: it mounts collapsed and opens on the next frame, and
  // once opened it stays mounted so the slide shut can play.
  const [slidOpen, setSlidOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (!open) {
      setSlidOpen(false);
      return;
    }
    setEverOpened(true);
    const frame = requestAnimationFrame(() => setSlidOpen(true));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const tool = entry.tool;
  const omission = tool && isToolResultOmission(tool.result);
  const openable = Boolean(tool);
  return (
    <div>
      <button
        type="button"
        onClick={openable ? () => setOpen((value) => !value) : undefined}
        aria-expanded={openable ? open : undefined}
        disabled={!openable}
        className={cn(
          ROW,
          "w-full text-left text-foreground/80",
          openable ? "cursor-pointer hover:text-foreground" : "cursor-default",
        )}
      >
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
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
            <FileWarning className="h-3 w-3" aria-hidden="true" />
            result not displayed
          </span>
        )}
        <StatusMark status={entry.status} refusal={entry.refusal} />
      </button>
      {entry.refusal?.reason && (
        <p data-tool-refusal-reason className="ml-5 -mt-0.5 pb-1 text-xs leading-snug text-muted-foreground break-words">
          {maskSecrets(entry.refusal.reason)}
        </p>
      )}
      {tool && everOpened && (
        <AnimatedCollapse open={slidOpen}>
          <div aria-hidden={!open} {...(open ? {} : { inert: "" })}>
            {tool.ownTodos ? <OwnTodoDetail items={tool.ownTodos} /> : <ToolDetail tool={tool} status={entry.status} />}
          </div>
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
  /** The header closes the panel when this is given. */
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
  const count = entries.length;
  const title = live ? "What's happening" : "What happened";
  // The panel always slides: it mounts collapsed and opens on the next
  // frame when asked to be open, and it stays mounted while closed so the
  // slide shut can play. Closed, it is empty height and inert.
  const [slidOpen, setSlidOpen] = useState(false);
  useEffect(() => {
    if (!open) {
      setSlidOpen(false);
      return;
    }
    const frame = requestAnimationFrame(() => setSlidOpen(true));
    return () => cancelAnimationFrame(frame);
  }, [open]);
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
    <AnimatedCollapse open={slidOpen}>
      {/* The glow is an overlay ring 2 px outside the panel (search-border-glow),
          so the wrapper keeps 2 px of margin for it to show inside the slide. */}
      <div className={cn("m-0.5 mb-2 rounded-xl", live && "search-border-glow")} data-progress-log-live={live || undefined}>
        <div
          id={id}
          role="region"
          aria-label={title}
          aria-hidden={!open}
          {...(open ? {} : { inert: "" })}
          className="overflow-hidden rounded-xl border border-border/70 bg-muted/30 shadow-sm dark:bg-muted/20"
        >
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label={`Hide ${live ? "what's happening" : "what happened"}`}
              className={cn(headerClass, "cursor-pointer transition-colors hover:bg-muted/70")}
            >
              {header}
            </button>
          ) : (
            <div className={headerClass}>{header}</div>
          )}
          <div className="px-3 py-2 text-[13px]">
            {entries.map((entry) => (
              <Fragment key={entry.id}>
                {rules?.get(entry.id)}
                <ProgressLogRow entry={entry} />
              </Fragment>
            ))}
            {trailingReminders}
            {live && tail && (
              // The run beyond its steps: "Thinking" before the first one,
              // "Writing" while the answer streams (operator, 2026-09-06).
              <p className={cn(ROW, "italic text-muted-foreground")} data-progress-tail={tail.id}>
                <Loader2
                  className={cn(ROW_ICON, "animate-spin motion-reduce:animate-none", tail.status === "failed" ? "text-destructive" : "text-muted-foreground/70")}
                  aria-hidden="true"
                />
                <span className="min-w-0">{tail.label}</span>
              </p>
            )}
          </div>
        </div>
      </div>
    </AnimatedCollapse>
  );
}
