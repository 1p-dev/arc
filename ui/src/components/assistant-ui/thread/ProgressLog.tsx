// The progress log: everything the progress line showed while a reply ran,
// opened from a chevron in the reply's footer. Notes read as the agent's own
// words, tool steps open to their arguments and result, thinking steps open to
// the reasoning text. The claw console keeps its panel in the message body, so
// its row here carries no second copy.

import { Brain, Check, ChevronDown, Sparkles, Wrench, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ProgressEntry } from "@/lib/progress-entries";
import { ReasoningDetail, ToolCallDetail } from "./activity";
import { AnimatedCollapse } from "./disclosure";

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

function StatusMark({ status }: { status: ProgressEntry["status"] }) {
  if (status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-destructive">
        <X className="h-3 w-3" aria-hidden="true" />
        failed
      </span>
    );
  }
  if (status === "done") {
    return <Check className="h-3 w-3 text-muted-foreground/50" aria-label="done" />;
  }
  return null;
}

function NoteRow({ entry }: { entry: ProgressEntry }) {
  return (
    <div className="flex items-center gap-1.5 py-0.5 text-xs text-muted-foreground">
      <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{entry.label}</span>
    </div>
  );
}

function ConsoleRow({ entry }: { entry: ProgressEntry }) {
  return (
    <div className="flex items-center gap-1.5 py-0.5 text-xs text-muted-foreground">
      <Wrench className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{entry.label}</span>
      <StatusMark status={entry.status} />
      <span className="text-[11px] text-muted-foreground/70">shown above</span>
    </div>
  );
}

export function ProgressLogRow({ entry }: { entry: ProgressEntry }) {
  if (entry.kind === "note") return <NoteRow entry={entry} />;
  if (entry.kind === "thinking") {
    return (
      <ReasoningDetail
        text={entry.text ?? entry.label}
        icon={Brain}
        label={entry.status === "running" ? "Thinking…" : "Thought"}
      />
    );
  }
  const tool = entry.tool;
  if (!tool) return null;
  if (tool.inlineDetail) return <ConsoleRow entry={entry} />;
  return (
    <ToolCallDetail
      toolName={tool.toolName}
      label={entry.label}
      args={tool.args}
      result={tool.result}
      isRunning={entry.status === "running"}
      isError={entry.status === "failed"}
    />
  );
}

export function ProgressLog({
  entries,
  open,
  id,
}: {
  entries: readonly ProgressEntry[];
  open: boolean;
  id: string;
}) {
  return (
    <AnimatedCollapse open={open}>
      <div
        id={id}
        role="region"
        aria-label="What happened"
        hidden={!open}
        className="mb-2 space-y-0.5 rounded-lg border border-border bg-muted/20 px-3 py-2"
      >
        {entries.map((entry) => (
          <ProgressLogRow key={entry.id} entry={entry} />
        ))}
      </div>
    </AnimatedCollapse>
  );
}
