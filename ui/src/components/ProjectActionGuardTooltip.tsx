import { useId, type ReactElement } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function ProjectActionGuardTooltip({
  reason,
  children,
  className,
}: {
  reason: string | null;
  children: ReactElement;
  className?: string;
}) {
  const descriptionId = useId();
  if (!reason) return children;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          aria-describedby={descriptionId}
          className={cn(
            "inline-flex cursor-not-allowed rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            className,
          )}
        >
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent id={descriptionId}>{reason}</TooltipContent>
    </Tooltip>
  );
}
