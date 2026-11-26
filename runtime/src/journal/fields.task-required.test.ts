import { describe, expect, it } from "vitest";
import { parseJournalWrite } from "./fields.js";

/**
 * A status entry that says work is under way (active, waiting or blocked) names its task (A-1126-18, 26 Nov 2026):
 * one with no task id is no task's, so Live arc cannot place it and nothing can close it. On mai, 89 such entries were
 * written in a month. An event, and an entry that ends work, may still name none: the runtime's own "Started a task."
 * rows are events.
 */

const write = (overrides: Record<string, unknown>) =>
  parseJournalWrite({ kind: "status", scale: "task", urgency: "routine", note: "On it.", ...overrides });

describe("a status entry under way names its task", () => {
  it.each(["active", "waiting", "blocked"])("refuses a %s status entry with no task id, naming the field", (status) => {
    for (const taskId of [undefined, null, "", "   ", "\t\n"]) {
      const parsed = write({ status, taskId });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.field).toBe("taskId");
        expect(parsed.message).toContain(`status entry that is ${status}`);
      }
    }
  });

  it.each(["active", "waiting", "blocked"])("takes a %s status entry that names its task", (status) => {
    const parsed = write({ status, taskId: " A-1126-18-step3 " });
    expect(parsed.ok && parsed.value.taskId).toBe("A-1126-18-step3");
  });

  it.each(["completed", "stopped", "failed"])("takes a %s status entry with no task id: it ends work", (status) => {
    expect(write({ status }).ok).toBe(true);
  });

  it.each(["active", "waiting", "blocked", "completed"])("takes a %s event with no task id", (status) => {
    expect(write({ kind: "event", status }).ok).toBe(true);
  });

  it("still refuses a bad task id for what it is, before asking for one", () => {
    const tooLong = write({ status: "active", taskId: "t".repeat(10_000) });
    expect(!tooLong.ok && tooLong.message).toMatch(/longer than/);
    const notText = write({ status: "active", taskId: 42 });
    expect(!notText.ok && notText.message).toBe("taskId must be a string.");
    const control = write({ status: "active", taskId: "task\u0007one" });
    expect(!control.ok && control.message).toMatch(/control character/);
  });

  it("never repeats the note or anything else it was given in its refusal", () => {
    const parsed = write({ status: "active", note: "secret-marker-in-the-note" });
    expect(!parsed.ok && parsed.message).not.toContain("secret-marker");
  });
});
