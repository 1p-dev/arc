import { getEventListeners } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";
import { killProcessTree } from "./shell-utils.js";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

// Regression coverage for the dominant runtime heap leak
// (private-repo/1p/plans/gateway-memory-retention/details/retainer-hunt.md, retainer 3): the exec tool
// adds an abort listener to its per-call signal, and that signal is typically
// an AbortSignal.any() dependent, which Node pins in a process-global root
// (gcPersistentSignals) for as long as a listener remains. A listener left
// behind after the process settles therefore retains the whole turn closure
// graph for the life of the runtime. The contract under test: the listener is
// GONE from the caller's signal once the process has settled, on every path.

const BACKGROUND_HOLD_CMD = 'node -e "setTimeout(() => {}, 5000)"';
const POLL = { timeout: 5_000, interval: 15 } as const;
const TEST_EXEC_DEFAULTS = {
  security: "full" as const,
  ask: "off" as const,
};

const createTestExecTool = (defaults?: Parameters<typeof createExecTool>[0]): ReturnType<typeof createExecTool> =>
  createExecTool({ ...TEST_EXEC_DEFAULTS, ...defaults });

afterEach(() => {
  resetProcessRegistryForTests();
});

function abortListenerCount(signal: AbortSignal): number {
  return getEventListeners(signal, "abort").length;
}

test("foreground completion releases the tool-call abort listener", async () => {
  const controller = new AbortController();
  expect(abortListenerCount(controller.signal)).toBe(0);

  const tool = createTestExecTool();
  const result = await tool.execute("toolcall-release-fg", { command: "echo listener-release" }, controller.signal);
  expect(result.details.status).toBe("completed");

  // The release rides the run promise's settlement, which can land a microtask
  // after execute() resolves.
  await expect.poll(() => abortListenerCount(controller.signal), POLL).toBe(0);
});

test("failed foreground command still releases the listener", async () => {
  const controller = new AbortController();
  const tool = createTestExecTool();
  const result = await tool.execute(
    "toolcall-release-fail",
    { command: 'node -e "process.exit(3)"' },
    controller.signal,
  );
  // A non-zero exit still settles as "completed" (with the exit code); the
  // point here is listener hygiene on the non-success path.
  expect((result.details as { exitCode?: number }).exitCode).toBe(3);

  await expect.poll(() => abortListenerCount(controller.signal), POLL).toBe(0);
});

test("aborted run ends with no listener attached", async () => {
  const controller = new AbortController();
  const tool = createTestExecTool();
  const pending = tool.execute("toolcall-release-abort", { command: BACKGROUND_HOLD_CMD }, controller.signal);

  // The listener is attached while the foreground command runs.
  await expect.poll(() => abortListenerCount(controller.signal), POLL).toBe(1);

  controller.abort();
  await pending.catch(() => {
    // The abort surfaces as a tool error; only listener hygiene matters here.
  });

  // {once: true} detaches on firing; the settle-coupled removal must not
  // leave anything behind either.
  await expect.poll(() => abortListenerCount(controller.signal), POLL).toBe(0);
});

test("backgrounded session keeps the listener only until the process exits", async () => {
  const controller = new AbortController();
  const tool = createTestExecTool({ allowBackground: true, backgroundMs: 0 });
  const result = await tool.execute(
    "toolcall-release-bg",
    { command: BACKGROUND_HOLD_CMD, background: true },
    controller.signal,
  );
  expect(result.details.status).toBe("running");
  const sessionId = (result.details as { sessionId: string }).sessionId;

  // Still attached while the detached process lives: an abort must be able to
  // reach a non-backgrounded... the guard inside onAbortSignal decides, but
  // the listener itself stays until settle.
  expect(abortListenerCount(controller.signal)).toBe(1);

  const pid = getSession(sessionId)?.pid;
  if (pid) {
    killProcessTree(pid);
  }

  await expect.poll(() => abortListenerCount(controller.signal), POLL).toBe(0);
});
