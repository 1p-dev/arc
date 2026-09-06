// The progress log: everything the progress line showed while a reply ran,
// opened from a chevron in the reply's footer. It reads as console output in
// the carbon panel the claw console uses: one line per step, notes as the
// agent's own words, thoughts as the thinking itself, and each tool step
// opening to labelled ARGS and RESULT sections. The claw console keeps its
// panel in the message body, so its row here carries no second copy.

import { useEffect, useState, type ReactNode } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  FileWarning,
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
import { isToolResultOmission } from "@/lib/tool-result-omission";
import { parseToolsLoadResult } from "@/lib/tools-loaded";
import type { ProgressEntry, ProgressToolRef } from "@/lib/progress-entries";
import { cn } from "@/lib/utils";
import { PROGRESS_HINT_CONSOLE_CLASS, PROGRESS_HINT_SEPARATOR, splitProgressLabel } from "@/lib/progress-hints";
import { CONSOLE_BG, CONSOLE_HEADER_BG } from "./console-theme";
import { AnimatedCollapse, CopyablePre } from "./disclosure";
import { maskSecrets } from "./utils";

export function ProgressLogToggle({
  count,
  open,
  onToggle,
  controlsId,
  className,
}: {
  count: number;
  open: boolean;
  onToggle: () => void;
  controlsId: string;
  className?: string;
}) {
  const label = `${count} ${count === 1 ? "step" : "steps"}`;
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
      <span className="text-gray-500">{PROGRESS_HINT_SEPARATOR}</span>
      <span className={PROGRESS_HINT_CONSOLE_CLASS[parts.hint.kind]} data-hint={parts.hint.kind}>
        {parts.hint.text}
      </span>
      {parts.suffix}
    </span>
  );
}
const ROW_ICON = "mt-[3px] h-3 w-3 shrink-0";

function StatusMark({ status }: { status: ProgressEntry["status"] }) {
  if (status === "failed") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-red-400">
        <X className="h-3 w-3" aria-hidden="true" />
        failed
      </span>
    );
  }
  if (status === "running") {
    return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-gray-400" aria-label="running" />;
  }
  return <Check className="h-3 w-3 shrink-0 text-emerald-400" aria-label="done" />;
}

/** The agent's own words, as it wrote them. */
function NoteRow({ entry }: { entry: ProgressEntry }) {
  return (
    <div className={cn(ROW, "text-gray-100")}>
      <Sparkles className={cn(ROW_ICON, "text-cyan-300")} aria-hidden="true" />
      <EntryLabel entry={entry} className="min-w-0 break-words" />
    </div>
  );
}

/** A thought is the thinking itself, quoted, in italics, with its markdown. */
function ThoughtRow({ entry }: { entry: ProgressEntry }) {
  const text = maskSecrets((entry.text ?? entry.label).trim());
  return (
    <div className={cn(ROW, "text-gray-400")}>
      <Brain className={cn(ROW_ICON, "text-gray-500")} aria-hidden="true" />
      <div
        data-testid="progress-thought"
        // The console's own 12px, not the prose plugin's size scale: the
        // thought reads at the same size as the rows around it.
        className="prose prose-invert min-w-0 max-w-none text-[12px] italic leading-relaxed text-gray-400 prose-p:my-0.5 prose-p:text-[12px] prose-p:leading-relaxed prose-strong:text-gray-300 prose-headings:my-1 prose-headings:text-[12px] prose-headings:font-semibold prose-headings:text-gray-300 prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-li:text-[12px] prose-code:text-[11px] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
      >
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{`“${text}”`}</ReactMarkdown>
      </div>
    </div>
  );
}

/** A claw console run: its panel is in the message body. */
function ConsoleRow({ entry }: { entry: ProgressEntry }) {
  return (
    <div className={cn(ROW, "text-gray-300")}>
      <Terminal className={cn(ROW_ICON, "text-gray-500")} aria-hidden="true" />
      <EntryLabel entry={entry} className="min-w-0 truncate" />
      <StatusMark status={entry.status} />
      <span className="text-[11px] text-gray-500">shown above</span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-1.5">
      <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-500">{title}</h4>
      {children}
    </section>
  );
}

const PRE = "rounded bg-black/30 p-2 text-[12px] leading-relaxed text-gray-300";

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
          <div className="text-[12px] text-gray-300">
            {loaded.toolsets.length > 0 && <p>{loaded.toolsets.join(", ")}</p>}
            {loaded.tools.length > 0 && <p>{loaded.tools.join(", ")}</p>}
            {loaded.toolsets.length === 0 && loaded.tools.length === 0 && (
              <p className="text-gray-500">Nothing new was attached.</p>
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
          <ChatHistoryOmissionNotice
            subject="result"
            bytes={omission.bytes}
            className="border-white/10 bg-black/20 text-gray-300"
          />
        </Section>
      )}
      {resultText && (
        <Section title="Result">
          <CopyablePre text={resultText} className={cn(PRE, "max-h-[240px] overflow-y-auto")} />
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
          "w-full text-left text-gray-200",
          openable ? "cursor-pointer hover:text-white" : "cursor-default",
        )}
      >
        <Wrench className={cn(ROW_ICON, "text-gray-500")} aria-hidden="true" />
        <EntryLabel entry={entry} className="min-w-0 truncate" />
        {openable && (
          // Right beside the words it opens, not at the row's far end.
          <ChevronDown
            className={cn(ROW_ICON, "text-gray-500 transition-transform", open && "rotate-180")}
            aria-hidden="true"
          />
        )}
        <span className="flex-1" />
        {omission && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-300">
            <FileWarning className="h-3 w-3" aria-hidden="true" />
            result not displayed
          </span>
        )}
        <StatusMark status={entry.status} />
      </button>
      {tool && everOpened && (
        <AnimatedCollapse open={slidOpen}>
          <div aria-hidden={!open} {...(open ? {} : { inert: "" })}>
            <ToolDetail tool={tool} status={entry.status} />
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
}: {
  entries: readonly ProgressEntry[];
  open: boolean;
  id: string;
  /** The header closes the panel when this is given. */
  onClose?: () => void;
}) {
  const count = entries.length;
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
      <Terminal className="h-3.5 w-3.5 shrink-0 text-gray-300" aria-hidden="true" />
      <span className="text-gray-100">What happened</span>
      <span className="text-gray-500">·</span>
      <span className="tabular-nums text-gray-300">
        {count} {count === 1 ? "step" : "steps"}
      </span>
      {onClose && <ChevronDown className="ml-auto h-3.5 w-3.5 rotate-180 text-gray-400" aria-hidden="true" />}
    </>
  );
  const headerClass = "flex w-full items-center gap-2 border-b border-white/10 px-3 py-1.5 text-left text-xs font-medium";
  return (
    <AnimatedCollapse open={slidOpen}>
      <div
        id={id}
        role="region"
        aria-label="What happened"
        aria-hidden={!open}
        {...(open ? {} : { inert: "" })}
        className="mb-2 overflow-hidden rounded-lg border border-black/40 shadow-sm"
        style={{ background: CONSOLE_BG }}
      >
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="Hide what happened"
            className={cn(headerClass, "cursor-pointer transition-colors hover:brightness-110")}
            style={{ background: CONSOLE_HEADER_BG }}
          >
            {header}
          </button>
        ) : (
          <div className={headerClass} style={{ background: CONSOLE_HEADER_BG }}>
            {header}
          </div>
        )}
        <div className="px-3 py-2 font-mono text-[12px]">
          {entries.map((entry) => (
            <ProgressLogRow key={entry.id} entry={entry} />
          ))}
        </div>
      </div>
    </AnimatedCollapse>
  );
}
