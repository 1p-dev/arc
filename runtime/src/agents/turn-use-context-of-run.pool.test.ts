/**
 * The turn context a run reads carries the pool the run resolved, for its caller's side calls (spoken replies,
 * inbound media, Auto's ask, a title): the pool the caller resolved, else the session's own, else none.
 */
import { describe, expect, it } from "vitest";
import { readTurnUseContextOfRun, withTurnPool } from "./turn-use-context-of-run.js";

describe.each(["g1", "default"])("the pool of a run's turn context (%s)", (poolId) => {
  it("is the one the caller resolved, normalised", () => {
    expect(readTurnUseContextOfRun({ trigger: "cron", poolId: ` ${poolId.toUpperCase()} ` })).toEqual({
      unattended: true,
      outside: false,
      poolId,
    });
  });

  it("is added to a context a door built itself, and a caller's resolved pool wins over the session's", () => {
    expect(withTurnPool({ unattended: false, outside: false }, undefined, poolId)).toEqual({
      unattended: false,
      outside: false,
      poolId,
    });
  });
});

describe("a turn with no session and no resolved pool", () => {
  it("names no pool: Default Pool, as ever", () => {
    expect(readTurnUseContextOfRun({ trigger: "cron" })).toEqual({ unattended: true, outside: false });
    expect(withTurnPool({ unattended: false, outside: false }, undefined)).toEqual({
      unattended: false,
      outside: false,
    });
  });
});
