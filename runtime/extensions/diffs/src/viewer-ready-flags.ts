/**
 * The dataset flags the diff viewer page raises when it has hydrated or failed.
 *
 * `assets/viewer-runtime.js` is a checked-in bundle, built out of band by
 * `bun build` (package.json `build:viewer`), while the reader in `browser.ts`
 * is ordinary source. Both must use these keys.
 */
export const VIEWER_READY_DATASET_KEY = "playerOneDiffsReady";
export const VIEWER_ERROR_DATASET_KEY = "playerOneDiffsError";

/** Has the viewer reported itself hydrated? */
export function isViewerReadyDataset(dataset: Record<string, string | undefined>): boolean {
  return dataset[VIEWER_READY_DATASET_KEY] === "true";
}
