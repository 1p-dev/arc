import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VIEWER_ERROR_DATASET_KEY, VIEWER_READY_DATASET_KEY, isViewerReadyDataset } from "./viewer-ready-flags.js";

describe("diff viewer readiness dataset keys", () => {
  it("names the Player One keys", () => {
    expect(VIEWER_READY_DATASET_KEY).toBe("playerOneDiffsReady");
    expect(VIEWER_ERROR_DATASET_KEY).toBe("playerOneDiffsError");
  });

  it("reads ready from the key", () => {
    expect(isViewerReadyDataset({ playerOneDiffsReady: "true" })).toBe(true);
    // Controls: only the literal "true" counts, and the key absent is not
    // ready -- the caller then falls through to its shadow-DOM heuristic.
    expect(isViewerReadyDataset({ playerOneDiffsReady: "false" })).toBe(false);
    expect(isViewerReadyDataset({ playerOneDiffsError: "true" })).toBe(false);
    expect(isViewerReadyDataset({})).toBe(false);
  });

  it("the shipped bundle sets the keys the reader accepts", () => {
    const bundle = readFileSync(new URL("../assets/viewer-runtime.js", import.meta.url), "utf8");
    expect(bundle.includes(VIEWER_READY_DATASET_KEY)).toBe(true);
    expect(bundle.includes(VIEWER_ERROR_DATASET_KEY)).toBe(true);
  });
});
