import { FoldVertical } from "lucide-react";

function CompactionStatusIndicator({
  label,
  running = false,
}: {
  label: string;
  running?: boolean;
}) {
  return (
    <div className="my-1 inline-flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
      <FoldVertical
        aria-hidden="true"
        className={`h-4 w-4 shrink-0 text-muted-foreground ${running ? "animate-pulse" : ""}`}
      />
      <span className="text-sm text-muted-foreground">{label}</span>
      {running ? (
        <span className="flex items-center gap-1" aria-hidden="true">
          <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-1" />
          <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-2" />
          <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-3" />
        </span>
      ) : null}
    </div>
  );
}

export function isCompactionRequestText(text: string): boolean {
  return /^\s*\/compact(?:\s|$)/i.test(text);
}

export function CompactionRequestedIndicator() {
  return <CompactionStatusIndicator label="Compaction requested" />;
}

/**
 * Animated widget for the latest durable typed compaction status entry. The
 * paired terminal entry removes it from the rendered lifecycle on completion,
 * cancellation or failure.
 */
export function CompactionRunningIndicator() {
  return <CompactionStatusIndicator label="Compacting the conversation" running />;
}
