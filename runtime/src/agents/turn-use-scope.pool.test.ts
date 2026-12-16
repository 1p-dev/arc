/**
 * The pool a run resolved rides its turn context, as the turn's flags do: held by the scope, kept by a nested scope,
 * kept when a call passes a context, held with the run's origin and re-entered inside a lane's task, so a side call made in a busy lane is paid
 * from the chat's own pool. Every case for a named pool (`g1`) and for Default Pool.
 */
import { describe, expect, it } from "vitest";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { holdRunTurnOrigin, readHeldRunTurnUseContext } from "./turn-origin.js";
import { effectiveTurnUseContext, OUTSIDE_ANY_TURN, runInTurnUseScope, runOutsideAnyTurn } from "./turn-use-scope.js";

const INSIDE = { unattended: false, outside: false };

describe.each(["g1", "default"])("the turn's pool (%s)", (poolId) => {
  it("is read from the scope by a call that passes nothing", () => {
    runInTurnUseScope({ ...INSIDE, poolId }, () => {
      expect(effectiveTurnUseContext(undefined)).toEqual({ ...INSIDE, poolId });
    });
  });

  it("is kept when a call passes a context, and a passed pool never replaces the run's", () => {
    runInTurnUseScope({ ...INSIDE, poolId }, () => {
      expect(effectiveTurnUseContext({ outside: false }).poolId).toBe(poolId);
      expect(effectiveTurnUseContext({ outside: false, poolId: poolId === "g1" ? "default" : "g1" }).poolId).toBe(
        poolId,
      );
      expect(effectiveTurnUseContext(OUTSIDE_ANY_TURN).poolId).toBe(poolId);
    });
  });

  it("is what a caller outside a run passes, normalised, and no pool when it passes none", () => {
    expect(effectiveTurnUseContext({ outside: false, poolId: ` ${poolId.toUpperCase()} ` }).poolId).toBe(poolId);
    expect(effectiveTurnUseContext({ outside: false }).poolId).toBeUndefined();
    expect(effectiveTurnUseContext(undefined).poolId).toBeUndefined();
  });

  it("stays the first one known in a nested scope, and is filled in by an inner one when the outer has none", () => {
    runInTurnUseScope({ ...INSIDE, poolId }, () => {
      runInTurnUseScope({ ...INSIDE, poolId: poolId === "g1" ? "default" : "g1" }, () => {
        expect(effectiveTurnUseContext(undefined).poolId).toBe(poolId);
      });
    });
    runInTurnUseScope(INSIDE, () => {
      runInTurnUseScope({ ...INSIDE, poolId }, () => {
        expect(effectiveTurnUseContext(undefined).poolId).toBe(poolId);
      });
    });
  });

  it("is left behind by a call for no turn", () => {
    runInTurnUseScope({ ...INSIDE, poolId }, () => {
      runOutsideAnyTurn(() => {
        expect(effectiveTurnUseContext(undefined).poolId).toBeUndefined();
      });
    });
  });

  it("survives a busy lane: held with the run's origin, read back by run id inside the lane's task", async () => {
    const lane = `pool-lane-${poolId}-${Date.now()}`;
    const runId = `pool-run-${poolId}-${Date.now()}`;
    // The run holds its context (as run.ts does with its origin); a task drained later by a lane reads it back by run id
    // and enters it, so nothing the caller set before enqueueing is relied on.
    const releaseHold = holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, "agent:main:main", {
      ...INSIDE,
      poolId,
    });
    let release: () => void = () => undefined;
    const busy = enqueueCommandInLane(lane, () => new Promise<void>((resolve) => (release = resolve)));
    let seen: string | undefined = "unset";
    const queued = enqueueCommandInLane(lane, () =>
      runInTurnUseScope(readHeldRunTurnUseContext(runId) ?? INSIDE, async () => {
        await Promise.resolve();
        seen = effectiveTurnUseContext(undefined).poolId;
      }),
    );
    release();
    await busy;
    await queued;
    releaseHold();
    expect(seen).toBe(poolId);
  });
});
