import { describe, expect, it } from "vitest";
import {
  getCompactionSafeguardRuntime,
  setActiveCompactionOperationId,
  setCompactionSafeguardRuntime,
} from "./compaction-safeguard-runtime.js";

describe("compaction safeguard runtime", () => {
  it("binds an operation id and restores the prior runtime from finally", () => {
    const sessionManager = {};
    const previous = {
      safeguardEnabled: true,
      checkpointOutputAllowanceTokens: 4_000,
    } as const;
    setCompactionSafeguardRuntime(sessionManager, previous);

    const clear = setActiveCompactionOperationId(sessionManager, "run-1:diag-1", {
      forcedFirstKeptEntryId: "user-entry-2",
    });
    try {
      expect(getCompactionSafeguardRuntime(sessionManager)).toEqual({
        ...previous,
        activeOperationId: "run-1:diag-1",
        forcedFirstKeptEntryId: "user-entry-2",
      });
      throw new Error("compact failed");
    } catch (error) {
      expect(error).toEqual(new Error("compact failed"));
    } finally {
      clear();
    }

    expect(getCompactionSafeguardRuntime(sessionManager)).toEqual(previous);
    setCompactionSafeguardRuntime(sessionManager, null);
  });

  it("does not let an older cleanup clobber a newer operation binding", () => {
    const sessionManager = {};
    const clearFirst = setActiveCompactionOperationId(sessionManager, "operation-1");
    const clearSecond = setActiveCompactionOperationId(sessionManager, "operation-2");

    clearFirst();
    expect(getCompactionSafeguardRuntime(sessionManager)?.activeOperationId).toBe("operation-2");
    clearSecond();
    expect(getCompactionSafeguardRuntime(sessionManager)?.activeOperationId).toBe("operation-1");
    clearFirst();
    expect(getCompactionSafeguardRuntime(sessionManager)).toBeNull();
  });
});
