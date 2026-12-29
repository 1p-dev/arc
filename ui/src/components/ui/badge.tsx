/* eslint-disable react-refresh/only-export-components */
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 [&_svg]:size-3 [&_svg]:shrink-0 gap-1",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary text-primary-foreground hover:bg-primary/80",
        secondary: "border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80",
        destructive: "border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/80",
        outline: "border-border text-foreground bg-transparent",
        running: "border-transparent bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
        done:    "border-transparent bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]",
        active:  "border-transparent bg-[hsl(var(--status-active)/0.12)] text-[hsl(var(--status-active))]",
        idle:    "border-transparent bg-[hsl(var(--status-idle)/0.12)] text-[hsl(var(--status-idle))]",
        warn:    "border-transparent bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))]",
        info:    "border-transparent bg-[hsl(var(--status-info)/0.12)] text-[hsl(var(--status-info))]",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };