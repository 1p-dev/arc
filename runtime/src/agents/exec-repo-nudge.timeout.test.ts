import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatR2NudgeText } from "../acp/harness-nudge/rules.js";
import { TimeoutError } from "../infra/timeout.js";

// The connected-repos read runs under infra/timeout's withTimeout: its deadline
// logs connected-repos-timeout, and any error of the read itself (a TimeoutError
// included) logs connected-repos-read-failed, as the local helper it replaced did.

const warnings = vi.hoisted(() => [] as string[]);

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const real = actual.createSubsystemLogger(subsystem);
      if (subsystem !== "harness-nudge") {
        return real;
      }
      return { ...real, warn: (line: string) => warnings.push(line) };
    },
  };
});

const { resetNativeExecRepoNudgeStateForTests } = await import("./exec-repo-nudge-state.js");
const { createNativeExecRepoNudgeHook } = await import("./exec-repo-nudge.js");
type Deps = NonNullable<Parameters<typeof createNativeExecRepoNudgeHook>[0]["deps"]>;

const SESSION_KEY = "agent:dev-worker:subagent:a2a-33333333-3333-4333-8333-333333333333";

function okResult(): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: "ok" }], details: {} };
}

async function runOnce(deps: Partial<Deps>) {
  const steers: string[] = [];
  const hook = createNativeExecRepoNudgeHook({
    agentId: "dev-worker",
    sessionKey: SESSION_KEY,
    sessionId: "session-r2-timeout-1",
    sandboxed: false,
    agentProfile: "coding",
    isOpenPublicSession: false,
    contextSearchReachable: true,
    engramPromptBuild: false,
    deps: {
      readSearchedRepos: () => [],
      resolveOpenTurn: () => undefined,
      steer: (_sessionId, input) => {
        steers.push(input.text);
        return true;
      },
      ...deps,
    },
  });
  await hook!.onToolExecuted({
    toolName: "exec",
    toolCallId: "e-1",
    params: { command: "cd ~/repos/widget && cat src/a.ts" },
    result: okResult(),
    isError: false,
  });
  return steers;
}

const connectedWarnings = () => warnings.filter((line) => line.includes("evt=harness-nudge-connected-repos-"));

afterEach(() => {
  warnings.length = 0;
  vi.useRealTimers();
  resetNativeExecRepoNudgeStateForTests();
});

describe("exec repo nudge: connected-repos read under the shared deadline", () => {
  it("logs the timeout, absorbs nothing from the late read, and leaves no timer", async () => {
    vi.useFakeTimers();
    let settle: ((repos: readonly string[]) => void) | undefined;
    const pending = runOnce({
      timeoutMs: 25,
      readConnectedRepos: () =>
        new Promise<readonly string[]>((resolve) => {
          settle = resolve;
        }),
    });
    await vi.advanceTimersByTimeAsync(25);
    const steers = await pending;
    // A read that answers after the deadline changes nothing.
    settle?.(["acme/widget"]);
    await vi.advanceTimersByTimeAsync(0);

    expect(connectedWarnings()).toEqual([
      `evt=harness-nudge-connected-repos-timeout session=${SESSION_KEY} timeoutMs=25`,
    ]);
    // Unchanged from before the move: the nudge falls back to the bare name, never the late full name.
    expect(steers).toEqual([formatR2NudgeText("widget")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not time out a read that answers inside the budget, and clears its timer", async () => {
    vi.useFakeTimers();
    const steers = await runOnce({ timeoutMs: 25, readConnectedRepos: async () => ["acme/widget"] });

    expect(connectedWarnings()).toEqual([]);
    expect(steers).toEqual([formatR2NudgeText("acme/widget")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a TimeoutError thrown by the read itself as a read failure, not as the deadline", async () => {
    vi.useFakeTimers();
    const steers = await runOnce({
      timeoutMs: 25,
      readConnectedRepos: () => Promise.reject(new TimeoutError("inner registry read", 5)),
    });

    expect(connectedWarnings()).toEqual([
      `evt=harness-nudge-connected-repos-read-failed session=${SESSION_KEY} error=TimeoutError`,
    ]);
    expect(steers).toEqual([formatR2NudgeText("widget")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a synchronous throw from the read as a read failure and throws nothing to the caller", async () => {
    vi.useFakeTimers();
    const steers = await runOnce({
      timeoutMs: 25,
      readConnectedRepos: () => {
        throw new RangeError("registry closed");
      },
    });

    expect(connectedWarnings()).toEqual([
      `evt=harness-nudge-connected-repos-read-failed session=${SESSION_KEY} error=RangeError`,
    ]);
    expect(steers).toEqual([formatR2NudgeText("widget")]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
