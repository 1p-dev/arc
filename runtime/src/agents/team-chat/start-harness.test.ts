import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import type { SpawnAcpContext, SpawnAcpParams } from "../acp-spawn.js";
import { chooseHarnessStartModel, startHarnessTeammate, type StartHarnessDeps } from "./start-harness.js";

// The one gate and the stores it reads, stood in for: `chooseHarnessStartModel` decides on their answers.
const gate = vi.hoisted(() => ({
  routable: true,
  outcome: "free" as "free" | "refused" | "told" | "ask",
  grant: false,
  regranted: [] as string[],
}));
vi.mock("../routing/chat-row-routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/chat-row-routability.js")>()),
  readChatRowJudge: () => () => ({ routable: gate.routable, level: "model" }),
}));
vi.mock("../agent-model-choice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-model-choice.js")>()),
  resolveAgentModelChoice: async () => ({ outcome: gate.outcome, agentsMayAsk: gate.outcome !== "refused" }),
}));
vi.mock("../routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/store.js")>()),
  redeemModelPinGrant: () => {
    const had = gate.grant;
    gate.grant = false;
    return had;
  },
  grantModelPin: (key: string) => {
    gate.regranted.push(key);
    gate.grant = true;
  },
}));

const MANAGER = "agent:main:subagent:manager";
const HARNESS_KEY = "agent:claude:acp:0001";

/** A manager leading team-ui, with its harness start's effects recorded. */
function setup(overrides: Partial<StartHarnessDeps> = {}) {
  const rows: Record<string, ArcTeamFields> = {
    [MANAGER]: { role: "manager", arcTeam: "team-arc", arcTeamsLed: ["team-ui"], spawnedBy: "agent:main:main" },
  };
  const written: Array<Record<string, unknown>> = [];
  const spawned: Array<{ params: SpawnAcpParams; ctx: SpawnAcpContext }> = [];
  const deps: StartHarnessDeps = {
    spawn: vi.fn(async (params: SpawnAcpParams, ctx: SpawnAcpContext) => {
      spawned.push({ params, ctx });
      await ctx.afterCreate?.(HARNESS_KEY);
      return { status: "accepted" as const, childSessionKey: HARNESS_KEY, runId: "run-1", mode: "session" as const };
    }),
    isTurnFromInside: () => true,
    mayStartHarness: async () => true,
    chooseModel: chooseHarnessStartModel,
    arcTeams: {
      read: (key) => rows[key],
      write: async (params) => {
        written.push(params);
        return true;
      },
      recordLed: async () => {},
      findLead: () => null,
    },
    ...overrides,
  };
  return { deps, written, spawned };
}

const START = {
  action: "start",
  harness: "claude",
  cwd: "/work/shop-api/.worktrees/parser",
  label: "ui-parser",
  title: "Parser rewrite",
  message: "Read /work/arc/teams/team-ui/tasks/parser.md first, then do it.",
};

beforeEach(() => {
  gate.routable = true;
  gate.outcome = "free";
  gate.grant = false;
  gate.regranted = [];
});

/** The options a manager's turn hands the tool. */
const TURN = { agentSessionKey: MANAGER, runId: "run-0", config: {} };

describe("teammate start with harness", () => {
  it("starts the harness as a worker in the manager's team, in its folder, with its directive", async () => {
    const { deps, written, spawned } = setup();

    const answer = await startHarnessTeammate(START, TURN, deps);

    expect(answer).toMatchObject({
      status: "accepted",
      sessionKey: HARNESS_KEY,
      harness: "claude",
      label: "ui-parser",
      arcTeam: "team-ui",
      role: "worker",
    });
    expect(spawned[0]?.params).toMatchObject({
      agentId: "claude",
      cwd: START.cwd,
      inTree: true,
      task: START.message,
      label: "ui-parser",
      title: "Parser rewrite",
    });
    expect(spawned[0]?.ctx.agentSessionKey).toBe(MANAGER);
    expect(written).toEqual([{ sessionKey: HARNESS_KEY, team: "team-ui", role: "worker" }]);
  });

  it("refuses what only Player One's own agents take, a manager's role and a start with no folder", async () => {
    for (const [extra, says] of [
      [{ agentId: "coder" }, "agentId does not go with harness"],
      [{ skills: ["coding-best-practices"] }, "skills does not go with harness"],
      [{ tools: ["exec"] }, "tools does not go with harness"],
      [{ auto: true }, "auto does not go with harness"],
      [{ pinnedFiles: ["brief.md"] }, "pinnedFiles does not go with harness"],
      [{ role: "manager" }, "A harness is a worker"],
      [{ cwd: undefined }, "cwd is required with harness"],
    ] as const) {
      const { deps } = setup();
      const answer = await startHarnessTeammate({ ...START, ...extra }, TURN, deps);
      expect(answer.status, JSON.stringify(extra)).toBe("error");
      expect(answer.error).toContain(says);
      expect(deps.spawn).not.toHaveBeenCalled();
    }
  });

  // A harness runs on this machine with full access to its folder.
  it("starts nothing for a turn from outside the installation, or a session that may not spawn one", async () => {
    const outside = setup({ isTurnFromInside: () => false });
    expect(await startHarnessTeammate(START, TURN, outside.deps)).toMatchObject({ status: "forbidden" });
    expect(outside.deps.spawn).not.toHaveBeenCalled();

    const mayNot = setup({ mayStartHarness: async () => false });
    expect(await startHarnessTeammate(START, TURN, mayNot.deps)).toMatchObject({ status: "forbidden" });
    expect(mayNot.deps.spawn).not.toHaveBeenCalled();
  });

  it("passes a spawn's refusal back, and records no team place for it", async () => {
    const { deps } = setup({
      spawn: vi.fn(async () => ({ status: "forbidden" as const, error: "ACP is disabled by policy." })),
    });
    expect(await startHarnessTeammate(START, TURN, deps)).toEqual({
      status: "forbidden",
      error: "ACP is disabled by policy.",
    });
  });

  it("runs the harness on a model the one rule lets run, and starts nothing on one the operator has not allowed", async () => {
    const allowed = setup();
    await startHarnessTeammate({ ...START, model: "anthropic/claude-opus-4-6" }, TURN, allowed.deps);
    expect(allowed.spawned[0]?.params.model).toBe("anthropic/claude-opus-4-6");

    gate.routable = false;
    gate.outcome = "refused";
    const refused = setup();
    const answer = await startHarnessTeammate(
      { ...START, model: "anthropic/claude-opus-4-6" },
      TURN,
      refused.deps,
    );
    expect(answer.status).toBe("error");
    expect(answer.error).toContain("is used only when picked");
    expect(refused.deps.spawn).not.toHaveBeenCalled();
  });
});

describe("the model named for a harness, through the one gate", () => {
  const choose = (raw = "anthropic/claude-opus-4-6") => chooseHarnessStartModel({ raw, sessionKey: MANAGER, cfg: {} });

  it("takes one outside routing when the operator's recorded words name it, or spends their yes to one pin", async () => {
    gate.routable = false;
    gate.outcome = "told";
    expect(await choose()).toEqual({ ok: true, model: "anthropic/claude-opus-4-6", grantSpent: false });

    gate.outcome = "ask";
    gate.grant = true;
    expect(await choose()).toEqual({ ok: true, model: "anthropic/claude-opus-4-6", grantSpent: true });
    // One yes is one start: the second asks again.
    expect((await choose()).ok).toBe(false);
  });

  it("gives the yes back when the start it was spent on fails", async () => {
    gate.routable = false;
    gate.outcome = "ask";
    gate.grant = true;
    const { deps } = setup({ spawn: vi.fn(async () => ({ status: "error" as const, error: "acpx is not installed" })) });
    await startHarnessTeammate({ ...START, model: "anthropic/claude-opus-4-6" }, TURN, deps);
    expect(gate.regranted).toEqual(["anthropic/claude-opus-4-6"]);
  });

  it("refuses one outside routing with the way to ask when nothing allows it", async () => {
    gate.routable = false;
    gate.outcome = "ask";
    const chosen = await choose();
    expect(chosen.ok).toBe(false);
    expect(chosen.ok ? "" : chosen.error).toContain("models(action=ask_pin");
  });
});
