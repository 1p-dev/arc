import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACCEPTED_VIEWER_ERROR_DATASET_KEYS,
  ACCEPTED_VIEWER_READY_DATASET_KEYS,
  LEGACY_VIEWER_ERROR_DATASET_KEY,
  LEGACY_VIEWER_READY_DATASET_KEY,
  VIEWER_ERROR_DATASET_KEY,
  VIEWER_READY_DATASET_KEY,
  isViewerReadyDataset,
} from "./viewer-ready-flags.js";

/**
 * R2 lane C: the diff viewer's readiness flag is dual-named.
 *
 * This one is a wire between two halves of our own product that do NOT ship as
 * one artefact. `assets/viewer-runtime.js` is a CHECKED-IN bundle built by
 * `bun build` (package.json `build:viewer`), and the screenshot path in
 * `browser.ts` waits on the flag that bundle sets. Rename one side and the wait
 * silently falls back to its shadow-DOM heuristic on every render until someone
 * rebuilds the asset -- which is exactly the failure a dual name removes.
 *
 * So: the reader accepts either key, the source sets both, and the bundle is
 * left alone. It picks the Player One key up the next time it is rebuilt, and nothing
 * has to happen in a particular order for the viewer to keep working.
 */
describe("diff viewer readiness dataset keys", () => {
  it("names the Player One key and keeps the Player One one accepted", () => {
    expect(VIEWER_READY_DATASET_KEY).toBe("playerOneDiffsReady");
    expect(LEGACY_VIEWER_READY_DATASET_KEY).toBe("playerOneDiffsReady");
    expect(VIEWER_ERROR_DATASET_KEY).toBe("playerOneDiffsError");
    expect(LEGACY_VIEWER_ERROR_DATASET_KEY).toBe("playerOneDiffsError");
    expect([...ACCEPTED_VIEWER_READY_DATASET_KEYS]).toEqual(["playerOneDiffsReady", "playerOneDiffsReady"]);
    expect([...ACCEPTED_VIEWER_ERROR_DATASET_KEYS]).toEqual(["playerOneDiffsError", "playerOneDiffsError"]);
  });

  it("reads ready from either key", () => {
    expect(isViewerReadyDataset({ playerOneDiffsReady: "true" })).toBe(true);
    expect(isViewerReadyDataset({ playerOneDiffsReady: "true" })).toBe(true);
    expect(isViewerReadyDataset({ playerOneDiffsReady: "true", playerOneDiffsReady: "true" })).toBe(true);
    // Controls: only the literal "true" counts, and neither key present is not
    // ready -- the caller then falls through to its shadow-DOM heuristic.
    expect(isViewerReadyDataset({ playerOneDiffsReady: "false" })).toBe(false);
    expect(isViewerReadyDataset({ playerOneDiffsError: "true" })).toBe(false);
    expect(isViewerReadyDataset({})).toBe(false);
  });

  it("the shipped bundle still sets a key the reader accepts", () => {
    // Written to survive the rebuild rather than to record its absence: it
    // passes on the bundle in the tree today (legacy key) and on the bundle a
    // `pnpm --filter @player-one/diffs build:viewer` produces (both keys).
    const bundle = readFileSync(new URL("../assets/viewer-runtime.js", import.meta.url), "utf8");
    expect(ACCEPTED_VIEWER_READY_DATASET_KEYS.some((key) => bundle.includes(key))).toBe(true);
    expect(ACCEPTED_VIEWER_ERROR_DATASET_KEYS.some((key) => bundle.includes(key))).toBe(true);
  });
});
