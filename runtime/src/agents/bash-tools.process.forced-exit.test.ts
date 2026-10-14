// A background command the runtime stops itself must say so through `process` (#811).
//
// On 2026-09-24 a helper's two Remotion renders, both yielded to the background,
// were stopped by the memory guard during encoding. A helper is an orchestrated
// run, so it gets no completion callback and `process poll` is the only way it
// hears how the command ended. The poll answered "Process exited with signal
// SIGTERM." and nothing else: the supervisor's own tree kill sends SIGTERM first,
// and the explanation exec builds ("Command stopped to protect Player One ...") was
// only ever handed to the foreground result and the interactive callback. The
// helper could not tell the memory guard from an outside kill.
//
// These run a real command under a real supervisor with a memory limit it
// cannot meet, so the guard stops it for the same reason it stopped the render.

import { afterEach, describe, expect, it } from "vitest";
import type { ExecMemoryBudget } from "../infra/resource-exec-budget.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { markBackgrounded, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { runExecProcess } from "./bash-tools.exec-runtime.js";
import { createProcessTool } from "./bash-tools.process.js";

const MEMORY_GUARD_TEXT = "Command stopped to protect Player One from running out of memory";

async function startBackgroundCommand(memoryBudget?: ExecMemoryBudget) {
  const run = await runExecProcess({
    command: "sleep 30",
    workdir: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    usePty: false,
    warnings: [],
    maxOutput: 10_000,
    pendingMaxOutput: 10_000,
    notifyOnExit: false,
    timeoutSec: 600,
    memoryBudget: memoryBudget ?? null,
    memoryClass: "standard",
  });
  // What exec does at its yield boundary. The exit has not been handled yet:
  // it arrives on the child's close event, after this turn of the event loop.
  markBackgrounded(run.session);
  return run;
}

async function startBackgroundCommandOverItsMemoryLimit() {
  // Any live process tree is larger than this, so the first sample stops it.
  return await startBackgroundCommand({ memoryLimitBytes: 1024, nodeHeapMiB: 128, sampleMilliseconds: 50 });
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

afterEach(() => {
  resetProcessRegistryForTests();
});

describe.runIf(process.platform === "linux")("process poll on a command the runtime stopped", () => {
  it("names the memory guard when the stop lands during the poll", async () => {
    const run = await startBackgroundCommandOverItsMemoryLimit();

    const poll = await createProcessTool().execute("poll-live", {
      action: "poll",
      sessionId: run.session.id,
      timeout: 10_000,
    });

    const details = poll.details as { status?: string; exitCode?: number; failureKind?: string };
    expect(details.status).toBe("failed");
    expect(details.failureKind).toBe("memory-limit");
    // A killed command has no exit code; it must not read as a clean 0.
    expect(details.exitCode).toBeUndefined();
    expect(textOf(poll)).toContain(MEMORY_GUARD_TEXT);
  });

  it("names the memory guard when the poll comes after the stop", async () => {
    const run = await startBackgroundCommandOverItsMemoryLimit();
    const outcome = await run.promise;
    expect(outcome.status).toBe("failed");

    const poll = await createProcessTool().execute("poll-finished", {
      action: "poll",
      sessionId: run.session.id,
    });

    const details = poll.details as { status?: string; failureKind?: string };
    expect(details.status).toBe("failed");
    expect(details.failureKind).toBe("memory-limit");
    expect(textOf(poll)).toContain(MEMORY_GUARD_TEXT);
  });

  it("names the disk safeguard when it stops the command", async () => {
    const run = await startBackgroundCommand();
    getProcessSupervisor().cancelAll("disk-safeguard");
    await run.promise;

    const poll = await createProcessTool().execute("poll-disk", {
      action: "poll",
      sessionId: run.session.id,
    });

    const details = poll.details as { status?: string; failureKind?: string };
    expect(details.status).toBe("failed");
    expect(details.failureKind).toBe("disk-safeguard");
    expect(textOf(poll)).toContain("disk safeguard");
  });
});
