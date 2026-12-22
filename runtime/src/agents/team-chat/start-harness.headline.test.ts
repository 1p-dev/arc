import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import type { SpawnAcpContext, SpawnAcpParams } from "../acp-spawn.js";
import { claimGatewayUnfencedWarning } from "../agent-harness/gateway-unfenced-warning.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import type { HarnessChatModels } from "../harness-chat-model/chat-models.js";
import { HARNESS_START_KEEPS_NO_HEADLINE } from "./headline-warnings.js";
import { startHarnessTeammate, type StartHarnessDeps } from "./start-harness.js";

/**
 * A harness agent's start and a headline: its first task goes in as a plain `agent` call (`acp-spawn.ts`), with no
 * team-chat record to hold one, so the start says the headline was not kept. It is never refused for it.
 * The fixtures are `start-harness.test.ts`'s.
 */

// The stores the pin writer's check reads, stood in for: the one rule's verdict, the switch and the operator's yes.
vi.mock("../routing/chat-row-routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/chat-row-routability.js")>()),
  readChatRowJudge: () => () => ({ routable: true, level: "model" }),
}));
vi.mock("../routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/store.js")>()),
  readAgentsMayAskOutsideRouting: () => true,
  hasModelPinGrant: () => false,
  redeemModelPinGrant: () => false,
}));

const MANAGER = "agent:main:subagent:manager";
const OPUS = "anthropic/claude-opus-4-6";
const HARNESS_KEY = "agent:claude:acp:0001";

const MODELS: HarnessChatModels = {
  agentId: "claude",
  harness: "claude",
  models: [OPUS],
  source: "arc",
  agentDefault: OPUS,
  efforts: { [OPUS]: ["low", "medium", "high", "max"] },
  effortLevels: ["low", "medium", "high", "max"],
};

function setup(overrides: Partial<StartHarnessDeps> = {}) {
  const rows: Record<string, ArcTeamFields> = {
    [MANAGER]: { role: "manager", arcTeam: "team-arc", arcTeamsLed: ["team-ui"], spawnedBy: "agent:main:main" },
  };
  const spawned: Array<{ params: SpawnAcpParams; ctx: SpawnAcpContext }> = [];
  const deps: StartHarnessDeps = {
    spawn: vi.fn(async (params: SpawnAcpParams, ctx: SpawnAcpContext) => {
      spawned.push({ params, ctx });
      await ctx.afterCreate?.(HARNESS_KEY);
      return { status: "accepted" as const, childSessionKey: HARNESS_KEY, runId: "run-1" };
    }),
    drives: () => true,
    mayStartHarness: async () => true,
    startOutsideRouting: async (_input, _options, start) => ({ result: await start() }),
    models: vi.fn(async () => MODELS),
    arcTeams: { read: (key) => rows[key], write: async () => true },
    ...overrides,
  };
  return { deps, spawned };
}

const START = {
  action: "start",
  agentId: "claude",
  title: "Parser rewrite",
  message: "Read /work/arc/teams/team-ui/tasks/parser.md first, then do it.",
};

const TURN = { agentSessionKey: MANAGER, runId: "run-0", config: {} };

let scratch = "";
let savedHome: string | undefined;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-start-headline-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  closePlayerOneDb();
  await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
  // The first start in a state folder also carries the one-time unfenced-gateway warning. Claimed here, so every
  // warning these tests read is the start's own.
  claimGatewayUnfencedWarning({ agentId: "claude", harness: "claude", agentKind: "harness-folder" });
});

afterEach(() => {
  closePlayerOneDb();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a harness agent's start and its headline", () => {
  it("starts it and says the headline was not kept, naming the title as its line", async () => {
    const { deps, spawned } = setup();

    const answer = await startHarnessTeammate({ ...START, headline: "Parser rewrite ready" }, TURN, deps);

    expect(answer).toMatchObject({
      status: "accepted",
      sessionKey: HARNESS_KEY,
      warning: HARNESS_START_KEEPS_NO_HEADLINE,
    });
    expect(HARNESS_START_KEEPS_NO_HEADLINE).toMatch(/headline/u);
    expect(HARNESS_START_KEEPS_NO_HEADLINE).toMatch(/title/u);
    // Nothing of it goes to the spawn: the first task is the message alone.
    expect(spawned[0]?.params).not.toHaveProperty("headline");
    expect(spawned[0]?.params.task).toBe(START.message);
  });

  it("says nothing when no headline, or a blank one, was given", async () => {
    for (const extra of [{}, { headline: "" }, { headline: " \n\t " }]) {
      const { deps } = setup();
      const answer = await startHarnessTeammate({ ...START, ...extra }, TURN, deps);
      expect(answer.status, JSON.stringify(extra)).toBe("accepted");
      expect(answer, JSON.stringify(extra)).not.toHaveProperty("warning");
    }
  });

  it("keeps the model gate's billing warning, and adds its own after it", async () => {
    const { deps } = setup({
      startOutsideRouting: async (_input, _options, start) => ({ result: await start(), warning: "may bill per use" }),
    });

    const named = { ...START, model: OPUS, headline: "Parser rewrite ready" };
    const answer = await startHarnessTeammate(named, TURN, deps);

    expect(answer.status).toBe("accepted");
    expect(answer.warning).toBe(`may bill per use ${HARNESS_START_KEEPS_NO_HEADLINE}`);
  });

  it("gives no warning for a start the spawn refused", async () => {
    const { deps } = setup({
      spawn: vi.fn(async () => ({ status: "forbidden" as const, error: "ACP is disabled by policy." })),
    });

    const answer = await startHarnessTeammate({ ...START, headline: "Parser rewrite ready" }, TURN, deps);

    expect(answer).toEqual({ status: "forbidden", error: "ACP is disabled by policy." });
  });
});
