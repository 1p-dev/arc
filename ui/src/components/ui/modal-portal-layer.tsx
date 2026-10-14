import * as React from "react";

import { cn } from "@/lib/utils";

export const ModalPortalLayer = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, children, ...props }, ref) => (
    <div
      ref={ref}
      data-player-one-modal-layer
      className={cn("pointer-events-none fixed inset-0 z-50 isolate", className)}
      {...props}
    >
      {children}
    </div>
  ),
);
ModalPortalLayer.displayName = "ModalPortalLayer";
