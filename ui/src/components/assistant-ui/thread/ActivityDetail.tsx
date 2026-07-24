import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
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
    <details className={cn("group/activity-detail", className)}>
      <summary className="flex cursor-pointer select-none items-center gap-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3 w-3 transition-transform group-open/activity-detail:rotate-90" />
        <Icon className="h-3 w-3" />
        <span>{label}</span>
      </summary>
      <div className="ml-5 border-l-2 border-muted pb-1 pl-3">{children}</div>
    </details>
  );
}
