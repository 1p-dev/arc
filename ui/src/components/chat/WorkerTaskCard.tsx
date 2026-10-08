import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { noticeClassName } from "@/components/ui/notice";
import { cn } from "@/lib/utils";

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
  const hasDetails = children !== undefined && children !== null && children !== false;
  const header = (
    <>
      {hasDetails && (
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
      )}
      {/* The icon in the tone's shade, which the notice surface on the card sets */}
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
      <span className="shrink-0 font-semibold text-foreground">{title}</span>
      {reference && (
        <span className="shrink-0 font-mono text-[12px] text-muted-foreground">{reference}</span>
      )}
      {summary && (
        <span className="hidden min-w-0 truncate text-muted-foreground sm:block" title={summary}>
          · {summary}
        </span>
      )}
    </>
  );

  return (
    <div className="flex w-full justify-start">
      <Collapsible className={cn(noticeClassName({ tone }, false), "group w-full max-w-3xl")}>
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
