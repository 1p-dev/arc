/**
 * The icons a card may draw. The canon catalogue owns the allow-list
 * (`ICONS`, reached through `host/canon`); this file owns only the glyph for
 * each name, the installed lucide-react component. A name outside the canon's
 * list (which includes its reserved lock, key, shield and payment icons)
 * draws nothing; `icons.parity.test.ts` pins that every canon name has a
 * glyph and the map carries no other.
 */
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
  Heart,
  House,
  Image,
  Info,
  Mail,
  MapPin,
  Minus,
  Pencil,
  Phone,
  Plane,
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
  X,
  type LucideIcon,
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
