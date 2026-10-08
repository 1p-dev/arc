/**
 * The height a card drew at, remembered per card in this browser, so a reload
 * holds the card's place at its real height while the record and the chunk
 * load and nothing below it moves when it draws (DECISIONS 41). A per-viewer
 * convenience in local storage, never needed for the card to work: a private
 * window, cleared or blocked storage, or a card seen first on another device
 * falls back to the placeholder's own height. The newest 200 cards are kept.
 */
const KEY = "aa:ui-cards:heights";
const KEEP = 200;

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

/** The height the card last drew at here, in whole pixels, or undefined. */
export function rememberedHeight(uiId: string): number | undefined {
  const height = read()[uiId];
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? Math.round(height) : undefined;
}

/** Remembers the height a card drew at; the oldest entries go once there are more than 200. */
export function rememberHeight(uiId: string, height: number): void {
  const px = Math.round(height);
  if (!(px > 0)) return;
  const heights = read();
  if (heights[uiId] === px) return;
  delete heights[uiId];
  heights[uiId] = px;
  const ids = Object.keys(heights);
  for (const old of ids.slice(0, Math.max(0, ids.length - KEEP))) delete heights[old];
  try {
    window.localStorage.setItem(KEY, JSON.stringify(heights));
  } catch {
    /* storage full or blocked: the placeholder keeps its own height */
  }
}
