/**
 * The pure parts of the Easy Rider side panel (planning/easy-rider/SIDEBAR.md):
 * what it remembers between openings, which face it sets, which agents get a
 * chip, and how one agent's chats are split and dated.
 *
 * Nothing here touches React or the gateway. The page next door owns the
 * fetching and does it through the site's own hooks -- the session index for
 * the lists and the pins, the agent usage store for the chips, the project
 * context for the scope -- so the panel adds no gateway calls of its own.
 */
import { rankAgentsByUsage, type AgentUsageMap } from "@/hooks/useAgentUsage";

// ---------------------------------------------------------------------------
// What the panel remembers
// ---------------------------------------------------------------------------

/**
 * Per SURFACE, not per browser profile: one person can have the desktop panel
 * and the extension's open at once, and each should reopen on what it had.
 * The web view is the companion's own, so localStorage here is the panel's.
 */
const RIDER_PANEL_STATE_KEY = "aa:riderPanel";

/** The face the panel sets: the host operating system's, or the site's Inter. */
export type RiderFont = "os" | "inter";

export type RiderPanelState = {
  /** The agent the panel was last on, so reopening shows it again. */
  agentId: string | null;
  /** The chat it was last on, or null when it was showing the chat list. */
  sessionKey: string | null;
  font: RiderFont;
  /** Keep the panel on screen: a click away or Esc no longer dismisses it.
   *  The page holds the state; the shell reads it off the URL's hash. */
  pinned: boolean;
};

export const DEFAULT_RIDER_PANEL_STATE: RiderPanelState = {
  agentId: null,
  sessionKey: null,
  font: "os",
  pinned: false,
};

/** A missing `surface` still gets a slot of its own rather than sharing one
 *  with a named surface, so a panel opened without identifiers cannot
 *  overwrite the companion's remembered chat. */
export function riderStorageKey(surface: string | null | undefined): string {
  return `${RIDER_PANEL_STATE_KEY}:${surface ?? "unknown"}`;
}

function coerceState(raw: unknown): RiderPanelState {
  if (!raw || typeof raw !== "object") return DEFAULT_RIDER_PANEL_STATE;
  const value = raw as Record<string, unknown>;
  return {
    agentId: typeof value.agentId === "string" && value.agentId ? value.agentId : null,
    sessionKey: typeof value.sessionKey === "string" && value.sessionKey ? value.sessionKey : null,
    font: value.font === "inter" ? "inter" : "os",
    pinned: value.pinned === true,
  };
}

export function readRiderPanelState(surface: string | null | undefined): RiderPanelState {
  try {
    return coerceState(JSON.parse(localStorage.getItem(riderStorageKey(surface)) ?? "null"));
  } catch {
    // Storage can be unavailable in private or restricted browser contexts.
    return DEFAULT_RIDER_PANEL_STATE;
  }
}

export function writeRiderPanelState(
  surface: string | null | undefined,
  patch: Partial<RiderPanelState>,
): RiderPanelState {
  const next = { ...readRiderPanelState(surface), ...patch };
  try {
    localStorage.setItem(riderStorageKey(surface), JSON.stringify(next));
  } catch {
    // As above: remembering is a convenience, never a precondition.
  }
  return next;
}

// ---------------------------------------------------------------------------
// Keeping the panel open, where the shell can see it
// ---------------------------------------------------------------------------

/**
 * The token the pin writes into the page URL's fragment: `#pinned` present when
 * the panel is pinned, absent when it is not.
 *
 * The panel is a page in a web view and the window is the shell's, so the two
 * need a way to agree on "do not dismiss this when the person clicks away". The
 * URL is that way, and it needs no bridge: both shells already watch the web
 * view's address, so a `history.replaceState` here is a message they receive
 * without either side calling the other.
 *
 * A fragment is not a query, so there is no `URLSearchParams` spelling to
 * round-trip through -- `pinned=` is a different string from `pinned`, and the
 * shells match the exact token. It is treated as an `&`-separated token list
 * instead, which leaves anything else in the fragment exactly as it was.
 */
export const RIDER_PINNED_HASH_TOKEN = "pinned";

function hashTokens(hash: string): string[] {
  return hash.replace(/^#/, "").split("&").filter((token) => token.length > 0);
}

/** True when this fragment says the panel is pinned. */
export function riderHashPinned(hash: string): boolean {
  return hashTokens(hash).includes(RIDER_PINNED_HASH_TOKEN);
}

/**
 * The same fragment with the pin token added or removed, including its leading
 * `#`, and the empty string when nothing is left -- a bare `#` in the address
 * is a fragment of its own and would read as a change on every stamp.
 */
export function riderHashWithPinned(hash: string, pinned: boolean): string {
  const tokens = hashTokens(hash).filter((token) => token !== RIDER_PINNED_HASH_TOKEN);
  if (pinned) tokens.push(RIDER_PINNED_HASH_TOKEN);
  return tokens.length > 0 ? `#${tokens.join("&")}` : "";
}

/**
 * The token the header's close button writes into the fragment: `#close`,
 * present for one frame. The same channel as the pin (above), for the same
 * reason: the window is the shell's, the page cannot close it, and both shells
 * already read the address. The shell that sees the token hides the panel; the
 * page takes it off again straight away so that a reload, a copied address or
 * the next show never reads as a second request (operator, 2026-09-13: "can
 * we put a close button on the top right of the header too").
 */
export const RIDER_CLOSE_HASH_TOKEN = "close";

/** True when this fragment asks the shell to put the panel away. */
export function riderHashCloses(hash: string): boolean {
  return hashTokens(hash).includes(RIDER_CLOSE_HASH_TOKEN);
}

/** The same fragment with the close token added or removed; see riderHashWithPinned. */
export function riderHashWithClose(hash: string, close: boolean): string {
  const tokens = hashTokens(hash).filter((token) => token !== RIDER_CLOSE_HASH_TOKEN);
  if (close) tokens.push(RIDER_CLOSE_HASH_TOKEN);
  return tokens.length > 0 ? `#${tokens.join("&")}` : "";
}

/**
 * Ask the shell to put the panel away: stamp the token, let the shell's address
 * watcher see it, take it off on the next frame. `replaceState` both times, as
 * with the pin: none of this is a place to go back to.
 */
export function riderRequestPanelClose(): void {
  const stamp = (hash: string) =>
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}${hash}`,
    );
  stamp(riderHashWithClose(window.location.hash, true));
  window.requestAnimationFrame(() => stamp(riderHashWithClose(window.location.hash, false)));
}

// ---------------------------------------------------------------------------
// The face
// ---------------------------------------------------------------------------

/**
 * The site's own stack, as tailwind.config.ts declares it. Repeated here as a
 * string because the panel sets `font-family` inline on its root rather than
 * through a class: the choice is per web view and changes without a rebuild.
 */
export const RIDER_SITE_FONT_STACK =
  'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

const MAC_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", Helvetica, Arial, sans-serif';

const WINDOWS_FONT_STACK =
  '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';

/**
 * The operating system's own face by default, read from `os` in the URL --
 * San Francisco on the Mac, Segoe UI on Windows (SIDEBAR.md, "Fonts follow the
 * operating system by default"). Nothing native is involved: the companion
 * reports which machine it is on and the page picks the stack.
 *
 * An operating system we do not recognise, or no `os` at all, falls back to the
 * site's own face rather than guessing.
 */
export function riderFontStack(os: string | null | undefined, font: RiderFont): string {
  if (font === "inter") return RIDER_SITE_FONT_STACK;
  const value = (os ?? "").toLowerCase();
  if (/mac|darwin|os\s*x|ios/.test(value)) return MAC_FONT_STACK;
  if (/win/.test(value)) return WINDOWS_FONT_STACK;
  return RIDER_SITE_FONT_STACK;
}

// ---------------------------------------------------------------------------
// The header's agent chips
// ---------------------------------------------------------------------------

/**
 * How many recent agents the header shows. Three while each was a chip with a
 * name on it; five since the names moved into the hover popup (operator,
 * 2026-09-13: "trying to put the names is too much"). Five overlapping faces
 * plus the "+" measure 152 px, and the bar has 160 px for them at the shells'
 * minimum panel width of 320 px -- the maths is written out in
 * `components/rider/RiderHeader.tsx`.
 */
export const RIDER_AGENT_CHIP_COUNT = 5;

/**
 * The faces in the header: the site's own recency ranking
 * (`rankAgentsByUsage`, most recent first), with the agent currently open
 * pulled to the front.
 *
 * Pulling it forward is what makes "picking an agent from the search puts it
 * first among the chips" true immediately, before the usage store has recorded
 * anything -- usage is recorded when a chat actually STARTS, so a freshly
 * chosen agent has no score yet and would otherwise drop straight back out of
 * the row the moment it was chosen.
 */
export function riderAgentChips<T extends { id: string; name?: string; isDefault?: boolean }>(
  agents: T[],
  usage: AgentUsageMap,
  currentAgentId: string | null | undefined,
  limit: number = RIDER_AGENT_CHIP_COUNT,
): T[] {
  const ranked = rankAgentsByUsage(agents, usage);
  // The open agent is not a shortcut to anywhere: it sits in the bar below
  // with the picker's chevron, so the row is the OTHER recent agents (operator,
  // 2026-09-13: "the shortcuts at the top header (the agents) shouldnt show
  // the currently selected agent").
  return ranked.filter((agent) => agent.id !== currentAgentId).slice(0, limit);
}

// ---------------------------------------------------------------------------
// The chat list
// ---------------------------------------------------------------------------

export type RiderChatRow = { key: string; updatedAt?: number | null };

export type RiderChatSections<Row extends RiderChatRow> = {
  pinned: Row[];
  recent: Row[];
};

/**
 * "Pinned" above "Recent", each most recently changed first (SIDEBAR.md,
 * "Agent selected, no chat open"). Pins are the site's pins -- the same rows
 * the sidebar's chat list shows -- so a chat pinned here is pinned there.
 *
 * Rows arrive from two queries (the recent window and the dedicated pinned
 * query) and can overlap, so the first row for a key wins and the duplicate is
 * dropped. A row with no timestamp sorts last rather than to the top, which is
 * what `undefined` would do through a plain subtraction.
 */
export function splitRiderChats<Row extends RiderChatRow>(
  rows: readonly Row[],
  pinnedKeys: ReadonlySet<string>,
): RiderChatSections<Row> {
  const seen = new Set<string>();
  const pinned: Row[] = [];
  const recent: Row[] = [];
  for (const row of rows) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    (pinnedKeys.has(row.key) ? pinned : recent).push(row);
  }
  const byRecency = (a: Row, b: Row) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  return { pinned: pinned.sort(byRecency), recent: recent.sort(byRecency) };
}

const DAY_MS = 86_400_000;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function startOfDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * The relative time at the right of a chat row: "2m", "1h", "Yesterday",
 * "Mon", "3 Sep" (SIDEBAR.md). Minutes and hours while the chat is still
 * today, then the day it was, then the date.
 *
 * Day boundaries are calendar days, not multiples of 24 hours: a chat from
 * 11pm last night reads "Yesterday" at 1am, which is what the operator means
 * by it.
 *
 * The day and month names are a fixed table rather than `toLocaleDateString`,
 * because the column is 62 px wide and the exact words were designed into it:
 * `en-GB` abbreviates September to "Sept", and another web view's locale would
 * put the month before the day or spell it in its own language.
 */
export function riderRelativeTime(updatedAt: number | null | undefined, now = Date.now()): string {
  if (!updatedAt) return "";
  const diff = now - updatedAt;
  if (diff < 60_000) return "now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const days = Math.round((startOfDay(now) - startOfDay(updatedAt)) / DAY_MS);
  if (days <= 0) return `${Math.floor(minutes / 60)}h`;
  if (days === 1) return "Yesterday";
  const date = new Date(updatedAt);
  if (days < 7) return WEEKDAYS[date.getDay()];
  const year = date.getFullYear();
  const stamp = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return year === new Date(now).getFullYear() ? stamp : `${stamp} ${year}`;
}
