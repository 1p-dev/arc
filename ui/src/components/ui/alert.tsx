import * as React from "react";

import { cn } from "@/lib/utils";
import { Notice, type NoticeOptions } from "./notice";

/**
 * shadcn's Alert, drawn on the notice surface (components/ui/notice.tsx, private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 65). An alert
 * is a notice that announces itself (`role="alert"`); `variant="destructive"` is the danger tone with its accent bar.
 */
type AlertProps = React.HTMLAttributes<HTMLDivElement> &
  Pick<NoticeOptions, "tone" | "accent"> & {
    variant?: "default" | "destructive";
  };

const Alert = React.forwardRef<HTMLDivElement, AlertProps>(({ variant = "default", tone, accent, ...props }, ref) => {
  const destructive = variant === "destructive";
  return (
    <Notice
      ref={ref}
      role="alert"
      tone={tone ?? (destructive ? "danger" : "neutral")}
      accent={accent ?? destructive}
      {...props}
    />
  );
});
Alert.displayName = "Alert";

const AlertTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => <h5 ref={ref} className={cn("notice-title", className)} {...props} />,
);
AlertTitle.displayName = "AlertTitle";

const AlertDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("notice-text", className)} {...props} />,
);
AlertDescription.displayName = "AlertDescription";

export { Alert, AlertTitle, AlertDescription };
