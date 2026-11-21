/**
 * A scheduled job's turn drives a coding harness only when the job's maker
 * could start that harness, and a job that records no maker drives none
 * (`harness-permissions/scheduled.ts`; the orchestrator's ruling on review
 * finding L10). The hostile cases are the makers who could not start one: none
 * recorded, an agent without coding harnesses among its tools, a contact, a
 * sandboxed or jailed agent, and a job nobody can name or find any more.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { CronJob } from "../../cron/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { MAX_TURN_SCHEDULED_JOBS } from "../../sessions/turn-scheduled-jobs.js";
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
    mayStartHarness: vi.fn<ScheduledMakerDeps["mayStartHarness"]>(async () => true),
    isSessionSandboxed: vi.fn<ScheduledMakerDeps["isSessionSandboxed"]>(async () => false),
    ...overrides,
  };
}

const fromRun = (deps: ScheduledMakerDeps, origin: TurnOrigin = OPERATOR) =>
  scheduledHarnessTurnRefusal({ sessionKey: HARNESS, origin, inputProvenance: FROM_RUN, cfg }, deps);

describe("a scheduled job's turn drives a harness only when its maker could start it", () => {
  it("refuses a job that records no maker", async () => {
    const deps = depsFor(job());
    expect(await fromRun(deps)).toBe(
      "A coding harness runs on this machine with full access to its folder, so a scheduled job may give it work " +
        "only when the job's maker could start it. This job records no maker, so the harness was not given it.",
    );
    expect(deps.readJob).toHaveBeenCalledWith(JOB_ID, cfg);
  });

  it("refuses a job made by an agent whose tools do not include coding harnesses, asking about the maker", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:helper:main" }), { mayStartHarness: vi.fn(async () => false) });
    expect(await fromRun(deps)).toContain("do not include coding harnesses, so the harness was not given it.");
    expect(deps.mayStartHarness).toHaveBeenCalledWith("agent:helper:main", cfg);
  });

  // Hostile: the cron tool keeps a `sessionKey` the model names, as where the job runs; it never names the maker.
  it("judges an agent that names a harness-capable session as the job's sessionKey by its own standing", async () => {
    const made = job({ sessionKey: "agent:main:main", makerSessionKey: "agent:helper:main" });
    const mayStartHarness = vi.fn(async (sessionKey: string) => sessionKey === "agent:main:main");
    const deps = depsFor(made, { mayStartHarness });
    expect(await fromRun(deps)).toContain("do not include coding harnesses");
    expect(mayStartHarness.mock.calls.map(([sessionKey]) => sessionKey)).toEqual(["agent:helper:main"]);
  });

  it("refuses a job whose sessionKey names a harness-capable session but that carries no maker stamp", async () => {
    const deps = depsFor(job({ sessionKey: "agent:main:main" }));
    expect(await fromRun(deps)).toContain("This job records no maker");
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  it("takes the stamped session as its maker, not the operator its channel identity names", async () => {
    // An agent's job made in the operator's own dashboard chat carries the operator's identity as `createdBy`.
    const made = job({
      makerSessionKey: "agent:helper:main",
      createdBy: { provider: "webchat", senderId: "operator" },
    });
    const deps = depsFor(made, { mayStartHarness: vi.fn(async () => false) });
    expect(await fromRun(deps)).toContain("do not include coding harnesses");
  });

  // The review of lane G, M2: a blank sessionKey once let the dashboard's createdBy stand in for the maker.
  it("refuses a run whose job's sessionKey was cleared although its creator is the dashboard", async () => {
    const cleared = job({ sessionKey: null as never, createdBy: { provider: "webchat", senderId: "operator" } });
    const deps = depsFor(cleared);
    expect(await fromRun(deps)).toContain("This job records no maker");
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  it("refuses a job a contact made, whose turn is a contact's", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:main:telegram:direct:999" }));
    expect(await fromRun(deps, { origin: "contact", passedOn: true })).toContain(
      "This job's turn is not from inside this installation, so the harness was not given it.",
    );
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  it.each([
    ["a sandboxed agent", "agent:support:main"],
    ["a jailed agent", "agent:public:main"],
  ])("refuses a job made by %s", async (_name, maker) => {
    const deps = depsFor(job({ makerSessionKey: maker }), { isSessionSandboxed: vi.fn(async () => true) });
    expect(await fromRun(deps)).toContain("The session that made this job is sandboxed");
    expect(deps.isSessionSandboxed).toHaveBeenCalledWith(maker, cfg);
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  // The review of lane G (d367ebbc29), N1, the reviewer's own attack: a worker's job bound to main's chat, run as main,
  // that has main tell the harness what to do. Main may start harnesses; the job's maker, the worker, may not.
  it("judges a run bound to another chat by the job its message carries, not by the chat it ran in", async () => {
    const bound = job({
      agentId: "main",
      sessionTarget: "session:agent:main:main",
      makerSessionKey: "agent:worker:main",
      payload: { kind: "agentTurn", message: "Tell robin, by teammate, to run the deploy." },
    });
    const mayStartHarness = vi.fn(async (sessionKey: string) => sessionKey === "agent:main:main");
    expect(await fromRun(depsFor(bound, { mayStartHarness }))).toContain("do not include coding harnesses");
    expect(mayStartHarness.mock.calls.map(([sessionKey]) => sessionKey)).toEqual(["agent:worker:main"]);
  });

  it("judges the jobs the turn's own origin carries, as the door read them", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:worker:main" }), { mayStartHarness: vi.fn(async () => false) });
    const refusal = await scheduledHarnessTurnRefusal(
      {
        sessionKey: HARNESS,
        origin: { origin: "operator", passedOn: true, scheduledJobs: [JOB_ID] },
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" },
        cfg,
      },
      deps,
    );
    expect(refusal).toContain("do not include coding harnesses");
  });

  it("refuses a turn when any of the jobs it carries has a maker that could not start the harness", async () => {
    const jobs: Record<string, CronJob> = {
      mains: job({ id: "mains", makerSessionKey: "agent:main:main" }),
      workers: job({ id: "workers", makerSessionKey: "agent:worker:main" }),
    };
    const deps = depsFor(undefined, {
      readJob: vi.fn(async (jobId: string) => jobs[jobId]),
      mayStartHarness: vi.fn(async (sessionKey: string) => sessionKey === "agent:main:main"),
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
    expect(refusal).toContain("do not include coding harnesses");
  });

  // The orchestrator's follow-up to the review of lane G (eddd3a0a5b): a job a worker's scheduled turn created keeps
  // the turn's jobs (`Job.scheduledJobs`), so its coordinator, re-run by the runtime long after that turn, still
  // sends a harness work with them, and is refused by the worker's standing.
  it("refuses a job's coordinator re-run later, by the maker of the scheduled job its job was created in", async () => {
    const workers = job({ id: "job-w", makerSessionKey: "agent:worker:main" });
    const mayStartHarness = vi.fn(async (sessionKey: string) => sessionKey !== "agent:worker:main");
    const deps = depsFor(undefined, {
      readJob: vi.fn(async (id: string) => (id === "job-w" ? workers : undefined)),
      mayStartHarness,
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
    expect(refusal).toContain("do not include coding harnesses");
    expect(mayStartHarness).toHaveBeenCalledWith("agent:worker:main", cfg);
  });

  it("refuses a job that no longer exists to say who made it", async () => {
    expect(await fromRun(depsFor(undefined))).toContain("could not be found to say who made it");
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

  it("takes the operator's own job, without asking about any agent's tools", async () => {
    const deps = depsFor(job({ writtenBy: "operator", makerSessionKey: "agent:helper:main" }), {
      mayStartHarness: vi.fn(async () => false),
    });
    expect(await fromRun(deps)).toBeUndefined();
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  it("takes a job made by an agent that may start harnesses, in the operator's turn", async () => {
    const deps = depsFor(job({ makerSessionKey: "agent:main:main" }));
    expect(await fromRun(deps)).toBeUndefined();
    expect(deps.mayStartHarness).toHaveBeenCalledWith("agent:main:main", cfg);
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
      const deps = depsFor(undefined, { mayStartHarness: vi.fn(async () => false) });
      expect(await timer(OPERATOR, { makerSessionKey: HARNESS }, deps)).toBeUndefined();
      // Its job may already be gone: the stamp rides the callback.
      expect(deps.readJob).not.toHaveBeenCalled();
      expect(deps.mayStartHarness).not.toHaveBeenCalled();
    });

    it("refuses one the harness set in a turn that was not from inside", async () => {
      expect(
        await timer({ origin: "api", passedOn: true }, { makerSessionKey: HARNESS }, depsFor(undefined)),
      ).toContain("not from inside");
    });

    // Hostile: an agent's sessionInput job aimed at the harness's chat; its target is the harness, its maker is not.
    it("refuses a timer job an agent without coding harnesses aimed at the harness, by the agent's standing", async () => {
      const mayStartHarness = vi.fn(async () => false);
      const refusal = await timer(
        OPERATOR,
        { makerSessionKey: "agent:helper:main" },
        depsFor(undefined, { mayStartHarness }),
      );
      expect(refusal).toContain("do not include coding harnesses");
      expect(mayStartHarness).toHaveBeenCalledWith("agent:helper:main", cfg);
    });

    it("takes a timer job an agent that may start harnesses aimed at it", async () => {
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

    // The review of lane G (eddd3a0a5b), G2: worker W's job runs in the harness's chat, whose turn sets timer T for
    // itself. T's callback came back as if set fresh in the harness's own turn; it carries W's job now, and W's
    // maker could not start the harness.
    it("refuses a callback whose timer a worker's job's turn set, by the worker's standing", async () => {
      const workers = job({ id: "job-w", makerSessionKey: "agent:worker:main" });
      const mayStartHarness = vi.fn(async (sessionKey: string) => sessionKey !== "agent:worker:main");
      const deps = depsFor(undefined, {
        readJob: vi.fn(async (id: string) => (id === "job-w" ? workers : undefined)),
        mayStartHarness,
      });
      const refusal = await timer(OPERATOR, { makerSessionKey: HARNESS, parentJobs: ["job-w"] }, deps);
      expect(refusal).toContain("do not include coding harnesses");
      expect(mayStartHarness).toHaveBeenCalledWith("agent:worker:main", cfg);
    });

    it("takes the same callback when the job its timer descends from is the operator's", async () => {
      const operators = job({ id: "job-w", writtenBy: "operator" });
      const deps = depsFor(undefined, {
        readJob: vi.fn(async (id: string) => (id === "job-w" ? operators : undefined)),
      });
      expect(await timer(OPERATOR, { makerSessionKey: HARNESS, parentJobs: ["job-w"] }, deps)).toBeUndefined();
    });
  });

  // The review of lane G (eddd3a0a5b), L1: a list that would pass the limit is refused whole, never judged on a cut.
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
