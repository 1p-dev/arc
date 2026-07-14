import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function ComposerModelControlsReveal({
  ready,
  children,
}: {
  ready: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-composer-model-controls
      data-ready={ready}
      aria-hidden={!ready}
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-1 transition-opacity duration-200 ease-out motion-reduce:transition-none",
        ready
          ? "visible opacity-100"
          : "invisible pointer-events-none opacity-0",
      )}
    >
      {children}
    </div>
  );
}
