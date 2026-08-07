import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Full-viewport shell for the setup / onboarding gates.
 *
 * The app shell locks `html, body { height: 100%; overflow: hidden }` (see
 * `index.css`), so a gate rendered outside `PageShell` has no scroll container
 * of its own -- anything taller than the viewport is clipped and unreachable.
 * On iOS Safari that made the provider gates impossible to scroll, so their
 * buttons could not be reached at all. This shell owns the scroll instead.
 *
 * Two details matter and are easy to lose:
 *
 * - `h-dvh`, not `h-screen`. `100vh` on mobile includes the area behind the
 *   address bar, which pushes the bottom of the content out of reach.
 * - `my-auto` on the content, not `items-center` on the container. Auto margins
 *   collapse to 0 once the content overflows, so a tall gate scrolls from its
 *   top; flex centring would crop it at both ends with the top unreachable.
 */
export function GateScreen({
  children,
  className,
  contentClassName,
}: {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}) {
  return (
    <div
      className={cn(
        "flex h-dvh justify-center overflow-y-auto overscroll-contain bg-background p-4",
        className,
      )}
    >
      <div className={cn("my-auto w-full", contentClassName)}>{children}</div>
    </div>
  );
}
