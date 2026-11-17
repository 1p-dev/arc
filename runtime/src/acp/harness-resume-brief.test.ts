import { describe, expect, it } from "vitest";
import { buildHarnessResumeText } from "./harness-resume-brief.js";

const AT = Date.UTC(2026, 10, 17, 9, 30, 0);

describe("the resume brief", () => {
  it("says when the turn was cut off and that the reset has come, for a session that waited for one", () => {
    const text = buildHarnessResumeText({ kind: "reset", at: AT });

    expect(text).toContain(
      "cut off at 2026-11-17T09:30:00.000Z because every account you may use had reached its limit",
    );
    expect(text).toContain("The limit has now reset.");
  });

  it("says a restart or a crash cut the turn, for a session nothing was running for", () => {
    const text = buildHarnessResumeText({ kind: "orphan", at: AT });

    expect(text).toContain("started at 2026-11-17T09:30:00.000Z, was cut off by a restart or a crash");
    expect(text).not.toContain("limit");
  });

  it.each(["orphan", "reset"] as const)("tells a %s resume the four things a harness cannot know itself", (kind) => {
    const text = buildHarnessResumeText({ kind, at: AT });

    expect(text).toContain("Carry on from where you stopped.");
    expect(text).toContain("task list");
    expect(text).toContain("git state");
    expect(text).toContain("helper agents or long commands, may have died");
  });

  it("stays short: a harness knows its task", () => {
    expect(buildHarnessResumeText({ kind: "reset", at: AT }).length).toBeLessThan(600);
  });
});
