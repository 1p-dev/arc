import type { ReactElement, ReactNode } from "react";

import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

interface ComposerActionTooltipProps {
  children: ReactElement;
  icon: ReactNode;
  title: string;
  description: string;
  badge?: string;
}

export function ComposerActionTooltipPanel({
  icon,
  title,
  description,
  badge,
}: Omit<ComposerActionTooltipProps, "children">) {
  return (
    <div className="flex w-60 max-w-[calc(100vw-2rem)] items-start gap-3 py-1 text-left">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="text-sm font-semibold leading-5 text-popover-foreground">{title}</span>
          {badge ? (
            <span className="rounded-full border border-primary/20 bg-primary/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide text-primary">
              {badge}
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">{description}</span>
      </span>
    </div>
  );
}

/** Portalled rich tooltip shared by icon-only composer actions. */
export function ComposerActionTooltip({
  children,
  icon,
  title,
  description,
  badge,
}: ComposerActionTooltipProps) {
  const hoverDelayMs = useFreshHoverDelay(300);

  return (
    <TooltipProvider delayDuration={hoverDelayMs}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent side="top" arrow className="p-3">
          <ComposerActionTooltipPanel
            icon={icon}
            title={title}
            description={description}
            badge={badge}
          />
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
