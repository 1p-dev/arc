import * as React from "react";
import * as AvatarPrimitive from "@radix-ui/react-avatar";

import { cn } from "@/lib/utils";

/*
 * Avatar primitive — Figma-aligned.
 *
 * The Figma JOBS cards stack 3-4 round avatars overlapping (avatar
 * group / face pile). We expose three pieces:
 *
 *   Avatar          single round avatar (40px default)
 *   AvatarImage     image fill
 *   AvatarFallback  initials / icon fallback
 *   AvatarGroup     wraps multiple <Avatar> children, overlapping with
 *                   a white ring so they read as a stack against the
 *                   card background. Supports `max` to cap visible
 *                   avatars and renders a "+N" overflow chip.
 *
 * AvatarGroup uses negative left-margin to overlap. The first child
 * has margin-left:0 by the :first-child selector so spacing stays
 * symmetric regardless of stack size.
 */

const Avatar = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Root
    ref={ref}
    className={cn("relative flex h-10 w-10 shrink-0 overflow-hidden rounded-full", className)}
    {...props}
  />
));
Avatar.displayName = AvatarPrimitive.Root.displayName;

const AvatarImage = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Image>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Image ref={ref} className={cn("aspect-square h-full w-full", className)} {...props} />
));
AvatarImage.displayName = AvatarPrimitive.Image.displayName;

const AvatarFallback = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Fallback>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Fallback
    ref={ref}
    className={cn("flex h-full w-full items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground", className)}
    {...props}
  />
));
AvatarFallback.displayName = AvatarPrimitive.Fallback.displayName;

/* ------------------------------------------------------------------ */
/* AvatarGroup — Figma "face pile" used on JOBS cards.                */
/* ------------------------------------------------------------------ */

interface AvatarGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Cap the number of visible avatars before showing a "+N" chip. */
  max?: number;
  /** Per-avatar size class (applies to children). Default: w-7 h-7 */
  avatarSize?: string;
  /** Ring color around each avatar — match the surface bg.           */
  ringClass?: string;
}

const AvatarGroup = React.forwardRef<HTMLDivElement, AvatarGroupProps>(
  ({ className, children, max, avatarSize = "w-7 h-7", ringClass = "ring-2 ring-card", ...props }, ref) => {
    const items = React.Children.toArray(children);
    const visible = max != null ? items.slice(0, max) : items;
    const overflow = max != null ? items.length - max : 0;

    return (
      <div
        ref={ref}
        className={cn("flex items-center [&>*]:-ml-2 [&>*:first-child]:ml-0", className)}
        {...props}
      >
        {visible.map((child, i) => (
          <span key={i} className={cn("rounded-full", avatarSize, ringClass, "inline-flex shrink-0 overflow-hidden")}>
            {child}
          </span>
        ))}
        {overflow > 0 && (
          <span className={cn(
            "rounded-full inline-flex items-center justify-center bg-muted text-[10px] font-semibold text-muted-foreground shrink-0",
            avatarSize,
            ringClass,
          )}>
            +{overflow}
          </span>
        )}
      </div>
    );
  },
);
AvatarGroup.displayName = "AvatarGroup";

export { Avatar, AvatarImage, AvatarFallback, AvatarGroup };
