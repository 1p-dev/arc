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
import { type ScheduledMakerDeps, scheduledHarnessTurnRefusal } from "./scheduled.js";

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const JOB_ID = "job-7f3a";
/** The job's own run, as the run's message to the harness names it. */
const FROM_RUN: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: `agent:main:cron:${JOB_ID}:run:r1`,
  origin: "operator",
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
    creatorIsOperator: vi.fn<ScheduledMakerDeps["creatorIsOperator"]>(async () => false),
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
    const deps = depsFor(job({ sessionKey: "agent:helper:main" }), { mayStartHarness: vi.fn(async () => false) });
    expect(await fromRun(deps)).toContain("do not include coding harnesses, so the harness was not given it.");
    expect(deps.mayStartHarness).toHaveBeenCalledWith("agent:helper:main", cfg);
  });

  it("takes the session that made the job as its maker, not the operator its channel identity names", async () => {
    // An agent's job made in the operator's own dashboard chat carries the operator's identity as `createdBy`.
    const made = job({ sessionKey: "agent:helper:main", createdBy: { provider: "webchat", senderId: "operator" } });
    const deps = depsFor(made, {
      mayStartHarness: vi.fn(async () => false),
      creatorIsOperator: vi.fn(async () => true),
    });
    expect(await fromRun(deps)).toContain("do not include coding harnesses");
    expect(deps.creatorIsOperator).not.toHaveBeenCalled();
  });

  it("refuses a job a contact made, whose turn is a contact's", async () => {
    const deps = depsFor(job({ sessionKey: "agent:main:telegram:direct:999" }));
    expect(await fromRun(deps, { origin: "contact", passedOn: true })).toContain(
      "This job's turn is not from inside this installation, so the harness was not given it.",
    );
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  it.each([
    ["a sandboxed agent", "agent:support:main"],
    ["a jailed agent", "agent:public:main"],
  ])("refuses a job made by %s", async (_name, maker) => {
    const deps = depsFor(job({ sessionKey: maker }), { isSessionSandboxed: vi.fn(async () => true) });
    expect(await fromRun(deps)).toContain("The session that made this job is sandboxed");
    expect(deps.isSessionSandboxed).toHaveBeenCalledWith(maker, cfg);
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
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
      const deps = depsFor(job({ sessionKey: "agent:main:main" }));
      expect(await fromRun(deps, { origin, passedOn: true })).toContain("not from inside this installation");
    },
  );

  it("takes the operator's own job, without asking about any agent's tools", async () => {
    const deps = depsFor(job({ writtenBy: "operator", sessionKey: "agent:helper:main" }), {
      mayStartHarness: vi.fn(async () => false),
    });
    expect(await fromRun(deps)).toBeUndefined();
    expect(deps.mayStartHarness).not.toHaveBeenCalled();
  });

  it("takes a job made by an agent that may start harnesses, in the operator's turn", async () => {
    const deps = depsFor(job({ sessionKey: "agent:main:main" }));
    expect(await fromRun(deps)).toBeUndefined();
    expect(deps.mayStartHarness).toHaveBeenCalledWith("agent:main:main", cfg);
  });

  it("takes a job no session made whose recorded creator is the operator", async () => {
    const deps = depsFor(job({ createdBy: { provider: "webchat", senderId: "operator" } }), {
      creatorIsOperator: vi.fn(async () => true),
    });
    expect(await fromRun(deps)).toBeUndefined();
  });

  describe("a timer's callback, which fires into the chat its job names: this harness's own", () => {
    const timer = (origin: TurnOrigin, deps: ScheduledMakerDeps) =>
      scheduledHarnessTurnRefusal(
        {
          sessionKey: HARNESS,
          origin,
          inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: origin.origin },
          systemEntries: [{ type: "timer-callback" }],
          cfg,
        },
        deps,
      );

    it("takes one the harness set in the operator's turn, on that turn's standing", async () => {
      const deps = depsFor(undefined);
      expect(await timer(OPERATOR, deps)).toBeUndefined();
      expect(deps.readJob).not.toHaveBeenCalled();
    });

    it("refuses one set in a turn that was not from inside", async () => {
      expect(await timer({ origin: "api", passedOn: true }, depsFor(undefined))).toContain("not from inside");
    });
  });

  it.each([
    ["the operator's own message", { kind: "external_user", sourceChannel: "webchat" }],
    [
      "a message from an ordinary session",
      { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" },
    ],
    ["a lock's grant", { kind: "internal_system", sourceTool: "lock", origin: "operator" }],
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

describe("the job, read from the cron store the run's session key names", () => {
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
    const config = await storeWith([job({ sessionKey: "agent:support:main" })], {
      agents: { list: [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }] },
    });
    expect(await fromRunWith(config)).toContain("is sandboxed");
  });
});
