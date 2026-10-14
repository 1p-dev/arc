import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { requestFlowRunHealing } from "../../runtime/src/flowdown/runtime/healing.js";
import {
  clearFlowRuntimeHealingHostForTests,
  getFlowRuntimeHealingHost,
  registerFlowRuntimeHealingHost,
} from "../../runtime/src/flowdown/runtime/healing-host.js";
import { createPluginSubagentBackend } from "../../runtime/src/gateway/loopback/subagent-backend.js";

// #479: a flow run's trail recorded that healing was REQUESTED and never what it
// DID. Two live runs with opposite outcomes (one healed in 25s, one died 228ms
// after handover on a dead model profile) left identical trails. The subagent
// backend already exposes waitForRun and getSessionMessages; healing just never
// used the runId it got back. These tests pin the outcome events, and -- the
// part that matters for the callers -- that the request still returns as soon
// as the work is handed over, with the outcome observed detached.

let tmpDir: string;

beforeEach(() => {
  clearFlowRuntimeHealingHostForTests();
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-runtime-healing-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  clearFlowRuntimeHealingHostForTests();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function createTestRun() {
  return createRun({
    flowName: "healing-test",
    flowPath: "/tmp/healing-test/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    projectId: "project_test",
  });
}

type WaitResult = { status: "ok" | "error" | "timeout"; error?: string; waitExpired?: boolean };

/** A fake plugin api whose subagent runtime the test steers per case. */
function makeApi(options: {
  wait?: () => Promise<WaitResult>;
  assistantText?: string | null;
  runThrows?: Error;
} = {}) {
  const runs: Array<Record<string, unknown>> = [];
  const waits: Array<Record<string, unknown>> = [];
  const api = {
    logger: { warn: () => {}, info: () => {} },
    runtime: {
      subagent: {
        run: async (request: Record<string, unknown>) => {
          if (options.runThrows) throw options.runThrows;
          runs.push(request);
          return { runId: `agent_run_${runs.length}` };
        },
        waitForRun: async (params: Record<string, unknown>) => {
          waits.push(params);
          return options.wait ? await options.wait() : { status: "ok" as const };
        },
        getSessionMessages: async () => ({
          messages: options.assistantText
            ? [
                { role: "user", content: [{ type: "text", text: "Flowdown runtime healing analysis requested." }] },
                { role: "assistant", content: [{ type: "text", text: options.assistantText }] },
              ]
            : [],
        }),
      },
    },
  };
  // Registered exactly as boot does it, wrapping the same fake api through the
  // real createPluginSubagentBackend -- so these tests still exercise the
  // backend adapter and not a hand-written stand-in for it.
  registerFlowRuntimeHealingHost({
    createSubagentBackend: () => createPluginSubagentBackend(api as never),
    notifyOperator: async () => {},
    warn: () => {},
  });
  return { api, runs, waits };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function kinds(runId: string): string[] {
  return listEvents({ runId }).map((event) => event.kind);
}

function payloadOf(runId: string, kind: string): Record<string, unknown> {
  const event = listEvents({ runId }).find((e) => e.kind === kind);
  if (!event) throw new Error(`no ${kind} event`);
  return (event.payload ?? {}) as Record<string, unknown>;
}

describe("flow run healing outcome (#479)", () => {
  it("records what healing concluded once the subagent settles", async () => {
    const run = createTestRun();
    const { runs, waits } = makeApi({
      assistantText: [
        "Analysis complete.",
        "- decision: no_change",
        "- reason: the error was an expected validation failure already handled by the flow",
        "- proposed next action: none",
      ].join("\n"),
    });

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed");

    expect(kinds(run.id)).toEqual(["healing_requested", "healing_completed"]);
    const payload = payloadOf(run.id, "healing_completed");
    expect(payload).toMatchObject({ decision: "no_change", agentRunId: "agent_run_1", reason: "runtime_error_log" });
    expect(String(payload.summary)).toContain("expected validation failure");
    expect(typeof payload.durationMs).toBe("number");
    // The wait targeted the run that was actually started, on the healing session.
    expect(runs[0]).toMatchObject({ sessionKey: `flow-healing:${run.id}` });
    expect(waits[0]).toMatchObject({ runId: "agent_run_1" });
  });

  it("records that healing failed, and why, when the subagent run dies after handover", async () => {
    // The canary case from the issue: submission succeeded, the run died 228ms
    // later on a dead model profile, and the trail said nothing.
    const run = createTestRun();
    makeApi({
      wait: async () => ({
        status: "error",
        error: "FailoverError: OAuth token refresh for openai-codex is temporarily delayed. Retry after 1236 seconds.",
      }),
    });

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await waitFor(() => kinds(run.id).includes("healing_failed"), "healing_failed");

    expect(kinds(run.id)).toEqual(["healing_requested", "healing_failed"]);
    const payload = payloadOf(run.id, "healing_failed");
    expect(String(payload.error)).toContain("FailoverError");
    expect(payload).toMatchObject({ agentRunId: "agent_run_1", reason: "runtime_error_log" });
  });

  it("records that it stopped waiting when the healing run outlives the wait, rather than calling it failed", async () => {
    const run = createTestRun();
    makeApi({ wait: async () => ({ status: "timeout", waitExpired: true }) });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
    await waitFor(() => kinds(run.id).includes("healing_timed_out"), "healing_timed_out");

    expect(kinds(run.id)).toEqual(["healing_requested", "healing_timed_out"]);
    const payload = payloadOf(run.id, "healing_timed_out");
    expect(payload).toMatchObject({ agentRunId: "agent_run_1" });
    expect(typeof payload.timeoutMs).toBe("number");
    expect(kinds(run.id)).not.toContain("healing_failed");
  });

  it("does not invent a decision the subagent never gave", async () => {
    const run = createTestRun();
    makeApi({ assistantText: "I looked at the run and the artifact exited with code 2 because of a typo in the SQL." });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed");

    const payload = payloadOf(run.id, "healing_completed");
    expect(payload.decision).toBeNull();
    expect(String(payload.summary)).toContain("typo in the SQL");
  });

  it("returns to the caller as soon as the request is accepted; the outcome is observed detached", async () => {
    // The artifact runner awaits onRuntimeError on its failure path. Waiting for
    // the healing subagent inline would block the run's terminal transition for
    // as long as the analysis takes, so the wait must not be on the caller's path.
    const run = createTestRun();
    let release: (value: WaitResult) => void = () => {};
    const gate = new Promise<WaitResult>((resolve) => {
      release = resolve;
    });
    const { waits } = makeApi({ wait: () => gate, assistantText: "decision: fix_artifact\nreason: generated code defect" });

    const returned = await Promise.race([
      requestFlowRunHealing({ runId: run.id, reason: "artifact_error", error: "spawn ENOENT" }).then(() => "returned"),
      sleep(1500).then(() => "still waiting"),
    ]);
    expect(returned).toBe("returned");
    await waitFor(() => waits.length === 1, "the observer to start waiting");
    expect(kinds(run.id)).toEqual(["healing_requested"]);

    release({ status: "ok" });
    await waitFor(() => kinds(run.id).includes("healing_completed"), "healing_completed after release");
    expect(payloadOf(run.id, "healing_completed")).toMatchObject({ decision: "fix_artifact" });
  });

  it("still records only healing_request_failed when the submission itself throws", async () => {
    const run = createTestRun();
    const { waits } = makeApi({ runThrows: new Error("subagent runtime unavailable: no agent configured") });

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });
    await sleep(100);

    expect(kinds(run.id)).toEqual(["healing_requested", "healing_request_failed"]);
    expect(String(payloadOf(run.id, "healing_request_failed").error)).toContain("no agent configured");
    expect(waits).toHaveLength(0);
  });

  it("records a failure of the observation itself as a healing failure, not silence", async () => {
    const run = createTestRun();
    makeApi({
      wait: async () => {
        throw new Error("Gateway agent.wait returned unexpected status: undefined");
      },
    });

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log" });
    await waitFor(() => kinds(run.id).includes("healing_failed"), "healing_failed");

    expect(String(payloadOf(run.id, "healing_failed").error)).toContain("unexpected status");
  });
});

describe("healing with no host registered", () => {
  /**
   * The api used to arrive as an argument, so "can healing run" was answered by
   * the type system. It is a runtime question now, and the answer has to reach
   * the trail: a healing request that quietly does nothing reads exactly like
   * one that ran and found nothing to change, which is the reading #479 exists
   * to prevent.
   */
  it("records healing_unavailable by name instead of returning quietly", async () => {
    clearFlowRuntimeHealingHostForTests();
    const run = createTestRun();

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });

    expect(kinds(run.id)).toContain("healing_unavailable");
    expect(kinds(run.id)).not.toContain("healing_requested");
    const payload = payloadOf(run.id, "healing_unavailable");
    expect(payload.reason).toBe("runtime_error_log");
    expect(String(payload.message)).toMatch(/no healing pass was attempted/iu);
  });

  /** The control: with a host registered the same call heals as before. */
  it("still requests healing once a host is registered", async () => {
    const run = createTestRun();
    makeApi({ assistantText: "decision: no_change" });

    await requestFlowRunHealing({ runId: run.id, reason: "runtime_error_log", error: "boom" });

    expect(kinds(run.id)).toContain("healing_requested");
    expect(kinds(run.id)).not.toContain("healing_unavailable");
  });
});

describe("registering the healing host more than once in a process", () => {
  /**
   * `register()` runs several times per boot. Until 2026-08-30 the second
   * registration threw, `register()` failed, and the runtime exited by design
   * for a critical plugin: deploy 63, mai down for eight minutes.
   */
  it("keeps the first host and does not throw", () => {
    clearFlowRuntimeHealingHostForTests();
    const notices: string[] = [];
    const first = {
      createSubagentBackend: () => {
        throw new Error("not called");
      },
      notifyOperator: async (message: string) => {
        notices.push(message);
      },
      warn: () => {},
    };
    registerFlowRuntimeHealingHost(first);

    expect(() =>
      registerFlowRuntimeHealingHost({
        createSubagentBackend: () => {
          throw new Error("second host must not be used");
        },
        notifyOperator: async () => {
          notices.push("second");
        },
        warn: () => {},
      }),
    ).not.toThrow();

    expect(getFlowRuntimeHealingHost()).toBe(first);
  });
});
