/**
 * Badge: a short status pill in one of the catalogue's tones. The rounded
 * tint sits on two pseudo-elements (a rounded layer for the shape and an
 * inset square layer under the glyphs) so Windows keeps subpixel text. `busy`
 * adds a dot whose pulse runs only while the card is live, on screen and in a
 * visible tab, and never under reduced motion: a settled page costs nothing.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { badgeVariants } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { iconFor } from "./icons";
import { toneOf, weightStyle, type ComponentProps, type Tone } from "./types";

export interface BadgeProps {
  label: string;
  tone?: Tone;
  busy?: boolean;
  icon?: string;
}

/** True while the element is on screen and the document is visible. */
function useOnScreen(ref: RefObject<HTMLElement>, enabled: boolean): boolean {
  const [onScreen, setOnScreen] = useState(true);
  const [visible, setVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState !== "hidden"));
  useEffect(() => {
    if (!enabled) return;
    const onVisibility = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    const el = ref.current;
    let observer: IntersectionObserver | undefined;
    if (el && "IntersectionObserver" in window) {
      observer = new IntersectionObserver((entries) => setOnScreen(entries.some((entry) => entry.isIntersecting)), { threshold: 0.1 });
      observer.observe(el);
    }
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      observer?.disconnect();
    };
  }, [ref, enabled]);
  return enabled && onScreen && visible;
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
