/* eslint-disable react-refresh/only-export-components */
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

/*
 * Input primitive — Figma-aligned.
 *
 * Variant matrix:
 *   default   h-10, rounded-xl (8px), border, neutral bg     -- form fields
 *   pill      h-10, rounded-full                              -- search bars
 *   ghost     borderless, transparent                         -- inline rename
 *
 * The default border uses --border (gray/200) so the input visually
 * lines up with cards and other surfaces. The focus ring uses --ring
 * which now points at --brand-950 (navy), so focused inputs get the
 * navy accent matching the Figma highlight.
 */
const inputVariants = cva(
  "flex h-10 w-full text-base file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
  {
    variants: {
      variant: {
        default: "rounded-xl border border-input bg-background px-3 py-2",
        pill: "rounded-full border border-input bg-background px-4 py-2",
        ghost: "border-0 bg-transparent px-2 py-1 focus-visible:ring-1",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface InputProps
  extends Omit<React.ComponentProps<"input">, "size">,
    VariantProps<typeof inputVariants> {}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, variant, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(inputVariants({ variant }), className)}
        ref={ref}
        {...props}
      />
    );
  },
);
Input.displayName = "Input";

export { Input, inputVariants };