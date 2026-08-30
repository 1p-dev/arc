/**
 * The orchestrator's export surface, pinned across its split.
 *
 * Splitting a 1,957-line module into pieces has one characteristic failure,
 * and neither the seam-parity test nor the import-graph budget can see it: a
 * helper that was private becomes exported because a sibling piece now needs
 * it. Nothing breaks, nothing fails, and the module's door is quietly wider
 * than it was -- which for this module means a caller can reach past
 * `checkJob` into the reaper, the attention writer or the resume parker, each
 * of which mutates a job and expects to be the only one doing it on that tick.
 *
 * So the surface is asserted EXACTLY, not as a subset. Six names, and the list
 * is the same before and after the split.
 */
import { describe, expect, it } from "vitest";

import * as orchestrator from "./orchestrator.js";

/** Every name the orchestrator module is allowed to expose. */
const SURFACE = [
  "checkJob",
  "classifyStuckClaim",
  "createOrchestrationService",
  "resumeJob",
] as const;

describe("the orchestrator's export surface", () => {
  it("is exactly the four runtime names, no more", () => {
    // `toSorted()` on both sides, and equality rather than containment: a
    // gained export fails here and nowhere else.
    expect(Object.keys(orchestrator).toSorted()).toEqual([...SURFACE].toSorted());
  });

  it("keeps every one of them callable", () => {
    // Vacuity guard: an equality against an empty object would otherwise pass
    // if the module failed to load its bindings.
    for (const name of SURFACE) {
      expect(orchestrator[name], name).toBeTypeOf("function");
    }
  });

  it("exposes none of the private machinery a caller could misuse", () => {
    // Each of these mutates a job and assumes it is the only writer on the
    // tick. They are the pieces the split moves into siblings, which is
    // exactly when one of them is most likely to become exported by accident.
    for (const priv of [
      "resetTask",
      "reapZombieRuns",
      "startupRecovery",
      "alertOperator",
      "bubbleAttentionToCaller",
      "parkResumeWithNoRunnableRun",
      "reconcileResumeAttention",
      "clearCompletedResumeAttention",
      "clearSupersededResumeRequest",
      "deliverCompletedJobTurn",
      "deliverCancelledJobTurn",
      "canSetNeedsResume",
      "setNeedsResume",
      "pauseForOperatorSteering",
      "syncJobSnapshot",
    ]) {
      expect(Object.keys(orchestrator), priv).not.toContain(priv);
    }
  });
});
