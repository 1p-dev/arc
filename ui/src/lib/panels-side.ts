/**
 * Which side of the chat the tabs open on, the person's one choice for every chat (Frank, 2026-11-18: "i would also
 * like a new ability to put the preview tabs on the left, it should be an option - so you can flip sides"). Right is
 * where they have always opened. It applies on a desktop and in a wide window only: a phone shows the tabs as a tab of
 * its own beside Chat, so it has no side. Chat settings › All chats › Display sets it, and the `panels` tool's `side`
 * action does the same for an agent.
 *
 * Kept on the instance's ui.prefs (`panels.side`, which the runtime's `panels/side.ts` owns; a test beside it pins the
 * key and the two words), so it follows the person to every browser they sign in from. Mirrored in this browser
 * (`player-one:panels-side`) so the first paint is already on the right side and a chat never flips as it loads.
 */

export const PANELS_SIDES = ["right", "left"] as const;
export type PanelsSide = (typeof PANELS_SIDES)[number];

export const DEFAULT_PANELS_SIDE: PanelsSide = "right";
export const PANELS_SIDE_PREFS_KEY = "panels.side";
export const PANELS_SIDE_STORAGE_KEY = "player-one:panels-side";
/** A side chosen in this browser that the instance has not taken yet (`usePanelsSide`'s `sendPanelsSide`). */
export const PANELS_SIDE_UNSENT_KEY = "player-one:panels-side-unsent";

/** The words for each side, in the order the choice shows them. */
export const PANELS_SIDE_LABEL: Record<PanelsSide, string> = {
  right: "Right",
  left: "Left",
};

/** A stored value as the side it means: anything unknown is the default. */
export function readPanelsSide(value: unknown): PanelsSide {
  return typeof value === "string" && (PANELS_SIDES as readonly string[]).includes(value)
    ? (value as PanelsSide)
    : DEFAULT_PANELS_SIDE;
}

export function readPanelsSideMirror(): PanelsSide | null {
  try {
    const raw = window.localStorage.getItem(PANELS_SIDE_STORAGE_KEY);
    return raw === null ? null : readPanelsSide(raw);
  } catch {
    return null;
  }
}

export function writePanelsSideMirror(side: PanelsSide): void {
  try {
    if (side === DEFAULT_PANELS_SIDE) window.localStorage.removeItem(PANELS_SIDE_STORAGE_KEY);
    else window.localStorage.setItem(PANELS_SIDE_STORAGE_KEY, side);
  } catch {
    /* storage refused: the server copy still holds */
  }
}

export function readUnsentPanelsSide(): PanelsSide | null {
  try {
    const raw = window.localStorage.getItem(PANELS_SIDE_UNSENT_KEY);
    return raw === null ? null : readPanelsSide(raw);
  } catch {
    return null;
  }
}

/** Marks `side` as not yet taken by the instance, or, with null, as taken. */
export function writeUnsentPanelsSide(side: PanelsSide | null): void {
  try {
    if (side === null) window.localStorage.removeItem(PANELS_SIDE_UNSENT_KEY);
    else window.localStorage.setItem(PANELS_SIDE_UNSENT_KEY, side);
  } catch {
    /* storage refused: a write that fails is then this tab's only */
  }
}

/**
 * The side this tab shows: one value for the whole page, so the chat's layout, the choice in Chat settings and the
 * tabs' toggle agree. It starts from this browser's mirror and takes the server's value when `PanelsSideSync` reads
 * it; a change goes into the mirror at once.
 */
let current: PanelsSide = typeof window === "undefined" ? DEFAULT_PANELS_SIDE : (readPanelsSideMirror() ?? DEFAULT_PANELS_SIDE);
const listeners = new Set<() => void>();

export function getPanelsSide(): PanelsSide {
  return current;
}

export function subscribePanelsSide(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Shows `side` in this tab: the mirror, and everything reading it. Writes nothing to the server. */
export function showPanelsSide(side: PanelsSide): void {
  writePanelsSideMirror(side);
  if (side === current) return;
  current = side;
  for (const listener of listeners) listener();
}
