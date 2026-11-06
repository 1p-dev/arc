/**
 * The height a card drew at, remembered per card and per chat width in this browser, so a reload holds the card's
 * place at its real height while the record and the chunk load and nothing beside it moves when it draws
 * (DECISIONS 41). The height is the mount's border box, frame padding included, and the reserve is put on the mount
 * itself (chat/UiCardEntry.tsx), so the two are the same box.
 *
 * Kept unrounded, to the browser's layout unit (1/64 px): a card drawn at 647.875 px that held a 648 px place moved
 * the whole transcript a pixel when it replaced its placeholder (private-repo/1p/plans/ui-cards/). Keyed by the
 * mount's width (`<uiId>@<width>`), because a card is taller in a narrower column: a side panel opened, a phone and a
 * desktop in one browser. A card not yet seen at this width takes its height at the nearest width it was seen at, a
 * better guess than the placeholder's own; an entry from before the widths (`<uiId>` alone) is read the same way
 * and dropped once the card is remembered again.
 *
 * A per-viewer convenience in local storage, never needed for the card to work: a private window, cleared or blocked
 * storage, or a card seen first on another device falls back to the placeholder's own height. The newest 200 entries
 * are kept.
 */
const KEY = "aa:ui-cards:heights";
const KEEP = 200;
/** Chrome lays out in 64ths of a pixel: a height stored to that step is the height drawn. */
const STEP = 64;

type Heights = Record<string, number>;

function read(): Heights {
  try {
    const raw = window.localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Heights) : {};
  } catch {
    return {};
  }
}

const usable = (height: unknown): height is number => typeof height === "number" && Number.isFinite(height) && height > 0;
const toStep = (height: number) => Math.round(height * STEP) / STEP;
const keyOf = (uiId: string, width: number) => `${uiId}@${Math.round(width)}`;

/**
 * The height the card last drew at here at this width; else at the nearest width it was drawn at; else undefined.
 */
export function rememberedHeight(uiId: string, width: number): number | undefined {
  const heights = read();
  const exact = heights[keyOf(uiId, width)];
  if (usable(exact)) return toStep(exact);
  let nearest: { distance: number; height: number } | undefined;
  const prefix = `${uiId}@`;
  for (const [key, height] of Object.entries(heights)) {
    if (!key.startsWith(prefix) || !usable(height)) continue;
    const distance = Math.abs(Number(key.slice(prefix.length)) - width);
    if (Number.isFinite(distance) && (!nearest || distance < nearest.distance)) nearest = { distance, height };
  }
  if (nearest) return toStep(nearest.height);
  const legacy = heights[uiId];
  return usable(legacy) ? toStep(legacy) : undefined;
}

/**
 * The height the card last drew at here at exactly this width, or null when it has only been seen at other widths
 * (or never). The shell's reveal holds on a card whose reserve is a guess (private-repo/1p/plans/ui-cards/details/build-seams.md, "Read by the
 * shell"): a nearest-width height can still be off when the card draws, as on a chat seen at 1440 and opened at 820.
 */
export function rememberedHeightExact(uiId: string, width: number): number | null {
  const exact = read()[keyOf(uiId, width)];
  return usable(exact) ? toStep(exact) : null;
}

/** Remembers the height a card drew at, at the mount's width; the oldest entries go once there are more than 200. */
export function rememberHeight(uiId: string, width: number, height: number): void {
  if (!usable(height) || !(width > 0)) return;
  const px = toStep(height);
  const key = keyOf(uiId, width);
  const heights = read();
  if (heights[key] === px && !(uiId in heights)) return;
  delete heights[uiId];
  delete heights[key];
  heights[key] = px;
  const keys = Object.keys(heights);
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP))) delete heights[old];
  try {
    window.localStorage.setItem(KEY, JSON.stringify(heights));
  } catch {
    /* storage full or blocked: the placeholder keeps its own height */
  }
}
