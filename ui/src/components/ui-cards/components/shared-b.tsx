/* eslint-disable react-refresh/only-export-components */
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { animate, motion, useReducedMotion } from "framer-motion";
import {
  ArrowRight,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  CreditCard,
  ExternalLink,
  Eye,
  FileText,
  Flag,
  Folder,
  Globe,
  GripVertical,
  ImageOff,
  Key,
  Lightbulb,
  Lock,
  type LucideIcon,
  Mail,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sparkles,
  Star,
  User,
  X,
} from "lucide-react";

import { cn } from "@/lib/utils";

import "./cards-b.css";

/*
 * Chrome shared by the components-b lane: the timings the demo settled on,
 * the icons the chrome draws, the roving focus group, the measured box, the
 * spinner and the success tick. Nothing here is a catalogue component.
 */

export const EASE = [0.22, 1, 0.36, 1] as const;
export const SPRING = { type: "spring", visualDuration: 0.3, bounce: 0 } as const;
export const SPRING_DECK = { type: "spring", visualDuration: 0.27, bounce: 0 } as const;
export const SPRING_BODY = { type: "spring", visualDuration: 0.4, bounce: 0 } as const;
export const SPRING_STEP = { type: "spring", visualDuration: 0.45, bounce: 0 } as const;

/** True when the user asked for reduced motion: every move becomes instant. */
export function useReduce(): boolean {
  return useReducedMotion() ?? false;
}

/* ---------- icons ---------- */

const ICONS: Record<string, LucideIcon> = {
  "arrow-right": ArrowRight,
  calendar: Calendar,
  check: Check,
  "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight,
  clock: Clock,
  "credit-card": CreditCard,
  "external-link": ExternalLink,
  eye: Eye,
  "file-text": FileText,
  flag: Flag,
  folder: Folder,
  globe: Globe,
  grip: GripVertical,
  "image-off": ImageOff,
  key: Key,
  lightbulb: Lightbulb,
  lock: Lock,
  mail: Mail,
  pause: Pause,
  play: Play,
  plus: Plus,
  refresh: RefreshCw,
  search: Search,
  settings: Settings,
  shield: Shield,
  sparkles: Sparkles,
  star: Star,
  user: User,
  x: X,
};

/** A lucide icon by its kebab-case name, drawn as chrome (decorative, 16 px or 14 px). Unknown names draw nothing. */
export function Icon({ name, size = "md", className }: { name: string; size?: "sm" | "md"; className?: string }) {
  const Cmp = ICONS[name];
  if (!Cmp) return null;
  return <Cmp aria-hidden="true" className={cn("uicb-i", size === "sm" && "uicb-i-sm", className)} strokeWidth={2} />;
}

/** The spinner is an SVG stroke rotating inside a static wrapper, so the squircle clip never applies to the moving layer. */
export function Spinner({ size = "md" }: { size?: "xs" | "md" }) {
  return (
    <span className={cn("uicb-spin", size === "xs" && "uicb-spin-xs")} aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="28" strokeDashoffset="10" />
      </svg>
    </span>
  );
}

/** The tick that draws itself when something succeeds. */
export function SuccessTick() {
  const reduce = useReduce();
  return (
    <svg viewBox="0 0 24 24" className="uicb-i" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <motion.path d="M20 6 9 17l-5-5" initial={reduce ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.25, ease: EASE }} />
    </svg>
  );
}

/* ---------- one tab stop per group ---------- */

export type RovingBind = {
  tabIndex: number;
  ref: (el: HTMLElement | null) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  onFocus: () => void;
};

/**
 * One tab stop per group: Tab lands on the selected item (or the first), arrows
 * move within the group, Home and End jump, Enter or Space picks. A locked
 * group leaves the tab order. Handled keys stop here, so an enclosing form's
 * own arrow and Enter shortcuts never run on the same press.
 */
export function useRovingGroup(ids: string[], selected: string | null | undefined, locked: boolean, onPick: (id: string) => void) {
  const [focusId, setFocusId] = useState<string | null>(null);
  const refs = useRef<Record<string, HTMLElement | null>>({});
  const current = (focusId && ids.includes(focusId) ? focusId : null) || (selected && ids.includes(selected) ? selected : null) || ids[0];
  const bind = useCallback(
    (id: string): RovingBind => ({
      tabIndex: locked ? -1 : id === current ? 0 : -1,
      ref: (el) => {
        refs.current[id] = el;
      },
      onKeyDown: (e) => {
        if (locked) return;
        const i = ids.indexOf(id);
        let next: string | null = null;
        if (e.key === "ArrowRight" || e.key === "ArrowDown") next = ids[(i + 1) % ids.length];
        else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = ids[(i - 1 + ids.length) % ids.length];
        else if (e.key === "Home") next = ids[0];
        else if (e.key === "End") next = ids[ids.length - 1];
        else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          onPick(id);
          return;
        }
        if (next) {
          e.preventDefault();
          e.stopPropagation();
          setFocusId(next);
          refs.current[next]?.focus();
        }
      },
      onFocus: () => setFocusId(id),
    }),
    [ids, current, locked, onPick],
  );
  return bind;
}

/* ---------- the measured box ---------- */

/**
 * A box whose height follows its content: measured, animated with a bounce-0
 * spring and written to the DOM as whole pixels, so whatever sits below never
 * lands on a half pixel. `dep` forces a re-measure; a ResizeObserver covers
 * the rest.
 */
export function Measured({ children, dep, className }: { children: ReactNode; dep?: unknown; className?: string }) {
  const reduce = useReduce();
  const inner = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || h == null) return;
    const from = parseFloat(el.style.height) || h;
    if (reduce || from === h) {
      el.style.height = `${h}px`;
      return;
    }
    const c = animate(from, h, {
      ...SPRING_BODY,
      onUpdate: (v) => {
        el.style.height = `${Math.round(v)}px`;
      },
    });
    return () => c.stop();
  }, [h, reduce]);
  useLayoutEffect(() => {
    if (inner.current) setH(inner.current.offsetHeight);
  }, [dep]);
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (inner.current) setH(inner.current.offsetHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={box} className={cn("uicb-measured", className)}>
      <div ref={inner}>{children}</div>
    </div>
  );
}

/* ---------- media sources ---------- */

/**
 * Whether a resolved media URL may be drawn: `https:` or a path on this
 * origin, never `http:`, `data:`, `javascript:` or an SVG (an SVG can carry
 * script). Shared by Image and AudioPlayer.
 */
export function isSafeMediaUrl(src: unknown): src is string {
  if (typeof src !== "string" || !src.trim()) return false;
  const s = src.trim();
  let pathname: string;
  if (s.startsWith("/") && !s.startsWith("//")) {
    pathname = s.split(/[?#]/)[0];
  } else {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return false;
    }
    if (url.protocol !== "https:") return false;
    pathname = url.pathname;
  }
  if (/\.svgz?$/i.test(pathname)) return false;
  return true;
}

/** Human-readable mm:ss for the audio player. */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

/** A visually hidden live region that exists before its text changes. */
export function LiveRegion({ text }: { text: string }) {
  return (
    <div className="uicb-sr" aria-live="polite">
      {text}
    </div>
  );
}
