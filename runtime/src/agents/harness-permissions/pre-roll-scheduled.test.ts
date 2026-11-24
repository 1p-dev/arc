/**
 * Scheduled jobs and timers made BEFORE the inside rule rolled still drive after it when an inside turn made them
 * (Lyra and the trust manager, 24 Nov 2026, 08:19-08:20; T-inside-rule).
 *
 * Their maker record is the runtime's own: the `timer` and `cron` tools stamp the setting turn's origin on the payload
 * (`payload.origin`, `timer-tool.ts`, `cron-tool.ts` `settingTurnOf`, which drops any origin the model named) and the
 * setting chat as `makerSessionKey`; `cron.add` takes neither from a client. An older build's callback carries only the
 * timer's id (no maker stamp), so the scheduled-job rule reads the stored job (`scheduled.ts`, `jobRefusal`).
 *
 * The case that matters tonight: the lane-starter timer, set in the operator's own turn in their main chat, wakes that
 * chat to start harness lanes. It must stay inside. A job that records neither a maker nor an origin stays outside.
 *
 * The turn is read by the REAL readers (`agents/turn-origin.ts`, `sessions/session-origin.ts`) over a stated store, and
 * the REAL scheduled-job rule reads a stated stored job.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { CronJob } from "../../cron/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { turnProvenanceStamp, type TurnOrigin } from "../../sessions/message-origin.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  jobs: new Map<string, unknown>(),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { readTurnOrigin, holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("../pi-embedded-runner/run/session-last-turn.js");
const { harnessTargetRefusal, harnessTeammateStartRefusal, scheduledHarnessTurnRefusal } = await import("./index.js");
const { resolveOperatorDeviceDenial } = await import("../tools/policy/operator-devices.js");

const cfg = { agents: { list: [{ id: "main" }, { id: "arc-orch" }] } } as unknown as PlayerOneConfig;

const MC = "agent:main:main";
const LYRA = "agent:arc-orch:subagent:a2a-lyra";
const LYRA_CRON = "agent:arc-orch:cron:job-lyra-nightly";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

/** A job as a build before the roll stored it: no maker stamps carried with its runs, the runtime's fields only. */
function storedJob(fields: { id: string; makerSessionKey?: string; payload: Record<string, unknown> }): CronJob {
  return {
    id: fields.id,
    name: fields.id,
    agentId: "main",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    ...(fields.makerSessionKey ? { makerSessionKey: fields.makerSessionKey } : {}),
    payload: fields.payload,
    state: {},
  } as unknown as CronJob;
}

const scheduledDeps = {
  readJob: async (jobId: string) => store.jobs.get(jobId) as CronJob | undefined,
  mayStartHarness: async () => true,
  isSessionSandboxed: async () => false,
};

beforeEach(() => {
  store.rows.set(MC, { sessionId: "s-mc", ownerAuthority: true, messageOrigin: "operator" });
  store.rows.set(LYRA, { sessionId: "s-lyra", spawnedBy: MC, messageOrigin: "operator" });
  store.rows.set(HARNESS, { sessionId: "s-h", spawnedBy: LYRA, messageOrigin: "operator" });
});

afterEach(() => {
  store.rows.clear();
  store.jobs.clear();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

type Run = Parameters<typeof readTurnOrigin>[0];

/** Every door for one turn of `sessionKey`: a harness start (and its first task's scheduled check), a send, PC exec. */
async function doors(sessionKey: string, run: Omit<Run, "sessionKey">) {
  const turn: TurnOrigin = readTurnOrigin({ sessionKey, ...run });
  const runId = `run:${sessionKey}:${Math.random()}`;
  const release = holdRunTurnOrigin(runId, turn, sessionKey);
  try {
    const start = await harnessTeammateStartRefusal({ starterKey: sessionKey, runId, cfg }, {
      mayStartHarness: async () => true,
    } as Parameters<typeof harnessTeammateStartRefusal>[1]);
    // As `startHarnessTeammate` asks it of the first task (`team-chat/start-harness.ts`).
    const startScheduled = await scheduledHarnessTurnRefusal(
      {
        sessionKey: "agent:claude:acp:new",
        origin: { ...turn, passedOn: true },
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: sessionKey,
          sourceTool: "teammate",
          ...turnProvenanceStamp(turn),
        } as InputProvenance,
        cfg,
      },
      scheduledDeps,
    );
    const send = await harnessTargetRefusal(
      { cfg, targetSessionKey: HARNESS, sender: { sessionKey, sandboxed: false, origin: turn } },
      { readTarget: () => ({ origin: "operator" }), scheduled: scheduledDeps },
    );
    const exec = resolveOperatorDeviceDenial({ sessionKey, runId, byInsideRule: true });
    return { turn, start, startScheduled, send, exec };
  } finally {
    release();
  }
}

/** A timer's callback as an older build delivered it: the setting turn's origin, and only the timer's id in its data. */
function preRollTimerCallback(timerId: string, origin: string | undefined, extraData: Record<string, unknown> = {}) {
  return {
    inputProvenance: { kind: "internal_system", ...(origin ? { origin } : {}) } as InputProvenance,
    inputSystemEntry: { type: "timer-callback", text: "Start tonight's lanes.", data: { timerId, ...extraData } },
  };
}

describe("made before the roll by an inside turn: still drives", () => {
  it("the lane-starter timer, set in the operator's own turn in their main chat", async () => {
    store.jobs.set(
      "t-lanes",
      storedJob({
        id: "t-lanes",
        makerSessionKey: MC,
        payload: { kind: "sessionInput", systemMessage: "Start tonight's lanes.", origin: "operator" },
      }),
    );
    const answer = await doors(MC, preRollTimerCallback("t-lanes", "operator"));
    expect(answer.turn.origin).toBe("operator");
    expect(answer.start).toBeNull();
    expect(answer.startScheduled).toBeUndefined();
    expect(answer.send).toBeUndefined();
    expect(answer.exec).toBeUndefined();
  });

  it("the same timer when its callback carries the legacy maker field only (a rollback candidate's data)", async () => {
    const answer = await doors(MC, preRollTimerCallback("t-gone", "operator", { makerSessionKey: MC }));
    expect(answer.turn.origin).toBe("operator");
    expect(answer.start).toBeNull();
    expect(answer.startScheduled).toBeUndefined();
    expect(answer.send).toBeUndefined();
    expect(answer.exec).toBeUndefined();
  });

  it("a timer an inside agent set for itself", async () => {
    store.jobs.set(
      "t-lyra",
      storedJob({
        id: "t-lyra",
        makerSessionKey: LYRA,
        payload: { kind: "sessionInput", systemMessage: "Check the run.", origin: "operator" },
      }),
    );
    const answer = await doors(LYRA, preRollTimerCallback("t-lyra", "operator"));
    expect(answer.turn.origin).toBe("operator");
    expect(answer.start).toBeNull();
    expect(answer.startScheduled).toBeUndefined();
    expect(answer.send).toBeUndefined();
    expect(answer.exec).toBeUndefined();
  });

  it("an isolated scheduled job an inside agent made in an operator turn", async () => {
    store.jobs.set(
      "job-lyra-nightly",
      storedJob({
        id: "job-lyra-nightly",
        makerSessionKey: LYRA,
        payload: { kind: "agentTurn", message: "Nightly sweep.", origin: "operator" },
      }),
    );
    // As `cron/isolated-agent/run.ts` runs it: the payload's origin as the message's, the job's id, no stamps.
    const answer = await doors(LYRA_CRON, {
      trigger: "cron",
      messageOrigin: "operator",
      scheduledJobs: ["job-lyra-nightly"],
    });
    expect(answer.turn.origin).toBe("operator");
    expect(answer.start).toBeNull();
    expect(answer.startScheduled).toBeUndefined();
    expect(answer.send).toBeUndefined();
    expect(answer.exec).toBeUndefined();
  });
});

describe("made before the roll with no maker and no origin: outside", () => {
  it("an isolated job that records neither runs as cron and drives nothing", async () => {
    store.jobs.set(
      "job-nobody",
      storedJob({ id: "job-nobody", payload: { kind: "agentTurn", message: "Do things." } }),
    );
    const answer = await doors(LYRA_CRON, { trigger: "cron", messageOrigin: "cron", scheduledJobs: ["job-nobody"] });
    expect(answer.turn.origin).not.toBe("operator");
    expect(answer.start).not.toBeNull();
    expect(answer.send).toBeDefined();
    expect(answer.exec).toBeDefined();
  });

  it("a timer callback with no origin and no maker drives nothing", async () => {
    store.jobs.set(
      "t-nobody",
      storedJob({ id: "t-nobody", payload: { kind: "sessionInput", systemMessage: "Later." } }),
    );
    const answer = await doors(MC, preRollTimerCallback("t-nobody", undefined));
    expect(answer.turn.origin).not.toBe("operator");
    expect(answer.start).not.toBeNull();
    expect(answer.send).toBeDefined();
    expect(answer.exec).toBeDefined();
  });
});
