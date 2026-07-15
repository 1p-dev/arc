import type { ReactElement, ReactNode } from "react";

import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

interface ComposerActionTooltipProps {
  children: ReactElement;
  icon: ReactNode;
  title: string;
  description: ReactNode;
  badge?: string;
  panelClassName?: string;
  descriptionBelowHeader?: boolean;
}

export function ComposerActionTooltipPanel({
  icon,
  title,
  description,
  badge,
  panelClassName,
  descriptionBelowHeader,
}: Omit<ComposerActionTooltipProps, "children">) {
  const iconPanel = (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
      {icon}
    </span>
  );
  const heading = (
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-sm font-semibold leading-5 text-popover-foreground">{title}</span>
      {badge ? (
        <span className="rounded-full border border-primary/20 bg-primary/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide text-primary">
          {badge}
        </span>
      ) : null}
    </div>
  );

  return (
    <div
      className={cn(
        "w-60 max-w-[calc(100vw-2rem)] py-1 text-left",
        descriptionBelowHeader ? "block" : "flex items-start gap-3",
        panelClassName,
      )}
    >
      {descriptionBelowHeader ? (
        <>
          <div className="flex items-center gap-3">
            {iconPanel}
            {heading}
          </div>
          <div className="mt-2 text-xs leading-4 text-muted-foreground">{description}</div>
        </>
      ) : (
        <>
          {iconPanel}
          <div className="min-w-0 flex-1">
            {heading}
            <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{description}</div>
          </div>
        </>
      )}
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
  panelClassName,
  descriptionBelowHeader,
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
            panelClassName={panelClassName}
            descriptionBelowHeader={descriptionBelowHeader}
          />
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
