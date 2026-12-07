/**
 * A run holds its turn's context for the accounts it may use beside its origin (Use in Arc step 7, T-1206), so the
 * fallbacks, compactions and harness walks of the run read the one answer the run read; it goes when the run lets go.
 */
import { afterEach, describe, expect, it } from "vitest";
import { holdRunTurnOrigin, readHeldRunTurnUseContext, resetRunTurnOriginsForTest } from "./turn-origin.js";

describe("a run's held turn context", () => {
  afterEach(() => {
    resetRunTurnOriginsForTest();
  });

  it("is read back by run id while the run holds it, and gone once it lets go", () => {
    const context = { unattended: true, outside: false };
    const release = holdRunTurnOrigin(
      "run-turn-use-1",
      { origin: "operator", passedOn: false, scheduledJobs: ["job-1"] },
      "agent:main:main",
      context,
    );

    expect(readHeldRunTurnUseContext("run-turn-use-1")).toEqual(context);

    release();
    expect(readHeldRunTurnUseContext("run-turn-use-1")).toBeUndefined();
  });

  it("is nothing for a run held without one, or a run nobody holds", () => {
    const release = holdRunTurnOrigin("run-turn-use-2", { origin: "operator", passedOn: false }, "agent:main:main");

    expect(readHeldRunTurnUseContext("run-turn-use-2")).toBeUndefined();
    expect(readHeldRunTurnUseContext("run-unknown")).toBeUndefined();
    release();
  });
});
