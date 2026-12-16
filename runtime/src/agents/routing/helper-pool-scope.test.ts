/**
 * A helper job's side calls (the search ranker's decision) pay from the pool of the chat they work for: the scope's
 * pool when the run carries one, else the helper context's, and nothing is added when no pool is named.
 */
import { describe, expect, it } from "vitest";
import { effectiveTurnUseContext, runInTurnUseScope } from "../turn-use-scope.js";
import { withHelperPoolScope } from "./helper-model.runtime.js";

const ctx = (poolId?: string) => ({ agentId: "main", ...(poolId ? { poolId } : {}) });

describe("withHelperPoolScope", () => {
  it("names the context's pool for a call made outside any run, and leaves the turn outside", () => {
    withHelperPoolScope(ctx("g1"), () => {
      expect(effectiveTurnUseContext(undefined)).toMatchObject({ outside: true, poolId: "g1" });
    });
  });

  it("keeps the run's own pool when the scope carries one, whatever the context names", () => {
    for (const [scoped, named] of [
      ["g1", "default"],
      ["default", "g1"],
    ] as const) {
      runInTurnUseScope({ unattended: false, outside: false, poolId: scoped }, () => {
        withHelperPoolScope(ctx(named), () => {
          expect(effectiveTurnUseContext(undefined)).toEqual({ unattended: false, outside: false, poolId: scoped });
        });
      });
    }
  });

  it("fills in the context's pool for a run whose scope names none, never widening its flags", () => {
    runInTurnUseScope({ unattended: true, outside: true }, () => {
      withHelperPoolScope(ctx("g1"), () => {
        expect(effectiveTurnUseContext(undefined)).toEqual({ unattended: true, outside: true, poolId: "g1" });
      });
    });
  });

  it("names Default Pool when the context names it, and adds nothing when nothing is named", () => {
    withHelperPoolScope(ctx("default"), () => {
      expect(effectiveTurnUseContext(undefined).poolId).toBe("default");
    });
    withHelperPoolScope(ctx(), () => {
      expect(effectiveTurnUseContext(undefined).poolId).toBeUndefined();
    });
  });
});
