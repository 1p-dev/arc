/**
 * Badge: a short status pill in one of the catalogue's tones. The rounded
 * tint sits on two pseudo-elements (a rounded layer for the shape and an
 * inset square layer under the glyphs) so Windows keeps subpixel text. `busy`
 * adds a dot whose pulse runs only while the card is live, on screen and in a
 * visible tab, and never under reduced motion: a settled page costs nothing.
 */
import { useRef } from "react";
import { badgeVariants } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { iconFor } from "./icons";
import { useOnScreen } from "./motion";
import { toneOf, weightStyle, type ComponentProps, type Tone } from "./types";

export interface BadgeProps {
  label: string;
  tone?: Tone;
  busy?: boolean;
  icon?: string;
}

export default function Badge({ label, tone, busy, icon, accessibility, weight, live }: ComponentProps<BadgeProps>) {
  const ref = useRef<HTMLSpanElement>(null);
  const pulsing = useOnScreen(ref, Boolean(busy) && live);
  const Glyph = typeof icon === "string" ? iconFor(icon) : null;
  const text = typeof label === "string" ? label : label == null ? "" : String(label);
  // A row bound to a badge only some items carry draws no empty pill.
  if (text.trim() === "" && !Glyph && !busy) return null;
  return (
    <span
      ref={ref}
      className={cn(badgeVariants({ variant: "outline" }), "uc-badge")} data-view="Badge"
      data-tone={toneOf(tone) ?? "neutral"}
      data-busy={busy ? "true" : undefined}
      data-pulse={pulsing ? "true" : undefined}
      style={weightStyle(weight)}
      aria-label={accessibility?.label}
      title={accessibility?.description}
    >
      {busy ? <span className="uc-dot uc-round" aria-hidden="true" /> : null}
      {Glyph ? <Glyph className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
      <span>{text}</span>
    </span>
  );
}
