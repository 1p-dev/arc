/**
 * The dataset flags the diff viewer page raises when it has hydrated, and the
 * spellings the screenshot path accepts.
 *
 * This is a wire between two halves of the product that do NOT ship as one
 * artefact. `assets/viewer-runtime.js` is a checked-in bundle, built out of
 * band by `bun build` (package.json `build:viewer`), while the reader in
 * `browser.ts` is ordinary source. Rename one side only and the wait silently
 * degrades to its shadow-DOM heuristic on every render until somebody rebuilds
 * the bundle -- a slow, quiet failure rather than a loud one.
 *
 * So the reader accepts both keys, the source raises both, and the bundle picks
 * the Player One key up whenever it is next rebuilt. No ordering requirement, and no
 * hand-editing of a build artefact.
 */
export const VIEWER_READY_DATASET_KEY = "playerOneDiffsReady";
export const LEGACY_VIEWER_READY_DATASET_KEY = "playerOneDiffsReady";
export const VIEWER_ERROR_DATASET_KEY = "playerOneDiffsError";
export const LEGACY_VIEWER_ERROR_DATASET_KEY = "playerOneDiffsError";

export const ACCEPTED_VIEWER_READY_DATASET_KEYS = [VIEWER_READY_DATASET_KEY, LEGACY_VIEWER_READY_DATASET_KEY] as const;

export const ACCEPTED_VIEWER_ERROR_DATASET_KEYS = [VIEWER_ERROR_DATASET_KEY, LEGACY_VIEWER_ERROR_DATASET_KEY] as const;

/** Has the viewer reported itself hydrated, under either key? */
export function isViewerReadyDataset(dataset: Record<string, string | undefined>): boolean {
  return ACCEPTED_VIEWER_READY_DATASET_KEYS.some((key) => dataset[key] === "true");
}
