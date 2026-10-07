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
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bed,
  Bell,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  FileText,
  Filter,
  Flag,
  Globe,
  GripVertical,
  Heart,
  Home,
  Image as ImageIcon,
  ImageOff,
  Info,
  Key,
  Lock,
  type LucideIcon,
  Mail,
  MapPin,
  Minus,
  Pause,
  Pencil,
  Phone,
  Plane,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  Share2,
  Shield,
  ShoppingCart,
  Sparkles,
  Star,
  Tag,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  TriangleAlert,
  User,
  Users,
  Utensils,
  VolumeX,
  X,
} from "lucide-react";

import { cn } from "@/lib/utils";

import type { ResolvedCheck } from "./props-b";

import "./cards-b.css";

/*
 * Chrome shared by the components-b lane: the timings the demo settled on,
 * the icons the chrome and the catalogue name, the roving focus group, the
 * measured box, the spinner, the success tick and the field header. Nothing
 * here is a catalogue component.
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

/** The canon's 49 ICONS plus the reserved chrome icons this lane draws, by lucide name. */
const ICONS: Record<string, LucideIcon> = {
  "arrow-left": ArrowLeft,
  "arrow-right": ArrowRight,
  "arrow-up": ArrowUp,
  "arrow-down": ArrowDown,
  "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight,
  "chevron-down": ChevronDown,
  "external-link": ExternalLink,
  check: Check,
  x: X,
  plus: Plus,
  minus: Minus,
  search: Search,
  "refresh-cw": RefreshCw,
  copy: Copy,
  download: Download,
  "share-2": Share2,
  send: Send,
  "trash-2": Trash2,
  pencil: Pencil,
  settings: Settings,
  filter: Filter,
  info: Info,
  "circle-alert": CircleAlert,
  "triangle-alert": TriangleAlert,
  "circle-check": CircleCheck,
  clock: Clock,
  bell: Bell,
  star: Star,
  heart: Heart,
  sparkles: Sparkles,
  "thumbs-up": ThumbsUp,
  "thumbs-down": ThumbsDown,
  flag: Flag,
  calendar: Calendar,
  "map-pin": MapPin,
  mail: Mail,
  phone: Phone,
  user: User,
  users: Users,
  home: Home,
  globe: Globe,
  "file-text": FileText,
  image: ImageIcon,
  tag: Tag,
  "shopping-cart": ShoppingCart,
  plane: Plane,
  bed: Bed,
  utensils: Utensils,
  // Reserved for chrome (RESERVED_ICONS): a card may not name these.
  lock: Lock,
  key: Key,
  shield: Shield,
  "credit-card": CreditCard,
  // Chrome only.
  "grip-vertical": GripVertical,
  "image-off": ImageOff,
  "volume-x": VolumeX,
  play: Play,
  pause: Pause,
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

/* ---------- field chrome ---------- */

/** A field's label line: the question, a muted "Required" when it must be filled, and the description under it. */
export function FieldHead({ id, label, description, required, as = "span", htmlFor }: { id: string; label: string; description?: string; required?: boolean; as?: "span" | "label"; htmlFor?: string }) {
  const Tag = as;
  return (
    <>
      <Tag className="uicb-label" id={`${id}-label`} htmlFor={as === "label" ? htmlFor : undefined}>
        {label}
        {required ? <span className="uicb-required"> Required</span> : null}
      </Tag>
      {description ? (
        <span className="uicb-help" id={`${id}-desc`}>
          {description}
        </span>
      ) : null}
    </>
  );
}

/** The failing checks under a field, in a live region that exists before its text changes. */
export function FieldChecks({ checks }: { checks?: ResolvedCheck[] }) {
  const failing = (checks ?? []).filter((c) => c && !c.ok);
  return (
    <ul className="uicb-checks" aria-live="polite">
      {failing.map((c, i) => (
        <li key={`${i}:${c.message}`} className="uicb-check">
          <Icon name="flag" size="sm" />
          <span>{c.message}</span>
        </li>
      ))}
    </ul>
  );
}

export function failingChecks(checks?: ResolvedCheck[]): boolean {
  return (checks ?? []).some((c) => c && !c.ok);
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
 * Whether a resolved media URL may be drawn: `https:` (the canon's
 * MEDIA_PROTOCOLS) or a path on this origin (what a workspace or avatar handle
 * resolves to, seam S10), never `http:`, `data:`, `javascript:` or an SVG (an
 * SVG can carry script). Shared by Image and AudioPlayer.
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

/** Human-readable m:ss for the audio player. */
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
