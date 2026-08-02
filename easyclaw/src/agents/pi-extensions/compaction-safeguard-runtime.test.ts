import { describe, expect, it } from "vitest";
import {
  getCompactionSafeguardRuntime,
  setActiveCompactionOperationId,
  setCompactionReportHandoff,
  setCompactionSafeguardRuntime,
  takeCompactionReportHandoff,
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

  it("survives active-operation cleanup and is consumed once by the matching operation", () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, { contextWindowTokens: 32_000 });
    const cleanup = setActiveCompactionOperationId(sessionManager, "run-1:compact-1");
    setCompactionReportHandoff(sessionManager, {
      operationId: "run-1:compact-1",
      coveredRange: {
        firstEntryId: "entry-a",
        lastEntryId: "entry-b",
        fromTs: 1,
        toTs: 2,
      },
      report: "report",
      reportStatus: "valid",
      quality: "complete",
    });

    cleanup();

    expect(takeCompactionReportHandoff(sessionManager, "another-operation")).toBeNull();
    expect(takeCompactionReportHandoff(sessionManager, "run-1:compact-1")).toMatchObject({
      operationId: "run-1:compact-1",
      report: "report",
    });
    expect(takeCompactionReportHandoff(sessionManager, "run-1:compact-1")).toBeNull();
  });
});
