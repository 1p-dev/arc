import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Security review of lane H, L4: a harness row that cannot be read is not "no
 * row". Read as none, a seeded agent coming back would be seeded again (a
 * removed AGENTS.md written back, every project joined again, the tag given
 * again, its settings replaced by the default row), and a turn would seed
 * Arc's workspace files into the home. Both fail closed now.
 */

const flags = vi.hoisted(() => ({ unreadable: false }));
vi.mock("./store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store.js")>();
  return {
    ...actual,
    getAgentHarness: (agentId: string) => {
      if (flags.unreadable) {
        throw new Error("database is locked");
      }
      return actual.getAgentHarness(agentId);
    },
    // Whether an agent is a harness agent reads this one, which also knows a row on a harness Arc no longer runs.
    getAgentHarnessOrUnavailable: (agentId: string) => {
      if (flags.unreadable) {
        throw new Error("database is locked");
      }
      return actual.getAgentHarnessOrUnavailable(agentId);
    },
    setAgentHarness: vi.fn(actual.setAgentHarness),
  };
});

const { playerOneWorkspaceDir } = await import("../../canon/paths.js");
const { clearConfigCache, clearConfigSnapshotCache } = await import("../../config/io.js");
const { closePlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { createProject, projectMembershipSet } = await import("../../projects/store.js");
const { recordChosenAgentProfile } = await import("../agent-profiles/store.js");
const { loadToolConfigCache } = await import("../tools/registry/agent-tool-config.js");
const { ensureAgentWorkspace } = await import("../workspace.js");
const { checkRegisteredSeed, settleSeededHarnessAgent } = await import("./seed.js");
const store = await import("./store.js");

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const CLAUDE = { agentId: "claude", harness: "claude" } as const;
let stateDir = "";
const savedEnv = new Map<string, string | undefined>();
let lines: string[] = [];
const log = { info: (msg: string) => lines.push(msg), warn: (msg: string) => lines.push(`WARN ${msg}`) };

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-seed-unreadable-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [{ id: "main" }] } })}\n`);
  clearConfigCache();
  clearConfigSnapshotCache();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  loadToolConfigCache();
  flags.unreadable = false;
  vi.mocked(store.setAgentHarness).mockClear();
  lines = [];
});

afterEach(() => {
  flags.unreadable = false;
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
  clearConfigCache();
  clearConfigSnapshotCache();
});

describe("a harness row that cannot be read", () => {
  it("is not a first seeding: nothing is written into the home, no project is joined and no row is written", async () => {
    const testing = createProject({ name: "Testing" });
    await recordChosenAgentProfile({ agentId: "claude", profile: "harness" });
    flags.unreadable = true;

    await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);
    expect(await checkRegisteredSeed(CLAUDE, log)).toBe(true);

    expect(fs.existsSync(path.join(playerOneWorkspaceDir("claude"), "AGENTS.md"))).toBe(false);
    expect(projectMembershipSet(testing.id, "agent").has("claude")).toBe(false);
    expect(store.setAgentHarness).not.toHaveBeenCalled();
    expect(lines).toContainEqual(expect.stringContaining("harness row could not be read"));
  });

  it("seeds none of Arc's workspace files on a turn", async () => {
    const dir = playerOneWorkspaceDir("scout");
    flags.unreadable = true;
    const result = await ensureAgentWorkspace({ dir, ensureBootstrapFiles: true, agentId: "scout" });
    expect(result.agentsPath).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "SENTRY.md"))).toBe(false);
  });
});
