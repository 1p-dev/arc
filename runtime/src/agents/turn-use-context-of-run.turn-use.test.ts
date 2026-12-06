import { describe, expect, it } from "vitest";
import { readTurnUseContextOfRun, turnEntryFactsOfRun } from "./turn-use-context-of-run.js";

// No session key: the run's origin is read from its own entry and stamp alone, with no session store to read.
describe("a run's turn context for the accounts it may use (T-1206)", () => {
  it("a scheduled job's run (cron trigger) is unattended, and not outside", () => {
    expect(readTurnUseContextOfRun({ trigger: "cron" })).toEqual({ unattended: true, outside: false });
  });

  it("the runtime's own entry with no person (internal_system provenance, a system entry) is unattended", () => {
    expect(readTurnUseContextOfRun({ inputProvenance: { kind: "internal_system" } }).unattended).toBe(true);
    expect(readTurnUseContextOfRun({ inputSystemEntry: { type: "notice" } }).unattended).toBe(true);
  });

  it("a channel contact's run is outside, by its stamp or its door's", () => {
    expect(readTurnUseContextOfRun({ inputProvenance: { kind: "external_user", origin: "group" } }).outside).toBe(
      true,
    );
    expect(readTurnUseContextOfRun({ messageOrigin: "direct" }).outside).toBe(true);
  });

  it("the operator's own typed message is attended and inside", () => {
    expect(
      readTurnUseContextOfRun({ inputProvenance: { kind: "external_user", origin: "operator" }, trigger: "user" }),
    ).toEqual({ unattended: false, outside: false });
  });

  it("carries the run's provenance, system entries and trigger as the entry facts", () => {
    expect(
      turnEntryFactsOfRun({
        inputProvenance: { kind: "internal_system" },
        inputSystemEntry: { type: "notice" },
        inputSystemEntries: [{ type: "timer-callback" }],
        trigger: "heartbeat",
      }),
    ).toEqual({
      inputProvenance: { kind: "internal_system" },
      systemEntries: [{ type: "notice" }, { type: "timer-callback" }],
      trigger: "heartbeat",
    });
    expect(turnEntryFactsOfRun({})).toEqual({});
  });
});
