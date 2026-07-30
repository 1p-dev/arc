import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";

type WorkerTaskCardTone = "info" | "warning" | "danger";

interface WorkerTaskCardProps {
  title: string;
  toggleLabel: string;
  icon: LucideIcon;
  tone: WorkerTaskCardTone;
  reference?: string;
  summary?: string;
  children?: ReactNode;
}

const TONE_CLASSES: Record<WorkerTaskCardTone, { badge: string; icon: string }> = {
  info: {
    badge: "bg-info/15",
    icon: "text-info",
  },
  warning: {
    badge: "bg-[hsl(var(--status-warn)/0.15)]",
    icon: "text-[hsl(var(--status-warn))]",
  },
  danger: {
    badge: "bg-destructive/15",
    icon: "text-destructive",
  },
};

/** Shared collapsed shell for model-facing worker lifecycle messages. */
export function WorkerTaskCard({
  title,
  toggleLabel,
  icon: Icon,
  tone,
  reference,
  summary,
  children,
}: WorkerTaskCardProps) {
  const styles = TONE_CLASSES[tone];
  const hasDetails = children !== undefined && children !== null && children !== false;
  const header = (
    <>
      {hasDetails && (
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
      )}
      <span className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${styles.badge}`}>
        <Icon className={`h-3 w-3 ${styles.icon}`} />
      </span>
      <span className="shrink-0 text-xs font-semibold text-foreground">{title}</span>
      {reference && (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{reference}</span>
      )}
      {summary && (
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground sm:block" title={summary}>
          · {summary}
        </span>
      )}
    </>
  );

  return (
    <div className="flex w-full justify-start">
      <Collapsible className="group w-full max-w-3xl rounded-lg border border-border bg-card shadow-sm">
        <div className="flex items-stretch group-data-[state=open]:border-b group-data-[state=open]:border-border">
          {hasDetails ? (
            <CollapsibleTrigger asChild>
              <button
                type="button"
                aria-label={toggleLabel}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3 text-left"
              >
                {header}
              </button>
            </CollapsibleTrigger>
          ) : (
            <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3">
              {header}
            </div>
          )}
        </div>
        {hasDetails && <CollapsibleContent>{children}</CollapsibleContent>}
      </Collapsible>
    </div>
  );
}
