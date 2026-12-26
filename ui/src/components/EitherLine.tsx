import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * One of two texts, with the room for either: both stand in the same grid cell
 * and the other one is unseen, so what is under them stays where it is when a
 * switch changes which one shows.
 */
export function EitherLine({
  showOn,
  on,
  off,
  id,
  className,
}: {
  /** True shows `on`, false shows `off`. */
  showOn: boolean;
  on: ReactNode;
  off: ReactNode;
  id?: string;
  className?: string;
}) {
  if (on === off) {
    return (
      <p id={id} className={className}>
        {on}
      </p>
    );
  }
  const cell = (text: ReactNode, shown: boolean) => (
    <span aria-hidden={shown ? undefined : true} className={cn("[grid-area:1/1]", !shown && "invisible")}>
      {text}
    </span>
  );
  return (
    <p id={id} className={cn("grid", className)}>
      {cell(on, showOn)}
      {cell(off, !showOn)}
    </p>
  );
}
