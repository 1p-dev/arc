/**
 * The icons a card may draw, and the few more its chrome draws. The canon
 * catalogue owns the allow-list (`ICONS`, reached through `host/canon`); this
 * file owns only the glyph for each name, the installed lucide-react
 * component. A name outside the canon's list (which includes its reserved
 * lock, key, shield and payment icons) draws nothing through `iconFor`;
 * `icons.parity.test.ts` pins that every canon name has a glyph and the map
 * carries no other.
 *
 * Player One's own chrome (the vault badge's lock, a sortable row's grip, the audio
 * player's controls, a refused picture) draws through `ChromeIcon`, which
 * knows the catalogue's glyphs and these few besides. A name a card chose
 * never goes through it.
 */
import { createElement, type ReactElement } from "react";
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
  Download,
  ExternalLink,
  FileText,
  Filter,
  Flag,
  Globe,
  GripVertical,
  Heart,
  House,
  Image,
  ImageOff,
  Info,
  Lock,
  Mail,
  MapPin,
  Maximize2,
  Minimize2,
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
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { ICONS } from "../host/canon";

/** The lucide glyph for each name the canon allows. */
const GLYPHS: Readonly<Record<string, LucideIcon>> = Object.freeze({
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
  home: House,
  globe: Globe,
  "file-text": FileText,
  image: Image,
  tag: Tag,
  "shopping-cart": ShoppingCart,
  plane: Plane,
  bed: Bed,
  utensils: Utensils,
});

/** The allow-list, the canon's, in its order. */
export const ICON_NAMES: readonly string[] = ICONS;

/** The names this file has a glyph for, for the parity pin. */
export const GLYPH_NAMES: readonly string[] = Object.freeze(Object.keys(GLYPHS));

const ALLOWED: ReadonlySet<string> = new Set(ICONS);

/** The lucide component for an allowed name, or null for any other string. */
export function iconFor(name: unknown): LucideIcon | null {
  if (typeof name !== "string" || !ALLOWED.has(name)) return null;
  return Object.prototype.hasOwnProperty.call(GLYPHS, name) ? GLYPHS[name] : null;
}

const warned = new Set<string>();

/** Say once per name that a card asked for an icon the catalogue does not allow. */
export function warnUnknownIcon(name: unknown): void {
  const key = typeof name === "string" ? name : String(name);
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`ui-cards: icon "${key}" is not in the catalogue allow-list and was not drawn`);
}

/** The icon name spoken as words, for an accessible name derived from it. */
export function iconLabel(name: string): string {
  const spoken = name.replace(/-\d+$/, "").replace(/-/g, " ");
  return spoken.charAt(0).toUpperCase() + spoken.slice(1);
}

/** The glyphs only Player One's chrome draws: never a card's choice, and never reachable through `iconFor`. */
const CHROME_GLYPHS: Readonly<Record<string, LucideIcon>> = Object.freeze({
  lock: Lock,
  "grip-vertical": GripVertical,
  "image-off": ImageOff,
  "volume-x": VolumeX,
  play: Play,
  pause: Pause,
  "maximize-2": Maximize2,
  "minimize-2": Minimize2,
});

/** The chrome-only names, for the parity pin. */
export const CHROME_NAMES: readonly string[] = Object.freeze(Object.keys(CHROME_GLYPHS));

/** A glyph drawn as chrome: decorative, 16 px, or 14 px as `size="sm"`. Unknown names draw nothing. */
export function ChromeIcon({ name, size = "md", className }: { name: string; size?: "sm" | "md"; className?: string }): ReactElement | null {
  const own = (table: Readonly<Record<string, LucideIcon>>) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : null);
  const glyph = own(GLYPHS) ?? own(CHROME_GLYPHS);
  if (!glyph) return null;
  return createElement(glyph, {
    "aria-hidden": true,
    className: className ? `uc-icon ${className}` : "uc-icon",
    "data-size": size === "sm" ? "sm" : undefined,
    strokeWidth: 2,
  } as LucideProps);
}
