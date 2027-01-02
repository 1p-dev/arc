import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { sessionIndexEnsureRow } from "../../chat-catalog/session-index.js";
import { getChatCatalogDb } from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore, type SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import type { SpawnAcpContext, SpawnAcpParams } from "../acp-spawn.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import type { HarnessChatModels } from "../harness-chat-model/chat-models.js";
import { startHarnessTeammate, type StartHarnessDeps } from "./start-harness.js";

/**
 * A harness start whose requested label is held by a coding session is still refused:
 * - when the caller may see the holder (`mayReachSession`), the refusal names the holder's
 *   session key, title, and state (`running`, `idle` or `halted`) and gives the two ways on;
 * - when the caller may not see the holder, the refusal stays bare.
 */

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
const HOLDER_KEY = "agent:claude:acp:0001";
const LABEL = "ui-parser";
const TITLE = "Parser rewrite";
const OPUS = "anthropic/claude-opus-4-6";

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
  const spawn = vi.fn(async (_params: SpawnAcpParams, _ctx: SpawnAcpContext) => ({
    status: "accepted" as const,
    childSessionKey: "agent:claude:acp:new",
    runId: "run-1",
  }));
  const deps: StartHarnessDeps = {
    spawn,
    drives: () => true,
    mayStartHarness: async () => true,
    startOutsideRouting: async (_input, _options, start) => ({ result: await start() }),
    models: vi.fn(async () => MODELS),
    arcTeams: { read: (key) => rows[key], write: async () => true },
    ...overrides,
  };
  return { deps, spawn };
}

const START = {
  action: "start",
  agentId: "claude",
  label: LABEL,
  title: "Parser rewrite follow-up",
  message: "Continue the parser rewrite.",
};

let scratch = "";
let savedHome: string | undefined;

function baseConfig(overrides: Partial<PlayerOneConfig> = {}): PlayerOneConfig {
  return {
    session: { store: path.join(scratch, "agents", "{agentId}", "sessions.json") },
    ...overrides,
  };
}

async function seedCodingHolder(params: {
  config: PlayerOneConfig;
  acpState: "idle" | "running" | "error";
  haltedAt?: number;
  title?: string;
  holderProjectId?: string;
}) {
  const storePath = resolveStorePath(params.config.session?.store, { agentId: "claude" });
  const entry: SessionEntry = {
    sessionId: "s-holder",
    updatedAt: 1,
    label: LABEL,
    ...(params.haltedAt !== undefined ? { haltedAt: params.haltedAt } : {}),
    acp: {
      backend: "claude",
      agent: "claude",
      runtimeSessionName: "s-holder",
      mode: "persistent",
      state: params.acpState,
      lastActivityAt: 1,
    },
  };
  await SessionStore.upsert(storePath, HOLDER_KEY, entry);
  sessionIndexEnsureRow(MANAGER);
  sessionIndexEnsureRow(HOLDER_KEY);
  if (params.title) {
    await SessionStore.setTitle(storePath, HOLDER_KEY, params.title, "auto", { publish: false });
  }
  if (params.holderProjectId) {
    getChatCatalogDb()
      .prepare("UPDATE session_index SET projectId = ? WHERE sessionKey = ?")
      .run(params.holderProjectId, HOLDER_KEY);
  }
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-start-label-refusal-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  closePlayerOneDb();
  closeSessionsDb();
  await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
});

afterEach(() => {
  vi.restoreAllMocks();
  closeSessionsDb();
  closePlayerOneDb();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a harness start refused over a label held by a coding session", () => {
  const visibleCases: Array<[string, { acpState: "idle" | "running"; haltedAt?: number; liveTurn: boolean }, string]> =
    [
      ["running", { acpState: "running", liveTurn: true }, "running"],
      ["idle", { acpState: "idle", liveTurn: false }, "idle"],
      [
        "halted even when persisted acp.state is stale running",
        { acpState: "running", haltedAt: 1, liveTurn: false },
        "halted",
      ],
    ];

  it.each(visibleCases)(
    "names key, title, state (%s) and both ways on when the caller may see the holder",
    async (_label, fixture, expectedState) => {
      const config = baseConfig();
      await seedCodingHolder({
        config,
        acpState: fixture.acpState,
        ...(fixture.haltedAt !== undefined ? { haltedAt: fixture.haltedAt } : {}),
        title: TITLE,
      });
      vi.spyOn(getAcpSessionManager(), "hasLiveTurn").mockReturnValue(fixture.liveTurn);
      const { deps, spawn } = setup();

      const answer = await startHarnessTeammate(START, { agentSessionKey: MANAGER, runId: "run-0", config }, deps);

      expect(answer.status).toBe("error");
      expect(answer.error).toContain(`label already in use: ${LABEL}`);
      expect(answer.error).toContain(HOLDER_KEY);
      expect(answer.error).toContain(`"${TITLE}"`);
      expect(answer.error).toContain(`(${expectedState})`);
      expect(answer.error).toContain("Write to that session if the work is its own, or start with another label.");
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  const hiddenCases: Array<[string, { holderProjectId?: string }, Partial<PlayerOneConfig>]> = [
    ["another project", { holderProjectId: "other-project" }, {}],
    ["restricted session visibility", {}, { tools: { sessions: { visibility: "agent" } } }],
  ];

  it.each(hiddenCases)(
    "stays bare when the caller may not see the holder (%s)",
    async (_case, holderOverrides, configOverrides) => {
      const config = baseConfig(configOverrides);
      await seedCodingHolder({
        config,
        acpState: "idle",
        haltedAt: 1,
        title: TITLE,
        ...holderOverrides,
      });
      vi.spyOn(getAcpSessionManager(), "hasLiveTurn").mockReturnValue(false);
      const { deps, spawn } = setup();

      const answer = await startHarnessTeammate(START, { agentSessionKey: MANAGER, runId: "run-0", config }, deps);

      expect(answer).toEqual({ status: "error", error: `label already in use: ${LABEL}` });
      expect(answer.error).not.toContain(HOLDER_KEY);
      expect(answer.error).not.toContain(TITLE);
      expect(answer.error).not.toContain("halted");
      expect(spawn).not.toHaveBeenCalled();
    },
  );
});
