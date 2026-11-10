import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { endPid } from "./bash-process-end.js";

/** Does signalling pid 1 answer EPERM here: is it another user's process? */
const pidOneIsAnotherUsers = (() => {
  try {
    process.kill(1, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
})();

describe("ending a pid", () => {
  // Re-check 3 of the background-command halt: EPERM read as gone, so a
  // command that exec'd into `sudo` was reported as ended while it ran on.
  it.skipIf(!pidOneIsAnotherUsers)("does not report a pid it may not signal as ended", async () => {
    const kill = vi.fn();
    await expect(endPid(1, { killProcessTree: kill, confirmMs: 50 })).resolves.toBe(false);
    expect(kill).toHaveBeenCalledWith(1, { graceMs: 0 });
  });

  it("reports a pid already gone as ended, without signalling it", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => child.once("exit", resolve));
    const kill = vi.fn();
    await expect(endPid(child.pid ?? 0, { killProcessTree: kill, confirmMs: 50 })).resolves.toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });
});
