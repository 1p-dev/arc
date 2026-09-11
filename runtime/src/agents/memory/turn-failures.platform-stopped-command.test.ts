import { describe, expect, it } from "vitest";
import { detectToolFailure } from "./turn-failures.js";

/**
 * [BEHAVIOUR, 0.3.221 roll] A helper's exec was cut short by the container
 * replacement (the gateway's shutdown drain kills the child with SIGTERM) and
 * came back to the agent under the full "distil the failure ... save_memory"
 * banner, inviting a memory write about the platform restarting. A command
 * the platform stopped is a non-run, not a lesson.
 */
describe("a command the platform stopped does not arm the save_memory nudge", () => {
  it("reads the signal abort behind the command's own output on the isError path", () => {
    const detected = detectToolFailure({
      toolName: "exec",
      isError: true,
      result: "compiling 12 files...\nlinking\n\nCommand aborted by signal SIGTERM",
    });
    expect(detected).not.toBeNull();
    expect(detected?.exploratory).toBe(true);
  });

  it("still arms it for a command that failed on its own", () => {
    const detected = detectToolFailure({
      toolName: "exec",
      isError: true,
      result: "sh: 1: foo: not found\n\n(Command exited with code 127)",
    });
    expect(detected?.exploratory).toBe(false);
  });

  it("reads it from a details envelope and from a thrown error", () => {
    expect(
      detectToolFailure({ details: { status: "error", message: "Command aborted before exit code was captured" } })
        ?.exploratory,
    ).toBe(true);
    expect(detectToolFailure({ error: new Error("Command aborted by signal SIGKILL") })?.exploratory).toBe(true);
  });

  it("reads it from a text-only result", () => {
    const detected = detectToolFailure({
      toolName: "exec",
      content: [{ type: "text", text: "partial output\n\nCommand aborted by signal SIGTERM" }],
    });
    expect(detected?.exploratory).toBe(true);
  });
});
