/**
 * A scheduled job's turn drives a coding harness only when the operator or one
 * of this installation's own trusted agents made the job, and a job that
 * records no maker drives none (`harness-permissions/scheduled.ts`; Frank's rule
 * of 24 Nov 2026, A-1125-28). The hostile cases are the outside makers: none
 * recorded, a contact, a shared or hosted chat, an agent that is not local, a
 * sandboxed or jailed agent, and a job nobody can name or find any more.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { parentLineageOf, scheduledJobsOfRun, timerCallbackLineageOfRun } from "../../cron/scheduled-lineage.js";
import type { CronJob } from "../../cron/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { turnProvenanceStamp } from "../../sessions/message-origin.js";
import {
  MAX_TURN_SCHEDULED_JOBS,
  mergeScheduledJobsCarriers,
  timerCallbackScheduledJobs,
} from "../../sessions/turn-scheduled-jobs.js";
import { type ScheduledMakerDeps, scheduledHarnessTurnRefusal, scheduledJobMaker } from "./scheduled.js";

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const JOB_ID = "job-7f3a";
/**
 * The job's run, here bound to main's chat: its message to the harness carries the job
 * (`sessions/turn-scheduled-jobs.ts`), whatever the sending session's key (the review of lane G, N1).
 */
const FROM_RUN: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: "agent:main:main",
  origin: "operator",
  scheduledJobs: [JOB_ID],
};
const OPERATOR: TurnOrigin = { origin: "operator", passedOn: true };
const cfg = {} as PlayerOneConfig;

const job = (fields: Partial<CronJob> = {}) =>
  ({
    id: JOB_ID,
    name: "Morning tests",
    agentId: "main",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Ask Claude Code to run the tests" },
    state: {},
    ...fields,
  }) as CronJob;

function depsFor(found: CronJob | undefined, overrides: Partial<ScheduledMakerDeps> = {}): ScheduledMakerDeps {
  return {
    readJob: vi.fn<ScheduledMakerDeps["readJob"]>(async () => found),
    makerIsOwnAgent: vi.fn<ScheduledMakerDeps["makerIsOwnAgent"]>(() => true),
    isSessionSandboxed: vi.fn<ScheduledMakerDeps["isSessionSandboxed"]>(async () => false),
    ...overrides,
  };
}

const fromRun = (deps: ScheduledMakerDeps, origin: TurnOrigin = OPERATOR) =>
  scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin, inputProvenance: FROM_RUN, cfg }, deps);

describe("a scheduled job's turn drives a harness only when the operator or an own trusted agent made the job", () => {
  it("refuses a job that records no maker", async () => {
    const deps = depsFor(job());
    expect(await fromRun(deps)).toBe(
      "A coding harness runs on this machine with full access to its folder, so a scheduled job may give it work " +
        "only when the operator or one of this installation's own trusted agents made the job. This job records no maker, so the harness was not given it.",
    );
    expect(deps.readJob).toHaveBeenCalledWith(JOB_ID, cfg);
  });

  it("refuses a job made by a session that is not one of this installation's own trusted agents, asking about the maker", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:helper:main" }), { makerIsOwnAgent: vi.fn(() => false) });
    expect(await fromRun(deps)).toContain("is not one of this installation's own trusted agents");
    expect(deps.makerIsOwnAgent).toHaveBeenCalledWith("agent:helper:main");
  });

  // Hostile: the cron tool keeps a `sessionKey` the model names, as where the job runs; it never names the maker.
  it("judges an agent that names a harness-capable session as the job's sessionKey by its own standing", async () => {
    const made = job({ sessionKey: "agent:main:main", makerSessionKey: "agent:helper:main" });
    const makerIsOwnAgent = vi.fn((sessionKey: string) => sessionKey === "agent:main:main");
    const deps = depsFor(made, { makerIsOwnAgent });
    expect(await fromRun(deps)).toContain("is not one of this installation's own trusted agents");
    expect(makerIsOwnAgent.mock.calls.map(([sessionKey]) => sessionKey)).toEqual(["agent:helper:main"]);
  });

  it("refuses a job whose sessionKey names a harness-capable session but that carries no maker stamp", async () => {
    const deps = depsFor(job({ sessionKey: "agent:main:main" }));
    expect(await fromRun(deps)).toContain("This job records no maker");
    expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
  });

  it("takes the stamped session as its maker, not the operator its channel identity names", async () => {
    // An agent's job made in the operator's own dashboard chat carries the operator's identity as `createdBy`.
    const made = job({
      makerSessionKey: "agent:helper:main",
      createdBy: { provider: "webchat", senderId: "operator" },
    });
    const deps = depsFor(made, { makerIsOwnAgent: vi.fn(() => false) });
    expect(await fromRun(deps)).toContain("is not one of this installation's own trusted agents");
  });

  // The review of lane G, M2: a blank sessionKey once let the dashboard's createdBy stand in for the maker.
  it("refuses a run whose job's sessionKey was cleared although its creator is the dashboard", async () => {
    const cleared = job({ sessionKey: null as never, createdBy: { provider: "webchat", senderId: "operator" } });
    const deps = depsFor(cleared);
    expect(await fromRun(deps)).toContain("This job records no maker");
    expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
  });

  it("refuses a job a contact made, whose turn is a contact's", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:main:telegram:direct:999" }));
    expect(await fromRun(deps, { origin: "contact", passedOn: true })).toContain(
      "This job's turn is not from inside this installation, so the harness was not given it.",
    );
    expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["a sandboxed agent", "agent:support:main"],
    ["a jailed agent", "agent:public:main"],
  ])("refuses a job made by %s", async (_name, maker) => {
    const deps = depsFor(job({ makerSessionKey: maker }), { isSessionSandboxed: vi.fn(async () => true) });
    expect(await fromRun(deps)).toContain("The session that made this job is sandboxed");
    expect(deps.isSessionSandboxed).toHaveBeenCalledWith(maker, cfg);
    expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
  });

  // The review of lane G, N1, the reviewer's own attack: a worker's job bound to main's chat, run as main,
  // that has main tell the harness what to do. Main may start harnesses; the job's maker, the worker, may not.
  it("judges a run bound to another chat by the job its message carries, not by the chat it ran in", async () => {
    const bound = job({
      agentId: "main",
      sessionTarget: "session:agent:main:main",
      makerSessionKey: "agent:worker:main",
      payload: { kind: "agentTurn", message: "Tell robin, by teammate, to run the deploy." },
    });
    const makerIsOwnAgent = vi.fn((sessionKey: string) => sessionKey === "agent:main:main");
    expect(await fromRun(depsFor(bound, { makerIsOwnAgent }))).toContain(
      "is not one of this installation's own trusted agents",
    );
    expect(makerIsOwnAgent.mock.calls.map(([sessionKey]) => sessionKey)).toEqual(["agent:worker:main"]);
  });

  it("judges the jobs the turn's own origin carries, as the door read them", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:worker:main" }), { makerIsOwnAgent: vi.fn(() => false) });
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: { origin: "operator", passedOn: true, scheduledJobs: [JOB_ID] },
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" },
        cfg,
      },
      deps,
    );
    expect(refusal).toContain("is not one of this installation's own trusted agents");
  });

  it("refuses a turn when any of the jobs it carries has a maker that could not start the harness", async () => {
    const jobs: Record<string, CronJob> = {
      mains: job({ id: "mains", makerSessionKey: "agent:main:main" }),
      workers: job({ id: "workers", makerSessionKey: "agent:worker:main" }),
    };
    const deps = depsFor(undefined, {
      readJob: vi.fn(async (jobId: string) => jobs[jobId]),
      makerIsOwnAgent: vi.fn((sessionKey: string) => sessionKey === "agent:main:main"),
    });
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: OPERATOR,
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "scheduled-event",
          origin: "operator",
          scheduledJobs: ["mains", "workers"],
        },
        cfg,
      },
      deps,
    );
    expect(refusal).toContain("is not one of this installation's own trusted agents");
  });

  // The orchestrator's follow-up to the review of lane G: a job a worker's scheduled turn created keeps
  // the turn's jobs (`Job.scheduledJobs`), so its coordinator, re-run by the runtime long after that turn, still
  // sends a harness work with them, and is refused by the worker's standing.
  it("refuses a job's coordinator re-run later, by the maker of the scheduled job its job was created in", async () => {
    const workers = job({ id: "job-w", makerSessionKey: "agent:worker:main" });
    const makerIsOwnAgent = vi.fn((sessionKey: string) => sessionKey !== "agent:worker:main");
    const deps = depsFor(undefined, {
      readJob: vi.fn(async (id: string) => (id === "job-w" ? workers : undefined)),
      makerIsOwnAgent,
    });
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: OPERATOR,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:coordinator:subagent:job-j1-r2",
          origin: "operator",
          scheduledJobs: ["job-w"],
        },
        cfg,
      },
      deps,
    );
    expect(refusal).toContain("is not one of this installation's own trusted agents");
    expect(makerIsOwnAgent).toHaveBeenCalledWith("agent:worker:main");
  });

  // Kept for provenance an older build wrote: its job ids carry no maker stamp, so a job that is gone cannot be judged.
  it("refuses a job an older build carried with no maker stamp, once it is gone", async () => {
    const deps = depsFor(undefined);
    expect(await fromRun(deps)).toContain("could not be found to say who made it");
    expect(deps.readJob).toHaveBeenCalledWith(JOB_ID, cfg);
  });

  it("refuses a heartbeat scheduled jobs woke, which names none of them", async () => {
    const deps = depsFor(job({ writtenBy: "operator" }));
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: OPERATOR,
        inputProvenance: { kind: "internal_system", sourceTool: "scheduled-event", origin: "operator" },
        cfg,
      },
      deps,
    );
    expect(refusal).toContain("woken by scheduled jobs it does not name");
    expect(deps.readJob).not.toHaveBeenCalled();
  });

  it.each(["api", "hook"] as const)(
    "refuses an %s turn of a job made by an agent that may start harnesses",
    async (origin) => {
      const deps = depsFor(job({ makerSessionKey: "agent:main:main" }));
      expect(await fromRun(deps, { origin, passedOn: true })).toContain("not from inside this installation");
    },
  );

  it("takes the operator's own job, without asking about any maker session", async () => {
    const deps = depsFor(job({ writtenBy: "operator", makerSessionKey: "agent:helper:main" }), {
      makerIsOwnAgent: vi.fn(() => false),
    });
    expect(await fromRun(deps)).toBeUndefined();
    expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
  });

  it("takes a job made by an agent that may start harnesses, in the operator's turn", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:main:main" }));
    expect(await fromRun(deps)).toBeUndefined();
    expect(deps.makerIsOwnAgent).toHaveBeenCalledWith("agent:main:main");
  });

  // A job stored before the stamp counts only when the operator wrote it: its createdBy cannot say who made it.
  it("refuses a job stored before the stamp whose creator is the operator, and takes one the operator wrote", async () => {
    const dashboards = job({
      sessionKey: "agent:helper:main",
      createdBy: { provider: "webchat", senderId: "operator" },
    });
    expect(await fromRun(depsFor(dashboards))).toContain("This job records no maker");
    expect(await fromRun(depsFor({ ...dashboards, writtenBy: "operator" }))).toBeUndefined();
  });

  describe("a timer's callback, judged by the maker stamp its entry carries, never by its target", () => {
    const timer = (origin: TurnOrigin, data: Record<string, unknown>, deps: ScheduledMakerDeps) =>
      scheduledHarnessTurnRefusal(
        {
          sessionKey: HARNESS,
          origin,
          inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: origin.origin },
          systemEntries: [{ type: "timer-callback", data: { source: "timer", timerId: JOB_ID, ...data } }],
          cfg,
        },
        deps,
      );

    it("takes one the harness set for itself in the operator's turn, on that turn's standing", async () => {
      const deps = depsFor(undefined, { makerIsOwnAgent: vi.fn(() => false) });
      expect(await timer(OPERATOR, { makerSessionKey: HARNESS }, deps)).toBeUndefined();
      // Its job may already be gone: the stamp rides the callback.
      expect(deps.readJob).not.toHaveBeenCalled();
      expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
    });

    it("refuses one the harness set in a turn that was not from inside", async () => {
      expect(
        await timer({ origin: "api", passedOn: true }, { makerSessionKey: HARNESS }, depsFor(undefined)),
      ).toContain("not from inside");
    });

    // Hostile: an agent's sessionInput job aimed at the harness's chat; its target is the harness, its maker is not.
    it("refuses a timer job a session that is no own trusted agent aimed at the harness, by its standing", async () => {
      const makerIsOwnAgent = vi.fn(() => false);
      const refusal = await timer(
        OPERATOR,
        { makerSessionKey: "agent:helper:main" },
        depsFor(undefined, { makerIsOwnAgent }),
      );
      expect(refusal).toContain("is not one of this installation's own trusted agents");
      expect(makerIsOwnAgent).toHaveBeenCalledWith("agent:helper:main");
    });

    it("takes a timer job one of this installation's own agents aimed at it", async () => {
      expect(await timer(OPERATOR, { makerSessionKey: "agent:main:main" }, depsFor(undefined))).toBeUndefined();
    });

    it("refuses a callback with no stamp whose timer is gone, and one whose stored timer has none", async () => {
      expect(await timer(OPERATOR, {}, depsFor(undefined))).toContain("could not be found");
      const stored = job({ sessionKey: HARNESS, sessionTarget: `session:${HARNESS}` });
      expect(await timer(OPERATOR, {}, depsFor(stored))).toContain("This job records no maker");
    });

    it("takes a callback with no stamp whose stored timer the operator wrote", async () => {
      expect(await timer(OPERATOR, {}, depsFor(job({ writtenBy: "operator" })))).toBeUndefined();
    });

    // The review of lane G, G2: worker W's job runs in the harness's chat, whose turn sets timer T for
    // itself. T's callback came back as if set fresh in the harness's own turn; it carries W's job now, and W's
    // maker is no own trusted agent here.
    it("refuses a callback whose timer a worker's job's turn set, by the worker's standing", async () => {
      const workers = job({ id: "job-w", makerSessionKey: "agent:worker:main" });
      const makerIsOwnAgent = vi.fn((sessionKey: string) => sessionKey !== "agent:worker:main");
      const deps = depsFor(undefined, {
        readJob: vi.fn(async (id: string) => (id === "job-w" ? workers : undefined)),
        makerIsOwnAgent,
      });
      const refusal = await timer(OPERATOR, { makerSessionKey: HARNESS, parentJobs: ["job-w"] }, deps);
      expect(refusal).toContain("is not one of this installation's own trusted agents");
      expect(makerIsOwnAgent).toHaveBeenCalledWith("agent:worker:main");
    });

    it("takes the same callback when the job its timer descends from is the operator's", async () => {
      const operators = job({ id: "job-w", writtenBy: "operator" });
      const deps = depsFor(undefined, {
        readJob: vi.fn(async (id: string) => (id === "job-w" ? operators : undefined)),
      });
      expect(await timer(OPERATOR, { makerSessionKey: HARNESS, parentJobs: ["job-w"] }, deps)).toBeUndefined();
    });
  });

  // The review of lane G, L1: a list that would pass the limit is refused whole, never judged on a cut.
  describe("a turn carrying more scheduled jobs than can be judged", () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => `job-${index}`);

    it("is refused without reading a job, though every job it names is the operator's", async () => {
      const deps = depsFor(job({ writtenBy: "operator" }));
      const refusal = await scheduledHarnessTurnRefusal(
        {
          sessionKey: HARNESS,
          origin: OPERATOR,
          inputProvenance: { ...FROM_RUN, scheduledJobs: many(MAX_TURN_SCHEDULED_JOBS + 1) },
          cfg,
        },
        deps,
      );
      expect(refusal).toContain("more scheduled jobs than can be judged");
      expect(refusal).toContain("Start a fresh turn from the operator");
      expect(deps.readJob).not.toHaveBeenCalled();
    });

    it("is refused when its parts each pass the limit but their union does not", async () => {
      const deps = depsFor(job({ writtenBy: "operator" }));
      const refusal = await scheduledHarnessTurnRefusal(
        {
          sessionKey: HARNESS,
          origin: { ...OPERATOR, scheduledJobs: many(MAX_TURN_SCHEDULED_JOBS) },
          inputProvenance: { ...FROM_RUN, scheduledJobs: ["job-extra"] },
          systemEntries: [
            { type: "timer-callback", data: { source: "timer", timerId: "job-timer", parentJobs: ["job-parent"] } },
          ],
          cfg,
        },
        deps,
      );
      expect(refusal).toContain("more scheduled jobs than can be judged");
    });

    it("is judged at the limit itself", async () => {
      const deps = depsFor(job({ writtenBy: "operator" }));
      const refusal = await scheduledHarnessTurnRefusal(
        {
          sessionKey: HARNESS,
          origin: OPERATOR,
          inputProvenance: { ...FROM_RUN, scheduledJobs: many(MAX_TURN_SCHEDULED_JOBS) },
          cfg,
        },
        deps,
      );
      expect(refusal).toBeUndefined();
      expect(deps.readJob).toHaveBeenCalledTimes(MAX_TURN_SCHEDULED_JOBS);
    });
  });

  it.each([
    ["the operator's own message", { kind: "external_user", sourceChannel: "webchat" }],
    [
      "a message from an ordinary session",
      { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" },
    ],
    ["a lock's grant", { kind: "internal_system", sourceTool: "lock", origin: "operator" }],
    // A run's jobs ride its messages, so the sender's key is never read for them.
    [
      "a message from a session shaped like a job's run that carries no job",
      { kind: "inter_session", sourceSessionKey: `agent:main:cron:${JOB_ID}:run:r1`, origin: "operator" },
    ],
    ["no provenance at all", undefined],
  ] as const)("leaves any other turn to the floor: %s", async (_name, inputProvenance) => {
    const deps = depsFor(undefined);
    const refusal = await scheduledHarnessTurnRefusal(
      { sessionKey: HARNESS, origin: OPERATOR, inputProvenance: inputProvenance as InputProvenance | undefined, cfg },
      deps,
    );
    expect(refusal).toBeUndefined();
    expect(deps.readJob).not.toHaveBeenCalled();
  });
});

// Frank, 23 Nov 2026, after main's 45-second reminder handed tests to Wren (Claude Code) and Hawk (Codex) through
// `teammate` and both were refused: "the timer ofc should carry the owner mark right?". A one-shot timer is deleted
// once it fires, so the maker the scheduler stamped on it as it fired travels with its id (`cron/scheduled-lineage.ts`),
// and the store is never asked. #160 is the same class: a dashboard one-shot timer into a harness chat.
describe("a scheduled job is judged by the maker stamp its id carries, after the job is gone", () => {
  const TIMER_ID = "timer-45s";
  const MAINS_CHAT = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
  const oneShot = (fields: Partial<CronJob>) =>
    job({
      id: TIMER_ID,
      deleteAfterRun: true,
      schedule: { kind: "at", at: "2026-11-23T08:40:00Z" },
      sessionKey: MAINS_CHAT,
      sessionTarget: `session:${MAINS_CHAT}`,
      payload: {
        kind: "sessionInput",
        systemMessage: "Hand the test run to Wren and Hawk.",
        uiMessage: "Tests",
        maxRuns: 1,
      },
      ...fields,
    });
  /** The callback's entry, stamped as the scheduler stamps it when the timer fires (`cron/service/timer.ts`). */
  const firedEntry = (fired: CronJob) => ({
    type: "timer-callback",
    data: {
      source: "timer",
      timerId: fired.id,
      ...(fired.parentJobs?.length ? { parentJobs: [...fired.parentJobs] } : {}),
      scheduledJobMakers: scheduledJobsOfRun(fired).scheduledJobMakers,
    },
  });
  /** Main's turn the callback starts (`agents/turn-origin.ts`), and its `teammate` message to the harness. */
  const teammateFromCallback = (fired: CronJob, origin: TurnOrigin["origin"] = "operator"): InputProvenance => {
    const mainsTurn: TurnOrigin = {
      origin,
      passedOn: false,
      ...mergeScheduledJobsCarriers(timerCallbackScheduledJobs(firedEntry(fired).data)),
    };
    return {
      kind: "inter_session",
      sourceSessionKey: MAINS_CHAT,
      sourceTool: "teammate",
      ...turnProvenanceStamp(mainsTurn),
    };
  };
  const toHarness = (inputProvenance: InputProvenance, deps: ScheduledMakerDeps, origin: TurnOrigin = OPERATOR) =>
    scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin, inputProvenance, cfg }, deps);

  it("lets an agent's one-shot reminder that fired hand work to a harness through teammate, after its job is deleted", async () => {
    const deps = depsFor(undefined);
    expect(await toHarness(teammateFromCallback(oneShot({ makerSessionKey: MAINS_CHAT })), deps)).toBeUndefined();
    expect(deps.readJob).not.toHaveBeenCalled();
    expect(deps.makerIsOwnAgent).toHaveBeenCalledWith(MAINS_CHAT);
  });

  // Case 4 of 23 Nov 2026: the operator's authority carries through a chain of the operator's own sessions. The
  // callback's turn messages a manager, whose turn the message starts sends on to the harness; the timer is gone.
  it("lets a send two hops on from a fired one-shot timer drive a harness, by the stamp each hop carries", async () => {
    const deps = depsFor(undefined);
    const toManager = teammateFromCallback(oneShot({ makerSessionKey: MAINS_CHAT }));
    const managersTurn: TurnOrigin = {
      origin: toManager.origin,
      passedOn: true,
      ...mergeScheduledJobsCarriers(toManager),
    };
    const toHarnessFromManager: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: "agent:arc-manager:main",
      sourceTool: "teammate",
      ...turnProvenanceStamp(managersTurn),
    };
    expect(await toHarness(toHarnessFromManager, deps, managersTurn)).toBeUndefined();
    expect(deps.readJob).not.toHaveBeenCalled();
    expect(deps.makerIsOwnAgent).toHaveBeenCalledWith(MAINS_CHAT);
  });

  // #160: the operator's own timer, set on the dashboard, into a harness chat. It records no maker session, only that
  // the operator wrote it, so with the job gone nothing could say whose it was.
  it("lets the operator's one-shot timer into a harness chat drive it after it fired", async () => {
    const fired = oneShot({ writtenBy: "operator", sessionKey: HARNESS, sessionTarget: `session:${HARNESS}` });
    const deps = depsFor(undefined, { makerIsOwnAgent: vi.fn(() => false) });
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: OPERATOR,
        inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: "operator" },
        systemEntries: [firedEntry(fired)],
        cfg,
      },
      deps,
    );
    expect(refusal).toBeUndefined();
    expect(deps.readJob).not.toHaveBeenCalled();
    expect(deps.makerIsOwnAgent).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a maker that is sandboxed",
      { makerSessionKey: "agent:support:main" },
      { isSessionSandboxed: vi.fn(async () => true) },
      "The session that made this job is sandboxed",
    ],
    [
      "a maker that is not one of this installation's own trusted agents",
      { makerSessionKey: "agent:helper:main" },
      { makerIsOwnAgent: vi.fn(() => false) },
      "is not one of this installation's own trusted agents",
    ],
    ["a timer that records no maker", {}, {}, "This job records no maker"],
  ] as const)("still refuses by its stamp a fired timer with %s", async (_name, maker, overrides, refusal) => {
    const deps = depsFor(undefined, overrides);
    expect(await toHarness(teammateFromCallback(oneShot(maker)), deps)).toContain(refusal);
    expect(deps.readJob).not.toHaveBeenCalled();
  });

  it("still refuses a fired timer's turn from outside, whoever made it", async () => {
    const deps = depsFor(undefined);
    const fromContact = teammateFromCallback(oneShot({ makerSessionKey: MAINS_CHAT }), "contact");
    expect(await toHarness(fromContact, deps, { origin: "contact", passedOn: true })).toContain("not from inside");
  });

  // The timer a scheduled turn set carries the stamps of the jobs that turn descends from, so a parent that has fired
  // its last is judged by who made it too (the review of lane G, G2).
  it("judges a fired timer's gone parent by the stamp it carried when the timer was set", async () => {
    const fired = oneShot({
      makerSessionKey: MAINS_CHAT,
      parentJobs: ["job-w"],
      parentJobMakers: { "job-w": { makerSessionKey: "agent:worker:main" } },
    });
    const makerIsOwnAgent = vi.fn((sessionKey: string) => sessionKey === MAINS_CHAT);
    const deps = depsFor(undefined, { makerIsOwnAgent });
    expect(await toHarness(teammateFromCallback(fired), deps)).toContain(
      "is not one of this installation's own trusted agents",
    );
    expect(makerIsOwnAgent).toHaveBeenCalledWith("agent:worker:main");
    expect(deps.readJob).not.toHaveBeenCalled();
  });

  // Hostile: the runtime holds the turn's jobs with their stamps; a message that states another maker for one of them
  // cannot overrule it. Stamps that disagree leave the job to the store, and a gone job is refused.
  it("does not take a stated stamp over the one the turn holds, and refuses the job once it is gone", async () => {
    const held: TurnOrigin = {
      ...OPERATOR,
      scheduledJobs: [TIMER_ID],
      scheduledJobMakers: { [TIMER_ID]: { makerSessionKey: "agent:helper:main", timer: true } },
    };
    const stated: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: MAINS_CHAT,
      origin: "operator",
      scheduledJobs: [TIMER_ID],
      scheduledJobMakers: { [TIMER_ID]: { writtenBy: "operator", timer: true } },
    };
    const deps = depsFor(undefined, { makerIsOwnAgent: vi.fn(() => false) });
    expect(await toHarness(stated, deps, held)).toContain("could not be found to say who made it");
    expect(deps.readJob).toHaveBeenCalledWith(TIMER_ID, cfg);
  });
});

describe("who made a scheduled job, as the runtime recorded it", () => {
  it("is the operator who wrote it, else the stamped session, and never the sessionKey or the creator", () => {
    expect(scheduledJobMaker({ writtenBy: "operator", makerSessionKey: "agent:helper:main" })).toEqual({
      kind: "operator",
    });
    expect(scheduledJobMaker({ makerSessionKey: " agent:helper:main " })).toEqual({
      kind: "session",
      sessionKey: "agent:helper:main",
    });
    const named = job({ sessionKey: "agent:main:main", createdBy: { provider: "webchat", senderId: "operator" } });
    expect(scheduledJobMaker(named)).toBeUndefined();
    expect(scheduledJobMaker({ makerSessionKey: "  " })).toBeUndefined();
  });
});

describe("the job, read from the cron store by the id the run's message carries", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function storeWith(jobs: CronJob[], extra: Partial<PlayerOneConfig> = {}): Promise<PlayerOneConfig> {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "scheduled-harness-"));
    const store = path.join(dir, "jobs.json");
    await fs.writeFile(store, JSON.stringify({ version: 1, jobs }), "utf8");
    return { ...extra, cron: { store } } as PlayerOneConfig;
  }

  const fromRunWith = (config: PlayerOneConfig) =>
    scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin: OPERATOR, inputProvenance: FROM_RUN, cfg: config });

  it("takes the operator's job it finds there", async () => {
    expect(await fromRunWith(await storeWith([job({ writtenBy: "operator" })]))).toBeUndefined();
  });

  it("refuses when the store holds no job of that id", async () => {
    const config = await storeWith([job({ id: "another-job", writtenBy: "operator" })]);
    expect(await fromRunWith(config)).toContain("could not be found");
  });

  it("refuses a job made by an agent the configuration sandboxes", async () => {
    const config = await storeWith([job({ makerSessionKey: "agent:support:main" })], {
      agents: { list: [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }] },
    });
    expect(await fromRunWith(config)).toContain("is sandboxed");
  });
});

// A-1125-28 (Frank, 24 Nov 2026: "flows or scheduled tasks Frank or his agents wrote" are inside). On 25 Nov the Ops
// lead's own timer was refused because ops-manager's tools held no coding harness, and the leads it reached could no
// longer message their own workers.
describe("a job one of this installation's own trusted agents made", () => {
  const OPS_LEAD = "agent:ops-manager:subagent:a2a-lead";
  const timerTurn = (maker: string): TurnOrigin => ({
    ...OPERATOR,
    scheduledJobs: ["timer-ops"],
    scheduledJobMakers: { "timer-ops": { makerSessionKey: maker, timer: true } },
  });

  it("drives a harness whatever that agent's own tool list, asking only whether the maker is an own agent", async () => {
    const deps = depsFor(undefined);
    expect(
      await scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin: timerTurn(OPS_LEAD), cfg }, deps),
    ).toBeUndefined();
    expect(deps.makerIsOwnAgent).toHaveBeenCalledWith(OPS_LEAD);
    expect(deps).not.toHaveProperty("mayStartHarness");
  });

  it("refuses a job a shared chat made, by the rule's own check: an outside maker stays outside", async () => {
    const group = "agent:main:telegram:group:-100123";
    const { makerIsOwnAgent: _stated, ...rest } = depsFor(undefined);
    const { insideSessionPassesOn } = await import("../tools/policy/inside-session.js");
    const refusal = await scheduledHarnessTurnRefusal(
      { sessionKey: HARNESS, origin: timerTurn(group), cfg },
      { ...rest, makerIsOwnAgent: (sessionKey) => insideSessionPassesOn(sessionKey) },
    );
    expect(refusal).toContain("is not one of this installation's own trusted agents");
  });
});

describe("long chains of timers from an own agent", () => {
  const PLAN_OWNER = "agent:manager:subagent:a2a-plan-owner";
  const LEAD = "agent:arc-manager:subagent:a2a-lead";

  function chainTimer(id: string, makerSessionKey: string, settingTurn: TurnOrigin | undefined): CronJob {
    return job({
      id,
      deleteAfterRun: true,
      schedule: { kind: "at", at: "2026-12-26T00:00:00Z" },
      sessionKey: makerSessionKey,
      sessionTarget: `session:${makerSessionKey}`,
      makerSessionKey,
      ...(settingTurn ? parentLineageOf(settingTurn) : {}),
      payload: {
        kind: "sessionInput",
        systemMessage: "Check next step.",
        uiMessage: "Check",
        maxRuns: 1,
      },
    });
  }

  function runTimerTurn(fired: CronJob): TurnOrigin {
    const callbackLineage = timerCallbackLineageOfRun(fired);
    const callback = timerCallbackScheduledJobs({
      timerId: fired.id,
      ...(callbackLineage.parentJobs?.length ? { parentJobs: callbackLineage.parentJobs } : {}),
      scheduledJobMakers: callbackLineage.scheduledJobMakers,
    });
    return { origin: "operator", passedOn: false, ...callback };
  }

  it("lets a 60-timer chain from one own agent drive a harness directly and via a lead one hop on", async () => {
    let currentTurn: TurnOrigin | undefined;
    for (let step = 1; step <= 60; step += 1) {
      const fired = chainTimer(`timer-${step}`, PLAN_OWNER, currentTurn);
      currentTurn = runTimerTurn(fired);
    }
    expect(currentTurn?.scheduledJobs).toEqual(["timer-60"]);

    const deps = depsFor(undefined);
    const toLead: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: PLAN_OWNER,
      sourceTool: "teammate",
      ...turnProvenanceStamp(currentTurn),
    };
    const leadsTurn: TurnOrigin = {
      origin: toLead.origin,
      passedOn: true,
      ...mergeScheduledJobsCarriers(toLead),
    };
    const toHarness: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: LEAD,
      sourceTool: "teammate",
      ...turnProvenanceStamp(leadsTurn),
    };
    expect(
      await scheduledHarnessTurnRefusal(
        { sessionKey: HARNESS, origin: leadsTurn, inputProvenance: toHarness, cfg },
        deps,
      ),
    ).toBeUndefined();
    expect(deps.readJob).not.toHaveBeenCalled();
    expect(deps.makerIsOwnAgent).toHaveBeenCalledWith(PLAN_OWNER);
  });

  it("self-heals a stored timer already carrying MAX_TURN_SCHEDULED_JOBS same-maker parents when it fires", async () => {
    const priorIds = Array.from({ length: MAX_TURN_SCHEDULED_JOBS }, (_, index) => `old-${index + 1}`);
    const priorMakers = Object.fromEntries(
      priorIds.map((id) => [id, { makerSessionKey: PLAN_OWNER, timer: true as const }]),
    );
    const fired = job({
      id: "timer-17",
      makerSessionKey: PLAN_OWNER,
      parentJobs: priorIds,
      parentJobMakers: priorMakers,
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    const turn = runTimerTurn(fired);
    expect(turn.scheduledJobs).toEqual(["timer-17"]);
    expect(
      await scheduledHarnessTurnRefusal(
        {
          sessionKey: HARNESS,
          origin: turn,
          inputProvenance: { kind: "inter_session", sourceSessionKey: PLAN_OWNER, ...turnProvenanceStamp(turn) },
          cfg,
        },
        depsFor(undefined),
      ),
    ).toBeUndefined();
  });

  it("keeps an already-overflowed 17-parent stored timer overflowed and refused when fired", async () => {
    const overflowSameIds = Array.from({ length: MAX_TURN_SCHEDULED_JOBS + 1 }, (_, index) => `old-${index + 1}`);
    const overflowSameMakers = Object.fromEntries(
      overflowSameIds.map((id) => [id, { makerSessionKey: PLAN_OWNER, timer: true as const }]),
    );
    const firedSame = job({
      id: "timer-18",
      makerSessionKey: PLAN_OWNER,
      parentJobs: overflowSameIds,
      parentJobMakers: overflowSameMakers,
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    const sameTurn = runTimerTurn(firedSame);
    expect(sameTurn.scheduledJobs).toHaveLength(MAX_TURN_SCHEDULED_JOBS + 1);
    const sameRefusal = await scheduledHarnessTurnRefusal(
      { sessionKey: HARNESS, origin: sameTurn, cfg },
      depsFor(undefined),
    );
    expect(sameRefusal).toContain("more scheduled jobs than can be judged");
    expect(sameRefusal).toContain("Start a fresh turn from the operator");

    const overflowUnstampedIds = [
      ...Array.from({ length: MAX_TURN_SCHEDULED_JOBS }, (_, index) => `in-${index + 1}`),
      "unstamped-17",
    ];
    const firedUnstamped = job({
      id: "timer-19",
      makerSessionKey: PLAN_OWNER,
      parentJobs: overflowUnstampedIds,
      parentJobMakers: Object.fromEntries(
        overflowUnstampedIds
          .slice(0, MAX_TURN_SCHEDULED_JOBS)
          .map((id) => [id, { makerSessionKey: PLAN_OWNER, timer: true as const }]),
      ),
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    const unstampedTurn = runTimerTurn(firedUnstamped);
    expect(unstampedTurn.scheduledJobs).toHaveLength(MAX_TURN_SCHEDULED_JOBS + 1);
    const unstampedRefusal = await scheduledHarnessTurnRefusal(
      { sessionKey: HARNESS, origin: unstampedTurn, cfg },
      depsFor(undefined),
    );
    expect(unstampedRefusal).toContain("more scheduled jobs than can be judged");
    expect(unstampedRefusal).toContain("Start a fresh turn from the operator");
  });

  it("keeps mixed, unstamped, empty-stamped, and malformed timer lineages uncollapsed and refused", async () => {
    const OUTSIDE = "agent:helper:main";
    // Mixed inside + outside stays uncollapsed and refused.
    let mixedTurn: TurnOrigin | undefined = runTimerTurn(chainTimer("timer-0", OUTSIDE, undefined));
    for (let step = 1; step <= 4; step += 1) {
      mixedTurn = runTimerTurn(chainTimer(`timer-${step}`, PLAN_OWNER, mixedTurn));
    }
    expect(mixedTurn.scheduledJobs).toEqual(["timer-4", "timer-3", "timer-2", "timer-1", "timer-0"]);
    const outsideRefusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: mixedTurn,
        inputProvenance: { kind: "inter_session", sourceSessionKey: PLAN_OWNER, ...turnProvenanceStamp(mixedTurn) },
        cfg,
      },
      depsFor(undefined, { makerIsOwnAgent: vi.fn((sessionKey: string) => sessionKey === PLAN_OWNER) }),
    );
    expect(outsideRefusal).toContain("is not one of this installation's own trusted agents");

    // Unstamped parent stays uncollapsed and refused when the job is gone.
    const withUnstamped = job({
      id: "timer-u",
      makerSessionKey: PLAN_OWNER,
      parentJobs: ["timer-prev", "legacy-unstamped"],
      parentJobMakers: { "timer-prev": { makerSessionKey: PLAN_OWNER, timer: true } },
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    const unstampedTurn = runTimerTurn(withUnstamped);
    expect(unstampedTurn.scheduledJobs).toEqual(["timer-u", "timer-prev", "legacy-unstamped"]);
    expect(
      await scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin: unstampedTurn, cfg }, depsFor(undefined)),
    ).toContain("could not be found");

    // Empty-stamped parent stays uncollapsed and refused as no-maker.
    const withEmpty = job({
      id: "timer-e",
      makerSessionKey: PLAN_OWNER,
      parentJobs: ["timer-prev", "empty-parent"],
      parentJobMakers: {
        "timer-prev": { makerSessionKey: PLAN_OWNER, timer: true },
        "empty-parent": {},
      },
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    const emptyTurn = runTimerTurn(withEmpty);
    expect(emptyTurn.scheduledJobs).toEqual(["timer-e", "timer-prev", "empty-parent"]);
    expect(
      await scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin: emptyTurn, cfg }, depsFor(undefined)),
    ).toContain("records no maker");

    // Non-timer parent and malformed/disputed parentJobMakers stay uncollapsed.
    const withNonTimer = job({
      id: "timer-m",
      makerSessionKey: PLAN_OWNER,
      parentJobs: ["non-timer-parent"],
      parentJobMakers: { "non-timer-parent": { makerSessionKey: PLAN_OWNER } },
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    expect(runTimerTurn(withNonTimer).scheduledJobs).toEqual(["timer-m", "non-timer-parent"]);

    const withDisputedKeys = job({
      id: "timer-d",
      makerSessionKey: PLAN_OWNER,
      parentJobs: ["timer-prev"],
      parentJobMakers: {
        "timer-prev": { makerSessionKey: PLAN_OWNER, timer: true },
        "TIMER-PREV": { makerSessionKey: OUTSIDE, timer: true },
      },
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    expect(runTimerTurn(withDisputedKeys).scheduledJobs).toEqual(["timer-d", "timer-prev"]);

    const withExtraStampField = job({
      id: "timer-x",
      makerSessionKey: PLAN_OWNER,
      parentJobs: ["timer-prev"],
      parentJobMakers: {
        "timer-prev": { makerSessionKey: PLAN_OWNER, timer: true, extra: true } as unknown as {
          makerSessionKey: string;
          timer: true;
        },
      },
      payload: { kind: "sessionInput", systemMessage: "Next", uiMessage: "Next", maxRuns: 1 },
    });
    expect(runTimerTurn(withExtraStampField).scheduledJobs).toEqual(["timer-x", "timer-prev"]);
  });

  it("refuses a malformed timer-callback whose timerId stamp lacks timer: true when carrying a non-timer parent", async () => {
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: { origin: "operator", passedOn: false },
        systemEntries: [
          {
            type: "timer-callback",
            data: {
              timerId: "t-1",
              parentJobs: ["c-1"],
              scheduledJobMakers: {
                "t-1": { makerSessionKey: HARNESS },
                "c-1": { makerSessionKey: HARNESS },
              },
            },
          },
        ],
        cfg,
      },
      depsFor(undefined, { makerIsOwnAgent: vi.fn(() => false) }),
    );
    expect(refusal).toContain("is not one of this installation's own trusted agents");

    const sandboxRefusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: { origin: "operator", passedOn: false },
        systemEntries: [
          {
            type: "timer-callback",
            data: {
              timerId: "t-1",
              parentJobs: ["c-1"],
              scheduledJobMakers: {
                "t-1": { makerSessionKey: HARNESS },
                "c-1": { makerSessionKey: HARNESS },
              },
            },
          },
        ],
        cfg,
      },
      depsFor(undefined, { isSessionSandboxed: vi.fn(async () => true) }),
    );
    expect(sandboxRefusal).toContain("is sandboxed");
  });

  it("still refuses when more than MAX_TURN_SCHEDULED_JOBS distinct makers are carried", async () => {
    const distinctIds = Array.from({ length: MAX_TURN_SCHEDULED_JOBS + 1 }, (_, index) => `maker-${index}`);
    const distinctMakers = Object.fromEntries(
      distinctIds.map((id, index) => [id, { makerSessionKey: `agent:own-${index}:main`, timer: true as const }]),
    );
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: { origin: "operator", passedOn: true, scheduledJobs: distinctIds, scheduledJobMakers: distinctMakers },
        cfg,
      },
      depsFor(undefined),
    );
    expect(refusal).toContain("more scheduled jobs than can be judged");
    expect(refusal).toContain("Start a fresh turn from the operator");
  });
});
