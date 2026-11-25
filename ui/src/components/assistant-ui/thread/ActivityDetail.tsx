import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

export function ActivityDetail({
  icon: Icon,
  label,
  children,
  className,
}: {
  icon: LucideIcon;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    // A collapsible rather than <details>, so the body opens and closes as a whole instead of appearing at once
    // (the operator's principles of 25 Nov 2026, "expand and collapse never jump").
    <Collapsible className={cn("group/activity-detail", className)}>
      <CollapsibleTrigger className="flex w-full cursor-pointer select-none items-center gap-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground">
        <ChevronRight className="h-3 w-3 transition-transform group-data-[state=open]/activity-detail:rotate-90" />
        <Icon className="h-3 w-3" />
        <span>{label}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="ml-5 border-l-2 border-muted pb-1 pl-3">{children}</CollapsibleContent>
    </Collapsible>
  );
}
