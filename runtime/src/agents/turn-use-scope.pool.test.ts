/**
 * The pool a run resolved rides its turn context, as the turn's flags do: held by the scope, kept by a nested scope,
 * kept when a call passes a context, and re-entered inside a lane's task, so a side call made in a busy lane is paid
 * from the chat's own pool. Every case for a named pool (`g1`) and for Default Pool.
 */
import { describe, expect, it } from "vitest";
import { enqueueCommandInLane } from "../process/command-queue.js";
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

  it("survives a busy lane: captured at the call, entered inside the lane's task", async () => {
    const lane = `pool-lane-${poolId}-${Date.now()}`;
    let release: () => void = () => undefined;
    const busy = enqueueCommandInLane(lane, () => new Promise<void>((resolve) => (release = resolve)));
    // The caller's context, read at the call (as run.ts and compact.ts do), then entered inside the task itself.
    const captured = { ...INSIDE, poolId };
    let seen: string | undefined = "unset";
    const queued = enqueueCommandInLane(lane, () =>
      runInTurnUseScope(captured, async () => {
        await Promise.resolve();
        seen = effectiveTurnUseContext(undefined).poolId;
      }),
    );
    release();
    await busy;
    await queued;
    expect(seen).toBe(poolId);
  });
});
