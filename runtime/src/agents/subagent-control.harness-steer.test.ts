import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

/**
 * `subagents` steer on a coding harness: the message joins the harness's running turn over ACP
 * (`acp/harness-steer.ts`), and the run goes on, never cut and restarted. A harness that cannot take it is restarted on
 * it, as before.
 */

const hoisted = vi.hoisted(() => ({
  steerIntoHarnessTurn: vi.fn(),
  abortEmbeddedPiRun: vi.fn((_sessionId?: string) => true),
}));

vi.mock("../acp/harness-steer.js", () => ({
  steerIntoHarnessTurn: hoisted.steerIntoHarnessTurn,
}));
vi.mock("./pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-embedded.js")>()),
  abortEmbeddedPiRun: hoisted.abortEmbeddedPiRun,
}));

const { __testing: subagentControlTesting, steerControlledSubagentRun } = await import("./subagent-control.js");
const { resetSubagentRegistryForTests } = await import("./subagent-registry.js");
const { fencedSessions, liftHaltFence } = await import("./halt-fence.js");
const { registerSessionStopper } = await import("../gateway/session-run-stop.js");
const { emitAgentEvent } = await import("../infra/agent-events.js");
const { enqueueCommandInLane, isLaneClearedForRestart } = await import("../process/command-queue.js");

const LEAD = "agent:main:subagent:lead";
const HARNESS = "agent:claude:acp:11111111-1111-1111-1111-111111111111";
const controller = {
  controllerSessionKey: LEAD,
  callerSessionKey: LEAD,
  callerIsSubagent: true,
  controlScope: "children" as const,
};
const entry = {
  runId: "run-harness",
  childSessionKey: HARNESS,
  requesterSessionKey: LEAD,
  requesterDisplayKey: "lead",
  controllerSessionKey: LEAD,
  task: "fix the build",
  label: "builder",
  cleanup: "keep" as const,
  createdAt: 1,
  startedAt: 1,
};

let directory = "";
let cfg: PlayerOneConfig;
const calls: Array<{ method?: string; params?: Record<string, unknown> }> = [];

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-control-harness-steer-"));
  const storePath = path.join(directory, "sessions.json");
  fs.writeFileSync(storePath, JSON.stringify({ [HARNESS]: { sessionId: "sess-harness", updatedAt: 1 } }), "utf-8");
  cfg = { session: { mainKey: "main", store: storePath } } as PlayerOneConfig;
  calls.length = 0;
  hoisted.steerIntoHarnessTurn.mockReset();
  hoisted.abortEmbeddedPiRun.mockClear();
  subagentControlTesting.setDepsForTest({
    callGateway: (async (opts: { method?: string; params?: Record<string, unknown> }) => {
      calls.push(opts);
      return opts.method === "agent" ? { runId: "run-next" } : { status: "ok" };
    }) as never,
  });
});

afterEach(() => {
  subagentControlTesting.setDepsForTest();
  resetSubagentRegistryForTests({ persist: false });
  liftHaltFence(HARNESS);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("a steer of a coding harness", () => {
  it("joins its running turn when the harness takes it: the run is neither cut nor started again", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("injected");

    const result = await steerControlledSubagentRun({ cfg, controller, entry, message: "also run the linter" });

    expect(result).toMatchObject({ status: "accepted", runId: "run-harness", sessionKey: HARNESS, mode: "joined" });
    expect(hoisted.steerIntoHarnessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        text: "also run the linter",
        clientMessageId: expect.stringMatching(/^steer:/),
        // With the controller as the harness's driver, which the delivery door's inside rule checks (#208).
        inputProvenance: expect.objectContaining({
          kind: "inter_session",
          sourceSessionKey: LEAD,
          driverSessionKey: LEAD,
        }),
      }),
    );
    expect(hoisted.abortEmbeddedPiRun).not.toHaveBeenCalled();
    expect(calls.map((call) => call.method)).not.toContain("agent");
    expect(calls.map((call) => call.method)).not.toContain("agent.wait");
  });

  it.each(["not-harness", "no-turn", "unsupported", "failed", "origin-differs"])(
    "is restarted on the message as before when the steer comes back %s",
    async (outcome) => {
      hoisted.steerIntoHarnessTurn.mockResolvedValue(outcome);

      const result = await steerControlledSubagentRun({ cfg, controller, entry, message: "also run the linter" });

      expect(result).toMatchObject({ status: "accepted", mode: "restart", runId: "run-next" });
      expect(hoisted.abortEmbeddedPiRun).toHaveBeenCalledWith("sess-harness");
      const agentCall = calls.find((call) => call.method === "agent");
      expect(agentCall?.params?.message).toBe("also run the linter");
    },
  );

  it("holds the session's queue from before the cut until the steer's own run has its place", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("no-turn");
    let heldAtCut: string[] = [];
    hoisted.abortEmbeddedPiRun.mockImplementationOnce(() => {
      heldAtCut = fencedSessions();
      return true;
    });

    await steerControlledSubagentRun({ cfg, controller, entry, message: "stop the roll" });

    expect(heldAtCut).toEqual([HARNESS]);
    expect(fencedSessions()).toEqual([HARNESS]);
    const runId = calls.find((call) => call.method === "agent")?.params?.idempotencyKey as string;
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1 } });
    expect(fencedSessions()).toEqual([]);
  });

  it("clears the turn that waited in the session's lane as one a restart took out, not a stop", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("no-turn");
    let endTurn = () => {};
    const atWork = enqueueCommandInLane(
      `session:${HARNESS}`,
      () => new Promise<void>((resolve) => (endTurn = resolve)),
    );
    const waiting = enqueueCommandInLane(`session:${HARNESS}`, async () => {}).catch((error: unknown) => error);

    await steerControlledSubagentRun({ cfg, controller, entry, message: "stop the roll" });

    expect(isLaneClearedForRestart(await waiting)).toBe(true);
    endTurn();
    await atWork;
  });

  it("lets the queue go when the restart fails", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("no-turn");
    subagentControlTesting.setDepsForTest({
      callGateway: (async (opts: { method?: string }) => {
        if (opts.method === "agent") {
          throw new Error("gateway busy");
        }
        return { status: "ok" };
      }) as never,
    });

    const result = await steerControlledSubagentRun({ cfg, controller, entry, message: "stop the roll" });

    expect(result).toMatchObject({ status: "error", error: "gateway busy" });
    expect(fencedSessions()).toEqual([]);
  });

  it("does not call the gateway stopper when restarting a harness session", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("unsupported");
    fs.writeFileSync(
      path.join(directory, "sessions.json"),
      JSON.stringify({
        [HARNESS]: {
          sessionId: "sess-harness",
          updatedAt: 1,
          acp: { agent: "claude", mode: "persistent", state: "running" },
        },
      }),
      "utf-8",
    );
    const stopRuns = vi.fn(() => []);
    const release = registerSessionStopper({
      stopRuns,
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    });
    try {
      const result = await steerControlledSubagentRun({ cfg, controller, entry, message: "stop the roll" });
      expect(result).toMatchObject({ status: "accepted", mode: "restart", runId: "run-next" });
      expect(stopRuns).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
});
