/**
 * A coding harness's report to its starter carries an origin the runtime recorded, never a marker and never a default
 * (T-inside-rule, trust point 3). It is the report turn's own origin, only ever narrowed by the origin the harness
 * session's row explicitly records, never filled from it: a report turn with none stays without one (the #208 second
 * look, item 17). A harness an outside turn started reports as outside whatever its turn says. Unreadable records and
 * a row that records nothing give no origin, which is outside. Rows are read by the real row reader
 * (`originOfSessionRow`) over a fake store.
 */
import { describe, expect, it } from "vitest";
import type { MessageOrigin, TurnOrigin } from "../../sessions/message-origin.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";
import { harnessReportTurn } from "./chat-send-harness.js";

const HARNESS = "agent:arc-coder:acp:report";

function storeOf(row: Record<string, unknown> | undefined | "unreadable") {
  return (sessionKey: string): MessageOrigin | undefined => {
    if (row === "unreadable") {
      throw new Error("store unreadable");
    }
    return originOfSessionRow(sessionKey, row);
  };
}

const report = (turn: TurnOrigin, row: Record<string, unknown> | undefined | "unreadable") =>
  harnessReportTurn(HARNESS, turn, storeOf(row));

describe("a harness report's origin", () => {
  it("is the turn's own operator origin for an inside harness", () => {
    expect(report({ origin: "operator", passedOn: true }, { messageOrigin: "operator" }).origin).toBe("operator");
  });

  it("is none for a report turn with none, whatever the row records: the row narrows, it never fills", () => {
    expect(report({ passedOn: true }, { messageOrigin: "operator" }).origin).toBeUndefined();
    expect(report({ passedOn: true }, { messageOrigin: "contact" }).origin).toBeUndefined();
  });

  it("is operator when the report turn and the row are both the operator's", () => {
    expect(report({ origin: "operator", passedOn: true }, { messageOrigin: "operator" }).origin).toBe("operator");
  });

  it("is the row's contact origin for an operator report turn: narrowed by the row", () => {
    expect(report({ origin: "operator", passedOn: true }, { messageOrigin: "contact" }).origin).toBe("contact");
  });

  it("is none when neither the turn nor the row records one: no default", () => {
    expect(report({ passedOn: true }, {}).origin).toBeUndefined();
    expect(report({ passedOn: true }, undefined).origin).toBeUndefined();
  });

  it("is none when the turn's records would not read, whatever the row says", () => {
    const turn = report({ origin: "operator", passedOn: true, unreadable: true }, { messageOrigin: "operator" });
    expect(turn.origin).toBeUndefined();
  });

  it("is none, and unreadable, when the harness row will not read", () => {
    const turn = report({ origin: "operator", passedOn: true }, "unreadable");
    expect(turn.origin).toBeUndefined();
    expect(turn.unreadable).toBe(true);
  });

  it.each(["contact", "remote", "hook", "api", "cron"] as const)(
    "is %s for a harness a %s turn started, even from a turn that says operator",
    (origin) => {
      expect(report({ origin: "operator", passedOn: true }, { messageOrigin: origin }).origin).toBe(origin);
      // A turn with none stays with none: outside already.
      expect(report({ passedOn: true }, { messageOrigin: origin }).origin).toBeUndefined();
    },
  );

  it("keeps an outside turn's origin over an inside row", () => {
    expect(report({ origin: "contact", passedOn: true }, { messageOrigin: "operator" }).origin).toBe("contact");
  });

  it("keeps the scheduled jobs the turn carries", () => {
    const turn = report(
      {
        origin: "operator",
        passedOn: true,
        scheduledJobs: ["job-a"],
        scheduledJobMakers: { "job-a": { timer: true, writtenBy: "operator" } },
      },
      { messageOrigin: "operator" },
    );
    expect(turn).toMatchObject({ origin: "operator", scheduledJobs: ["job-a"] });
  });

  it("carries no tree-wake marker", () => {
    expect(report({ passedOn: true }, { messageOrigin: "operator" })).not.toHaveProperty("treeWake");
  });
});
