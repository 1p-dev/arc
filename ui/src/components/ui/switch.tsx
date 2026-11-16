import * as React from "react";
import * as SwitchPrimitives from "@radix-ui/react-switch";

import { cn } from "@/lib/utils";

/**
 * `size="sm"` is the compact 30 by 18 switch of the composer's model and
 * effort picker (private-repo/1p/plans/ui-shell/ B53 mock: `.sw`), for a switch that sits
 * inside a menu row rather than on a settings page. It is drawn as the mock
 * draws it: a round-ended pill and a circular thumb (`corner-shape: round`,
 * since the global squircle squares off a full radius), and the thumb in the
 * popup's surface colour, so it is white in light and the dark surface in dark.
 *
 * Off, the track is `--switch-off`, a mid-grey that reaches 3:1 on every
 * surface a switch sits on in both themes (WCAG 1.4.11), and the thumb reads
 * on it; the hairline it wore before, `--input`, was 1.2:1 on a dark card.
 */
const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root> & { size?: "default" | "sm" }
>(({ className, size = "default", ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      "peer inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors data-[state=checked]:bg-primary data-[state=unchecked]:bg-[hsl(var(--switch-off))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50",
      size === "sm" ? "h-[18px] w-[30px] [corner-shape:round]" : "h-6 w-11",
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        "pointer-events-none block rounded-full ring-0 transition-transform data-[state=unchecked]:translate-x-0",
        size === "sm"
          ? "h-3.5 w-3.5 bg-popover shadow-[0_1px_2px_rgb(0_0_0/0.2)] [corner-shape:round] data-[state=checked]:translate-x-3"
          : "h-5 w-5 bg-background shadow-lg data-[state=checked]:translate-x-5",
      )}
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
