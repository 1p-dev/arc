import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import { resolveTurnOrigin } from "../../sessions/message-origin.js";
import { __testing as turnChainTesting, recordTeamChatStart } from "../../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import type { SpawnAcpContext, SpawnAcpParams } from "../acp-spawn.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import type { HarnessChatModels } from "../harness-chat-model/chat-models.js";
import { harnessTargetRefusal } from "../harness-permissions/index.js";
import { startHarnessTeammate, type StartHarnessDeps } from "./start-harness.js";

// The stores the pin writer's check reads, stood in for: the one rule's verdict, the switch and the operator's yes.
const gate = vi.hoisted(() => ({ routable: true, agentsMayAsk: true, grant: false }));
vi.mock("../routing/chat-row-routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/chat-row-routability.js")>()),
  readChatRowJudge: () => () => ({ routable: gate.routable, level: "model" }),
}));
vi.mock("../routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/store.js")>()),
  readAgentsMayAskOutsideRouting: () => gate.agentsMayAsk,
  hasModelPinGrant: () => gate.grant,
  redeemModelPinGrant: () => {
    const had = gate.grant;
    gate.grant = false;
    return had;
  },
}));

// The machines list, stood in for: one computer paired through Sidekick.
vi.mock("../../machines/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../machines/store.js")>()),
  readMachine: (name: string) =>
    name === "runner-host" ? { name, kind: "sidekick", nodeId: "node-7", setup: [], notes: "" } : undefined,
}));

const MANAGER = "agent:main:subagent:manager";
const OPUS = "anthropic/claude-opus-4-6";
const OTHER = "anthropic/model-other";

/** What the agent's new chat may use: its models, and the levels each takes there. */
const MODELS: HarnessChatModels = {
  agentId: "claude",
  harness: "claude",
  models: [OPUS, OTHER],
  source: "arc",
  agentDefault: OPUS,
  efforts: { [OPUS]: ["low", "medium", "high", "max"], [OTHER]: ["low"] },
  effortLevels: ["low", "medium", "high", "max"],
};
const HARNESS_KEY = "agent:claude:acp:0001";

/** A manager leading team-ui, with its harness start's effects recorded. */
function setup(overrides: Partial<StartHarnessDeps> = {}) {
  const rows: Record<string, ArcTeamFields> = {
    [MANAGER]: {
      role: "manager",
      arcTeam: "team-arc",
      arcTeamsLed: ["team-ui"],
      spawnedBy: "agent:main:main",
    },
  };
  const written: Array<Record<string, unknown>> = [];
  const spawned: Array<{ params: SpawnAcpParams; ctx: SpawnAcpContext }> = [];
  const deps: StartHarnessDeps = {
    spawn: vi.fn(async (params: SpawnAcpParams, ctx: SpawnAcpContext) => {
      spawned.push({ params, ctx });
      await ctx.afterCreate?.(HARNESS_KEY);
      return { status: "accepted" as const, childSessionKey: HARNESS_KEY, runId: "run-1" };
    }),
    drives: () => true,
    mayStartHarness: async () => true,
    // The teammate start's own wrapper; it is tested where it lives. Here it only runs the start.
    startOutsideRouting: async (_input, _options, start) => ({ result: await start() }),
    models: vi.fn(async () => MODELS),
    arcTeams: {
      read: (key) => rows[key],
      write: async (params) => {
        written.push(params);
        return true;
      },
    },
    ...overrides,
  };
  return { deps, written, spawned };
}

/** A start of the seeded `claude` harness agent, in a worktree it made in its home. */
const START = {
  action: "start",
  agentId: "claude",
  folder: "worktrees/parser",
  label: "ui-parser",
  title: "Parser rewrite",
  message: "Read /work/arc/teams/team-ui/tasks/parser.md first, then do it.",
};

let scratch = "";
let savedHome: string | undefined;

beforeEach(async () => {
  gate.routable = true;
  gate.agentsMayAsk = true;
  gate.grant = false;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-start-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  closePlayerOneDb();
  await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
  await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
});

afterEach(() => {
  closePlayerOneDb();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  turnChainTesting.reset();
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** The options a manager's turn hands the tool. */
const TURN = { agentSessionKey: MANAGER, runId: "run-0", config: {} };

describe("teammate start of a harness agent: keys", () => {
  const KEY = { itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "deploy token" };

  it("records the keys on the new session, reports each variable and never a value", async () => {
    const written: Array<{ sessionKey: string; keys: unknown }> = [];
    const resolve = vi.fn(async () => ({ ok: true as const, keys: [KEY] }));
    const record = vi.fn(async () => {});
    const { deps } = setup({
      harnessKeys: {
        resolve,
        write: async (params) => {
          written.push(params);
          return true;
        },
        record,
      },
    });

    const answer = await startHarnessTeammate({ ...START, keys: ["vault:{item-1}"] }, TURN, deps);

    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ keys: ["vault:{item-1}"], harness: "claude", starterKey: MANAGER }),
    );
    expect(written).toEqual([{ sessionKey: HARNESS_KEY, keys: [KEY] }]);
    // The audit row of the start carries the folder it starts in, after the session exists.
    expect(record).toHaveBeenCalledWith({
      keys: [KEY],
      harness: "claude",
      cwd: path.join(playerOneWorkspaceDir("claude"), START.folder),
      starterKey: MANAGER,
    });
    expect(answer).toMatchObject({
      status: "accepted",
      keys: [{ item: "vault:{item-1}", env: "P1_KEY_FILE_DEPLOY_TOKEN" }],
    });
    expect(answer).not.toHaveProperty("keysNote");
  });

  it("stops claiming P1_KEY_FILE_* for own-process harnesses on a paired computer, and says the path arrives in the prompt header and changes on reclaim", async () => {
    const KEY2 = { itemId: "item-2", env: "P1_KEY_FILE_DOCS_TOKEN", label: "docs token" };
    await setAgentHarness({ ...defaultAgentHarnessRow("agy-win", "antigravity"), machine: "runner-host" });
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "codex"), machine: "runner-host" });
    const resolve = vi.fn(async () => ({ ok: true as const, keys: [KEY] }));
    const allowAgentUse = {
      readFacts: async () => ({
        kind: "fixed" as const,
        accountWords: "Antigravity account",
        computer: "runner-host",
        allowed: true,
      }),
    };
    const { deps } = setup({
      harnessKeys: { resolve, write: async () => true, record: async () => {} },
      agentUse: allowAgentUse,
    });

    for (const agentId of ["agy-win", "robin"] as const) {
      const answer = await startHarnessTeammate(
        { action: "start", agentId, title: "Keyed paired run", message: "Use the key.", keys: ["vault:{item-1}"] },
        TURN,
        deps,
      );
      expect(answer).toMatchObject({
        status: "accepted",
        machine: "runner-host",
        keys: [{ item: "vault:{item-1}", label: "deploy token", delivery: "prompt-header" }],
      });
      expect(JSON.stringify(answer)).not.toContain("P1_KEY_FILE_");
      expect((answer.keys as Array<Record<string, unknown>>)[0]).not.toHaveProperty("env");
      expect(String(answer.keysNote)).toContain("prompt header");
      expect(String(answer.keysNote)).toContain("Arc: your key files on this computer");
      expect(String(answer.keysNote)).toContain("reclaimed");
    }

    // When the paired computer advertises sidekick.process:open-keys, own-process harnesses report { item, env }
    // with no keysNote, matching the environment-variable contract.
    const { deps: openKeysDeps } = setup({
      harnessKeys: { resolve, write: async () => true, record: async () => {} },
      agentUse: allowAgentUse,
      computerSupportsOpenKeys: (nodeId) => nodeId === "node-7",
    });
    for (const agentId of ["agy-win", "robin"] as const) {
      const answer = await startHarnessTeammate(
        {
          action: "start",
          agentId,
          title: "Keyed paired open-keys",
          message: "Use the key.",
          keys: ["vault:{item-1}"],
        },
        TURN,
        openKeysDeps,
      );
      expect(answer).toMatchObject({
        status: "accepted",
        machine: "runner-host",
        keys: [{ item: "vault:{item-1}", env: "P1_KEY_FILE_DEPLOY_TOKEN" }],
      });
      expect(answer).not.toHaveProperty("keysNote");
    }

    // Multiple keys use plural wording and still omit P1_KEY_FILE_* env claims.
    const resolveTwo = vi.fn(async () => ({ ok: true as const, keys: [KEY, KEY2] }));
    const { deps: depsTwo } = setup({
      harnessKeys: { resolve: resolveTwo, write: async () => true, record: async () => {} },
      agentUse: allowAgentUse,
    });
    const twoAnswer = await startHarnessTeammate(
      {
        action: "start",
        agentId: "agy-win",
        title: "Two keyed paired run",
        message: "Use both keys.",
        keys: ["vault:{item-1}", "vault:{item-2}"],
      },
      TURN,
      depsTwo,
    );
    expect(twoAnswer).toMatchObject({
      status: "accepted",
      keys: [
        { item: "vault:{item-1}", label: "deploy token", delivery: "prompt-header" },
        { item: "vault:{item-2}", label: "docs token", delivery: "prompt-header" },
      ],
    });
    expect(JSON.stringify(twoAnswer)).not.toContain("P1_KEY_FILE_");
    expect(String(twoAnswer.keysNote)).toContain("these keys");
  });

  it("keeps P1_KEY_FILE_* for Claude Code on a paired computer and for own-process harnesses on the gateway host", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("claude-pc", "claude"), machine: "runner-host" });
    const resolve = vi.fn(async () => ({ ok: true as const, keys: [KEY] }));
    const { deps } = setup({ harnessKeys: { resolve, write: async () => true, record: async () => {} } });

    const claudePaired = await startHarnessTeammate(
      { action: "start", agentId: "claude-pc", title: "Claude paired", message: "Use key.", keys: ["vault:{item-1}"] },
      TURN,
      deps,
    );
    expect(claudePaired).toMatchObject({
      status: "accepted",
      machine: "runner-host",
      keys: [{ item: "vault:{item-1}", env: "P1_KEY_FILE_DEPLOY_TOKEN" }],
    });
    expect(claudePaired).not.toHaveProperty("keysNote");

    // robin defaults to codex on the gateway host (machine: null).
    const codexLocal = await startHarnessTeammate(
      { action: "start", agentId: "robin", title: "Codex local", message: "Use key.", keys: ["vault:{item-1}"] },
      TURN,
      deps,
    );
    expect(codexLocal).toMatchObject({
      status: "accepted",
      keys: [{ item: "vault:{item-1}", env: "P1_KEY_FILE_DEPLOY_TOKEN" }],
    });
    expect(codexLocal).not.toHaveProperty("keysNote");
  });

  it("starts nothing when a key is not granted to the harness", async () => {
    const { deps, spawned } = setup({
      harnessKeys: {
        resolve: async () => ({
          ok: false as const,
          error: "item-1 is not granted. Nothing was started.",
        }),
        write: async () => true,
      },
    });

    const answer = await startHarnessTeammate({ ...START, keys: ["vault:{item-1}"] }, TURN, deps);

    expect(answer).toMatchObject({
      status: "error",
      error: "item-1 is not granted. Nothing was started.",
    });
    expect(spawned).toEqual([]);
  });

  it("writes no record, and reports no keys, for a start without any", async () => {
    const write = vi.fn(async () => true);
    const { deps } = setup({
      harnessKeys: { resolve: async () => ({ ok: true as const, keys: [] }), write },
    });

    const answer = await startHarnessTeammate(START, TURN, deps);

    expect(write).not.toHaveBeenCalled();
    expect(answer).not.toHaveProperty("keys");
  });

  it("unwinds the start when the keys cannot be recorded", async () => {
    const { deps } = setup({
      harnessKeys: {
        resolve: async () => ({ ok: true as const, keys: [KEY] }),
        write: async () => false,
      },
      spawn: vi.fn(async (_params, ctx) => {
        await ctx.afterCreate?.(HARNESS_KEY);
        return { status: "accepted" as const, childSessionKey: HARNESS_KEY, runId: "r" };
      }),
    });

    await expect(startHarnessTeammate({ ...START, keys: ["vault:{item-1}"] }, TURN, deps)).rejects.toThrow(
      /keys could not be recorded/u,
    );
  });
});

describe("teammate start of a harness agent", () => {
  it("starts the harness agent as a worker in the manager's team, in its folder, with its directive", async () => {
    const { deps, written, spawned } = setup();

    const answer = await startHarnessTeammate(START, TURN, deps);

    expect(answer).toMatchObject({
      status: "accepted",
      sessionKey: HARNESS_KEY,
      agentId: "claude",
      harness: "claude",
      label: "ui-parser",
      arcDivision: "team-ui",
      role: "worker",
    });
    expect(spawned[0]?.params).toMatchObject({
      agentId: "claude",
      cwd: START.folder,
      task: START.message,
      label: "ui-parser",
      title: "Parser rewrite",
    });
    expect(spawned[0]?.ctx.agentSessionKey).toBe(MANAGER);
    expect(written).toEqual([{ sessionKey: HARNESS_KEY, team: "team-ui", role: "worker" }]);
  });

  it("refuses what only Player One's own agents take and a manager's role", async () => {
    for (const [extra, says] of [
      [{ skills: ["coding-best-practices"] }, "skills does not go with a harness agent"],
      [{ tools: ["exec"] }, "tools does not go with a harness agent"],
      [{ auto: true }, "auto does not go with a harness agent"],
      [{ pinnedFiles: ["brief.md"] }, "pinnedFiles does not go with a harness agent"],
      [{ role: "manager" }, "A harness is a worker"],
      // A new division is led by the session started for it, which a harness cannot be.
      [{ arcDivision: "team-new1" }, "which a harness cannot be"],
      [{ arcDivision: "team-new1", role: "worker" }, "a division is led by the session started for it"],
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
    const outside = setup({ drives: () => false });
    expect(await startHarnessTeammate(START, TURN, outside.deps)).toMatchObject({
      status: "forbidden",
    });
    expect(outside.deps.spawn).not.toHaveBeenCalled();

    const mayNot = setup({ mayStartHarness: async () => false });
    expect(await startHarnessTeammate(START, TURN, mayNot.deps)).toMatchObject({
      status: "forbidden",
    });
    expect(mayNot.deps.spawn).not.toHaveBeenCalled();
  });

  it("passes a spawn's refusal back, and records no team place for it", async () => {
    const { deps } = setup({
      spawn: vi.fn(async () => ({
        status: "forbidden" as const,
        error: "ACP is disabled by policy.",
      })),
    });
    expect(await startHarnessTeammate(START, TURN, deps)).toEqual({
      status: "forbidden",
      error: "ACP is disabled by policy.",
    });
  });

  // A-1125-48: a computer the harness cannot run on is refused at the spawn's ensure, which removes the session it made:
  // the start's own answer carries the sentence and no session key, never "accepted".
  it("answers a computer's refusal with its sentence and no session key, even when the spawn named one", async () => {
    const refusal =
      "robin may change only its folder, and Claude Code has no sandbox on Sam's server that could hold it to its folder, so it was not started there.";
    const { deps } = setup({
      spawn: vi.fn(async () => ({
        status: "error" as const,
        error: refusal,
        childSessionKey: "agent:robin:acp:gone",
      })),
    });
    const answer = await startHarnessTeammate(START, TURN, deps);
    expect(answer).toEqual({ status: "error", error: refusal });
    expect(answer).not.toHaveProperty("sessionKey");
  });

  it("runs the harness on a model the one rule lets run, and starts nothing on one the operator has not allowed", async () => {
    const allowed = setup();
    await startHarnessTeammate({ ...START, model: "anthropic/claude-opus-4-6" }, TURN, allowed.deps);
    expect(allowed.spawned[0]?.params.model).toBe("anthropic/claude-opus-4-6");

    gate.routable = false;
    gate.agentsMayAsk = false;
    const refused = setup();
    const answer = await startHarnessTeammate({ ...START, model: "anthropic/claude-opus-4-6" }, TURN, refused.deps);
    expect(answer.status).toBe("error");
    expect(answer.error).toContain("is used only when picked");
    expect(refused.deps.spawn).not.toHaveBeenCalled();
  });

  it("starts through the teammate start's model gate, and carries its billing warning", async () => {
    const { deps } = setup({
      startOutsideRouting: async (input, _options, start) => {
        expect(input).toEqual({ action: "start", model: "anthropic/claude-opus-4-6" });
        return { result: await start(), warning: "may bill per use" };
      },
    });
    expect(await startHarnessTeammate({ ...START, model: "anthropic/claude-opus-4-6" }, TURN, deps)).toMatchObject({
      status: "accepted",
      warning: expect.stringContaining("may bill per use"),
    });
  });
});

describe("a harness start on the teammate chain (security review of lane J, M2)", () => {
  it("refuses a harness start once the starter reaches the start limit, and starts nothing", async () => {
    const { deps, spawned } = setup();
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatStart(MANAGER, `agent:claude:acp:prior-${i}`);
    }
    const answer = await startHarnessTeammate(START, TURN, deps);
    expect(answer).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      hopsRemaining: 0,
      error: expect.stringMatching(/30 minutes.*existing sessions/),
    });
    expect(spawned).toHaveLength(0);
  });

  it("does not count a failed harness start toward the start limit", async () => {
    const { deps } = setup({
      spawn: async () => ({ status: "error", error: "computer offline" }),
    });
    const failed = await startHarnessTeammate(START, TURN, deps);
    expect(failed.status).toBe("error");
    expect(turnChainTesting.startCount(MANAGER)).toBe(0);
  });

  it("canonicalizes starter session aliases so harness starts share the same counter as canonical keys", async () => {
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatStart("agent:main:main", `agent:claude:acp:canon-${i}`);
    }
    const { deps, spawned } = setup();
    const answer = await startHarnessTeammate(START, { ...TURN, agentSessionKey: "main" }, deps);
    expect(answer).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      hopsRemaining: 0,
    });
    expect(spawned).toHaveLength(0);
  });

  it("starts the harness one hop on from its starting turn's chain, or on a new chain from an independent turn", async () => {
    const { deps, spawned } = setup();
    await startHarnessTeammate(START, { ...TURN, teamChatChain: { id: "c1", hop: 7 } }, deps);
    expect(spawned[0]?.ctx.teamChatChain).toEqual({ id: "c1", hop: 8 });

    const fresh = setup();
    await startHarnessTeammate(START, TURN, fresh.deps);
    expect(fresh.spawned[0]?.ctx.teamChatChain).toMatchObject({ hop: 1 });
  });

  it("leaves a turn an UNSTAMPED harness report woke unable to message that harness back", async () => {
    // A report with no origin wakes an outside turn, and an outside turn messages no harness. A report stamped with an
    // inside origin wakes an inside turn, which may (T-inside-rule): that loop is bounded by the agents, not this rule.
    for (const fromAnotherSession of [false, true]) {
      const origin = resolveTurnOrigin({
        fromAnotherSession,
        systemEntry: false,
        entry: { provenanceKind: "remote_peer" },
      });
      expect(
        await harnessTargetRefusal({
          cfg: {},
          targetSessionKey: HARNESS_KEY,
          sender: { sessionKey: MANAGER, sandboxed: false, origin },
        }),
      ).toContain("may not message a coding harness");
    }
  });
});

// A harness's model is a pin on it, allowed as the pin writer allows an agent's pin, and checked with its effort
// against the agent's own list, as a change of its chats' is (Frank, 22 Nov 2026: "harnesses too from our agents").
describe("the model and effort a harness is started on", () => {
  it("spends the operator's yes to a model outside routing, once", async () => {
    gate.routable = false;
    gate.grant = true;
    const first = setup();
    expect(await startHarnessTeammate({ ...START, model: OPUS }, TURN, first.deps)).toMatchObject({
      status: "accepted",
      model: OPUS,
    });
    // One yes is one start: the second asks again, and starts nothing.
    const second = setup();
    const answer = await startHarnessTeammate({ ...START, model: OPUS }, TURN, second.deps);
    expect(answer.error).toContain("models(action=ask_pin");
    expect(second.deps.spawn).not.toHaveBeenCalled();
  });

  // The security review of lane I, M-1, the reviewer's sequence: a harness agent's default is a model the operator
  // keeps out of automatic use, and a start names no model. The start is held to the rule for the model it will run.
  it("refuses a start that names no model when its agent's default is kept out of automatic use, and spends a yes once", async () => {
    gate.routable = false;
    const plain = setup();
    const refused = await startHarnessTeammate(START, TURN, plain.deps);
    expect(refused).toMatchObject({ status: "error" });
    expect(refused.error).toContain("models(action=ask_pin");
    expect(refused.error).toContain("Nothing was started.");
    expect(plain.deps.spawn).not.toHaveBeenCalled();

    gate.grant = true;
    const granted = setup();
    expect(await startHarnessTeammate(START, TURN, granted.deps)).toMatchObject({
      status: "accepted",
    });
    // One yes is one start.
    const again = setup();
    expect((await startHarnessTeammate(START, TURN, again.deps)).error).toContain("models(action=ask_pin");
    expect(again.deps.spawn).not.toHaveBeenCalled();
  });

  // The ruling of 22 Nov 2026: a default the operator set himself is his standing yes for starts of that agent; one an
  // agent set had its yes spent once, at setting, and needs a fresh one for each start.
  it("starts on a kept-out default the operator set without a fresh yes, and asks one for a default an agent set", async () => {
    gate.routable = false;
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude", "claude"),
      model: OPUS,
      modelSetBy: "operator",
    });
    const byOperator = setup();
    expect(await startHarnessTeammate(START, TURN, byOperator.deps)).toMatchObject({
      status: "accepted",
    });

    await setAgentHarness({
      ...defaultAgentHarnessRow("claude", "claude"),
      model: OPUS,
      modelSetBy: "agent",
    });
    const byAgent = setup();
    expect((await startHarnessTeammate(START, TURN, byAgent.deps)).error).toContain("models(action=ask_pin");
    expect(byAgent.deps.spawn).not.toHaveBeenCalled();
    // A model the start names is asked about whoever set the default.
    const named = setup();
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude", "claude"),
      model: OPUS,
      modelSetBy: "operator",
    });
    expect((await startHarnessTeammate({ ...START, model: OTHER }, TURN, named.deps)).error).toContain(
      "models(action=ask_pin",
    );
  });

  it("lands a named model and effort on the first session", async () => {
    const { deps, spawned } = setup();
    expect(await startHarnessTeammate({ ...START, model: OPUS, effort: "max" }, TURN, deps)).toMatchObject({
      status: "accepted",
      model: OPUS,
      effort: "max",
    });
    expect(spawned[0]?.params).toMatchObject({ model: OPUS, effort: "max" });
  });

  // Hostile: a level the model does not take, or a model outside the agent's list, starts nothing.
  it("refuses a level the model does not take, naming the levels it does, and starts nothing", async () => {
    const { deps } = setup();
    const answer = await startHarnessTeammate({ ...START, model: OTHER, effort: "max" }, TURN, deps);
    expect(answer).toMatchObject({ status: "error" });
    expect(answer.error).toContain("not one of the levels");
    expect(answer.error).toContain("Nothing was started.");
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("refuses a model outside the agent's list, and starts nothing", async () => {
    const { deps } = setup();
    const answer = await startHarnessTeammate({ ...START, model: "anthropic/model-elsewhere" }, TURN, deps);
    expect(answer.error).toContain("is not one of the models");
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("starts on the agent's default effort where its model takes it, and on the harness's own where it does not", async () => {
    const { deps, spawned } = setup({
      models: vi.fn(async () => ({ ...MODELS, agentDefaultEffort: "high" })),
    });
    await setAgentHarness({ ...defaultAgentHarnessRow("claude", "claude"), effort: "high" });
    await startHarnessTeammate(START, TURN, deps);
    expect(spawned[0]?.params.effort).toBe("high");
    expect(spawned[0]?.params.effortFromAgentDefault).toBe(true);
    await startHarnessTeammate({ ...START, label: "ui-parser-2", model: OTHER }, TURN, deps);
    expect(spawned[1]?.params.model).toBe(OTHER);
    expect(spawned[1]?.params.effort).toBeUndefined();
    expect(spawned[1]?.params.effortFromAgentDefault).toBeUndefined();
  });
});

// Plan `harness-agents`, decision 2: a harness agent is started by naming it,
// its harness configured on the agent; every gate of a harness start holds.
describe("teammate start naming a harness agent", () => {
  const AGENT_START = {
    action: "start",
    agentId: "robin",
    title: "Parser rewrite",
    message: "Do the parser.",
  };

  it("starts the agent by its id, on its own harness, in its home or a folder inside it", async () => {
    const { deps, spawned } = setup();
    const answer = await startHarnessTeammate(AGENT_START, TURN, deps);
    expect(answer).toMatchObject({ status: "accepted", agentId: "robin", harness: "codex" });
    expect(spawned[0]?.params).toMatchObject({ agentId: "robin" });
    expect(spawned[0]?.params.cwd).toBeUndefined();

    await startHarnessTeammate({ ...AGENT_START, folder: "repos/site" }, TURN, deps);
    expect(spawned[1]?.params).toMatchObject({ agentId: "robin", cwd: "repos/site" });
  });

  // A manager whose roster does not list the agent reads where to make its worktree from the answer.
  it("answers with its home and the folder it started in, both absolute", async () => {
    const { deps } = setup();
    const home = playerOneWorkspaceDir("robin");
    expect(await startHarnessTeammate(AGENT_START, TURN, deps)).toMatchObject({
      home,
      folder: home,
    });
    expect(await startHarnessTeammate({ ...AGENT_START, folder: "repos/site" }, TURN, deps)).toMatchObject({
      home,
      folder: path.join(home, "repos/site"),
    });
  });

  it("names the paired computer an agent runs on, and no path of this installation's", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "codex"), machine: "runner-host" });
    const { deps } = setup();
    const answer = await startHarnessTeammate(AGENT_START, TURN, deps);
    expect(answer).toMatchObject({ status: "accepted", agentId: "robin", machine: "runner-host" });
    expect(answer).not.toHaveProperty("home");
    expect(answer).not.toHaveProperty("folder");
  });

  // Lane D: a harness agent is its own Vault recipient, by its id.
  it("resolves the keys it is started with for the agent itself, not its harness", async () => {
    const resolve = vi.fn(async () => ({ ok: true as const, keys: [] }));
    const { deps } = setup({ harnessKeys: { resolve, write: async () => true } });
    await startHarnessTeammate({ ...AGENT_START, keys: ["vault:{item-1}"] }, TURN, deps);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ harness: "robin" }));
  });

  it("refuses a folder out of the agent's home, and starts nothing", async () => {
    const { deps, spawned } = setup();
    for (const folder of ["../kit", "/etc", path.join(path.dirname(playerOneWorkspaceDir("robin")), "kit")]) {
      expect(await startHarnessTeammate({ ...AGENT_START, folder }, TURN, deps)).toMatchObject({
        status: "error",
        error: expect.stringContaining("inside the agent's home"),
      });
    }
    expect(spawned).toEqual([]);
  });

  // Hostile: a turn that a contact, a hook, a job or another instance started.
  it("starts nothing from a turn that is not from inside this installation", async () => {
    const { deps, spawned } = setup({ drives: () => false });
    expect(await startHarnessTeammate(AGENT_START, TURN, deps)).toMatchObject({
      status: "forbidden",
    });
    expect(spawned).toEqual([]);
  });

  it("starts nothing for a session whose tools do not include coding harnesses", async () => {
    const { deps, spawned } = setup({ mayStartHarness: async () => false });
    expect(await startHarnessTeammate(AGENT_START, TURN, deps)).toMatchObject({
      status: "forbidden",
    });
    expect(spawned).toEqual([]);
  });

  it("keeps the refusals of what a harness cannot take", async () => {
    const { deps, spawned } = setup();
    expect(await startHarnessTeammate({ ...AGENT_START, skills: ["x"] }, TURN, deps)).toMatchObject({
      status: "error",
      error: expect.stringContaining("skills does not go with a harness agent"),
    });
    expect(spawned).toEqual([]);
  });

  it("refuses an agent that runs on no harness", async () => {
    const { deps, spawned } = setup();
    expect(await startHarnessTeammate({ ...AGENT_START, agentId: "scout" }, TURN, deps)).toMatchObject({
      status: "error",
      error: expect.stringContaining("runs on no coding harness"),
    });
    expect(spawned).toEqual([]);
  });
});

// A start's first task carries the starting turn's scheduled jobs and its delivery judges them, so a start that
// delivery would refuse is refused at the start (23 Nov 2026: a start of Hawk from a timer's turn).
describe("a teammate start from a scheduled job's turn", () => {
  const scheduled = (mayStart: boolean) => ({
    readJob: vi.fn(async () => undefined),
    makerIsOwnAgent: vi.fn(() => mayStart),
    isSessionSandboxed: vi.fn(async () => false),
  });
  const fromTimer = (makers?: Record<string, { makerSessionKey: string; timer: true }>) => ({
    agentSessionKey: MANAGER,
    config: {},
    operatorDeviceTurn: {
      sessionKey: MANAGER,
      origin: {
        origin: "operator" as const,
        passedOn: false,
        scheduledJobs: ["timer-1"],
        ...(makers ? { scheduledJobMakers: makers } : {}),
      },
    },
  });

  it("is refused, and nothing is spawned, when the timer is gone and carries no maker stamp", async () => {
    const { deps } = setup({ scheduled: scheduled(true) });
    const answer = await startHarnessTeammate(START, fromTimer(), deps);
    expect(answer).toMatchObject({ status: "forbidden" });
    expect(answer.error).toContain("could not be found to say who made it");
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("is refused when the timer's maker is not one of this installation's own trusted agents", async () => {
    const { deps } = setup({ scheduled: scheduled(false) });
    const answer = await startHarnessTeammate(
      START,
      fromTimer({ "timer-1": { makerSessionKey: "agent:helper:main", timer: true } }),
      deps,
    );
    expect(answer.error).toContain("is not one of this installation's own trusted agents");
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("goes ahead when a timer set in the operator's turn was made by one of this installation's own agents", async () => {
    const { deps } = setup({ scheduled: scheduled(true) });
    const answer = await startHarnessTeammate(
      START,
      fromTimer({ "timer-1": { makerSessionKey: MANAGER, timer: true } }),
      deps,
    );
    expect(answer).toMatchObject({ status: "accepted" });
  });
});

describe("teammate start of a harness agent: project", () => {
  const TESTING = "proj-testing";
  const projectDeps = (members: Record<string, string[]>) => ({
    resolveProject: (value: string) => {
      if (value === TESTING || value.toLowerCase() === "harness testing") {
        return TESTING;
      }
      throw new Error("project_not_found");
    },
    projectName: (id: string) => (id === TESTING ? "Harness Testing" : "Player One"),
    memberAgents: (id: string) => new Set(members[id] ?? []),
    sessionProject: () => "proj-home",
  });

  it("files the harness chat under the project it names, and keeps the starter as its lead", async () => {
    const { deps, spawned } = setup({
      startProject: projectDeps({ [TESTING]: ["main", "claude"] }),
    });

    const answer = await startHarnessTeammate(
      { ...START, project: "Harness Testing" },
      { ...TURN, agentSessionKey: "agent:main:main" },
      deps,
    );

    expect(answer).toMatchObject({ status: "accepted" });
    expect(spawned).toHaveLength(1);
    expect(spawned[0].params).toMatchObject({ agentId: "claude", projectId: TESTING });
    expect(spawned[0].ctx.agentSessionKey).toBe("agent:main:main");
  });

  it("without a project, hands the spawn none, so it inherits the starter's", async () => {
    const { deps, spawned } = setup();

    await startHarnessTeammate(START, TURN, deps);

    expect(spawned[0].params).not.toHaveProperty("projectId");
  });

  it("refuses a project the harness agent is not in, before anything is spawned", async () => {
    const { deps, spawned } = setup({ startProject: projectDeps({ [TESTING]: ["main"] }) });

    const answer = await startHarnessTeammate(
      { ...START, project: TESTING },
      { ...TURN, agentSessionKey: "agent:main:main" },
      deps,
    );

    expect(answer).toMatchObject({ status: "forbidden" });
    expect(String(answer.error)).toMatch(/claude/);
    expect(spawned).toHaveLength(0);
  });

  it("refuses a project the starter's own agent is not linked to, before anything is spawned", async () => {
    const { deps, spawned } = setup({ startProject: projectDeps({ [TESTING]: ["claude"] }) });

    const answer = await startHarnessTeammate({ ...START, project: TESTING }, TURN, deps);

    expect(answer).toMatchObject({ status: "forbidden" });
    expect(String(answer.error)).toMatch(/not linked/);
    expect(spawned).toHaveLength(0);
  });

  it("checks and records the harness's keys in the project it is filed under, and the starter's when none is named", async () => {
    const resolve = vi.fn(async (_params: Record<string, unknown>) => ({
      ok: true as const,
      keys: [{ itemId: "item-1", env: "P1_KEY_FILE_X", label: "x" }],
    }));
    const record = vi.fn(async (_params: Record<string, unknown>) => {});
    const { deps } = setup({
      harnessKeys: { resolve, write: async () => true, record },
      startProject: projectDeps({ [TESTING]: ["main", "claude"] }),
    });

    await startHarnessTeammate(
      { ...START, project: TESTING, keys: ["vault:{item-1}"] },
      { ...TURN, agentSessionKey: "agent:main:main" },
      deps,
    );
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ projectId: TESTING }));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ projectId: TESTING }));

    resolve.mockClear();
    record.mockClear();
    await startHarnessTeammate({ ...START, keys: ["vault:{item-1}"] }, TURN, deps);
    expect(resolve.mock.calls[0]?.[0]).not.toHaveProperty("projectId");
    expect(record.mock.calls[0]?.[0]).not.toHaveProperty("projectId");
  });

  it("starts nothing when the keys are refused in the named project", async () => {
    const resolve = vi.fn(async (_params: Record<string, unknown>) => ({
      ok: false as const,
      error: "x is not granted to the claude harness in project Harness Testing. Nothing was started.",
    }));
    const { deps, spawned } = setup({
      harnessKeys: { resolve, write: async () => true },
      startProject: projectDeps({ [TESTING]: ["main", "claude"] }),
    });

    const answer = await startHarnessTeammate(
      { ...START, project: TESTING, keys: ["vault:{item-1}"] },
      { ...TURN, agentSessionKey: "agent:main:main" },
      deps,
    );

    expect(answer).toMatchObject({ status: "error" });
    expect(spawned).toHaveLength(0);
  });

  it("leaves the harness start rules where they were: a starter the rules refuse starts nothing in any project", async () => {
    const resolveProject = vi.fn(() => TESTING);
    const { deps, spawned } = setup({
      mayStartHarness: async () => false,
      startProject: { ...projectDeps({ [TESTING]: ["main", "claude"] }), resolveProject },
    });

    const answer = await startHarnessTeammate(
      { ...START, project: TESTING },
      { ...TURN, agentSessionKey: "agent:main:main" },
      deps,
    );

    expect(answer.status).not.toBe("accepted");
    expect(resolveProject).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });

  it("resolves the start project once and passes it with the starter session to the early agent-use check", async () => {
    const readFacts = vi.fn(async () => ({ kind: "pooled" as const, harness: "Claude Code", anyAllowed: true }));
    const resolveProject = vi.fn((value: string) => {
      if (value === TESTING || value.toLowerCase() === "harness testing") {
        return TESTING;
      }
      throw new Error("project_not_found");
    });
    const sessionProject = vi.fn(() => "proj-home");
    const { deps, spawned } = setup({
      startProject: {
        ...projectDeps({ [TESTING]: ["main", "claude"] }),
        resolveProject,
        sessionProject,
      },
      agentUse: { readFacts },
    });

    const explicitAnswer = await startHarnessTeammate(
      { ...START, project: "Harness Testing" },
      { ...TURN, agentSessionKey: "agent:main:main" },
      deps,
    );
    expect(explicitAnswer).toMatchObject({ status: "accepted" });
    expect(resolveProject).toHaveBeenCalledTimes(1);
    expect(readFacts).toHaveBeenCalledWith("claude", {
      starterSessionKey: "agent:main:main",
      projectId: TESTING,
    });
    expect(spawned[0].params).toMatchObject({ projectId: TESTING });

    // Without an explicit project, passes only starterSessionKey so the scope reader resolves the starter's project,
    // and leaves spawn projectId unset.
    readFacts.mockClear();
    resolveProject.mockClear();
    const implicitAnswer = await startHarnessTeammate(START, TURN, deps);
    expect(implicitAnswer).toMatchObject({ status: "accepted" });
    expect(resolveProject).not.toHaveBeenCalled();
    expect(readFacts).toHaveBeenCalledWith("claude", {
      starterSessionKey: MANAGER,
    });
    expect(spawned[1].params).not.toHaveProperty("projectId");
  });
});

describe("teammate start of a harness agent: pairWith (T-7425d2168ca9)", () => {
  const AUTHOR = "agent:arc-coder:acp:author-1";

  it("validates pairWith, writes pairedWith in afterCreate, and returns pairedWith", async () => {
    const pairsWritten: Array<{ sessionKey: string; partnerSessionKey: string; pairedBy: string }> = [];
    const { deps, spawned } = setup({
      pairWith: {
        resolve: {
          resolveNamed: (_caller, named) =>
            named === "author-pr-1" ? { ok: true, key: AUTHOR } : { ok: false, status: "error", error: "not found" },
          readEntry: (key) =>
            key === AUTHOR
              ? {
                  canonicalKey: AUTHOR,
                  entry: {
                    sessionId: "s-author",
                    updatedAt: 1,
                    spawnedBy: MANAGER,
                    label: "author-pr-1",
                  },
                }
              : { canonicalKey: key, entry: undefined },
          isAncestor: (ancestor, target) => ancestor === MANAGER && target === AUTHOR,
          isHalted: () => false,
          isTrashed: () => false,
        },
        write: async (params) => {
          pairsWritten.push(params);
          return true;
        },
      },
    });

    const answer = await startHarnessTeammate({ ...START, pairWith: "author-pr-1" }, TURN, deps);
    expect(answer).toMatchObject({
      status: "accepted",
      sessionKey: HARNESS_KEY,
      pairedWith: AUTHOR,
    });
    expect(spawned).toHaveLength(1);
    expect(pairsWritten).toEqual([{ sessionKey: HARNESS_KEY, partnerSessionKey: AUTHOR, pairedBy: MANAGER }]);
  });

  it("refuses pairWith outside the caller's tree before spawning", async () => {
    const { deps, spawned } = setup({
      pairWith: {
        resolve: {
          resolveNamed: (_caller, named) => ({ ok: true, key: named }),
          readEntry: (key) => ({
            canonicalKey: key,
            entry: { sessionId: "s-other", updatedAt: 1, spawnedBy: "agent:other:main" },
          }),
          isAncestor: () => false,
          isHalted: () => false,
          isTrashed: () => false,
        },
      },
    });

    const answer = await startHarnessTeammate({ ...START, pairWith: "agent:arc-coder:acp:other" }, TURN, deps);
    expect(answer).toMatchObject({ status: "forbidden" });
    expect(spawned).toHaveLength(0);
  });
});

// T-1214: stale cached own-sign-in model list after an account switch or transient partial list lets a known base
// model defer to the spawn's live session check, while still refusing effort-suffixed spellings, bad efforts, and
// models outside an operator's explicit harness.models allowlist.
describe("teammate start of an Antigravity own-sign-in harness with stale cached models (T-1214)", () => {
  const AGY_START = {
    action: "start",
    agentId: "agy-local",
    title: "Opus review",
    message: "Review the PR.",
  };

  const STALE_GEMINI_ONLY = {
    agentId: "agy-local",
    harness: "antigravity",
    models: ["antigravity/gemini-4-neon", "antigravity/gemini-4-carbon"],
    source: "harness" as const,
    efforts: {
      "antigravity/gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "antigravity/gemini-4-carbon": ["low", "medium", "high"],
    },
    effortLevels: ["low", "medium", "high", "xhigh"],
  };

  const ALLOW_AGENT_USE = {
    readFacts: async () => ({
      kind: "fixed" as const,
      accountWords: "Google Antigravity account",
      computer: "runner-host",
      allowed: true,
    }),
  };

  it("defers a known base model absent from the stale cache to spawn, while refusing effort-suffixed names and invalid efforts", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-local", "antigravity"),
      machine: "runner-host",
    });
    const { deps, spawned } = setup({
      models: vi.fn(async () => STALE_GEMINI_ONLY),
      agentUse: ALLOW_AGENT_USE,
    });

    // Known base model + valid effort defers to spawn (where verifyOwnSignInPinnedModel checks live).
    const ok = await startHarnessTeammate(
      { ...AGY_START, model: "antigravity/claude-opus-5-5", effort: "high" },
      TURN,
      deps,
    );
    expect(ok).toMatchObject({
      status: "accepted",
      model: "antigravity/claude-opus-5-5",
      effort: "high",
    });
    expect(spawned).toHaveLength(1);

    // Effort-suffixed model name stays refused immediately (4 Dec rule).
    const suffixed = await startHarnessTeammate(
      { ...AGY_START, model: "antigravity/claude-opus-5-5-high" },
      TURN,
      deps,
    );
    expect(suffixed).toMatchObject({
      status: "error",
      error: expect.stringContaining("is not one of the models"),
    });
    expect(spawned).toHaveLength(1);

    // Invalid effort for claude-opus-5-5 (xhigh) stays refused immediately.
    const badEffort = await startHarnessTeammate(
      { ...AGY_START, model: "antigravity/claude-opus-5-5", effort: "xhigh" },
      TURN,
      deps,
    );
    expect(badEffort).toMatchObject({
      status: "error",
      error: expect.stringContaining("not one of the levels"),
    });
    expect(spawned).toHaveLength(1);

    // Narrowed agent (source: "agent") whose operator allowlist excludes claude-opus-5-5 is refused immediately.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-local", "antigravity"),
      machine: "runner-host",
      models: ["antigravity/gemini-4-neon", "antigravity/gemini-4-carbon"],
    });
    const narrowedOut = setup({
      models: vi.fn(async () => ({ ...STALE_GEMINI_ONLY, source: "agent" as const })),
      agentUse: ALLOW_AGENT_USE,
    });
    const blocked = await startHarnessTeammate(
      { ...AGY_START, model: "antigravity/claude-opus-5-5", effort: "high" },
      TURN,
      narrowedOut.deps,
    );
    expect(blocked).toMatchObject({
      status: "error",
      error: expect.stringContaining("is not one of the models"),
    });
    expect(narrowedOut.spawned).toHaveLength(0);

    // Narrowed agent (source: "agent") whose operator allowlist INCLUDES claude-opus-5-5 defers to spawn's live check
    // when the stale cache omitted it (F2: sign-in switch / transient partial list still works without a restart).
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-local", "antigravity"),
      machine: "runner-host",
      models: ["antigravity/gemini-4-neon", "antigravity/claude-opus-5-5"],
    });
    const narrowedIn = setup({
      models: vi.fn(async () => ({ ...STALE_GEMINI_ONLY, source: "agent" as const })),
      agentUse: ALLOW_AGENT_USE,
    });
    const allowed = await startHarnessTeammate(
      { ...AGY_START, model: "antigravity/claude-opus-5-5", effort: "high" },
      TURN,
      narrowedIn.deps,
    );
    expect(allowed).toMatchObject({
      status: "accepted",
      model: "antigravity/claude-opus-5-5",
      effort: "high",
    });
    expect(narrowedIn.spawned).toHaveLength(1);
  });
});
