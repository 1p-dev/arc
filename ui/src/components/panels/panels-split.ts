/**
 * The split the person last dragged to with tabs open, per browser (private-repo/1p/plans/panels/ B6), as the tabs' share of the
 * width. Beside a chat the default is the old wide preview's 73% (operator, 2026-10-13: 60 left too much chat beside
 * the tab); the key's v2 dropped any split saved against the first default. Beside a page (ruling 35) the page is
 * what the person works in, so the tabs start at half and keep a split of their own.
 */
export const CHAT_SPLIT = { key: "player-one:panels-split:v2", fallback: 73 } as const;
export const PAGE_SPLIT = { key: "player-one:page-tabs-split", fallback: 50 } as const;

export type PanelsSplit = { key: string; fallback: number };

const MIN = 35;
const MAX = 85;

export function readPanelsSplit(split: PanelsSplit): number {
  try {
    const value = Number(window.localStorage.getItem(split.key));
    return Number.isFinite(value) && value >= MIN && value <= MAX ? value : split.fallback;
  } catch {
    return split.fallback;
  }
}

export function savePanelsSplit(split: PanelsSplit, size: number): void {
  try {
    window.localStorage.setItem(split.key, String(Math.round(Math.min(MAX, Math.max(MIN, size)))));
  } catch {
    // Storage unavailable: the split is not remembered.
  }
}
