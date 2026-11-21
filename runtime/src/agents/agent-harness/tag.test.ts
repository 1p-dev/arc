import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../../config/io.js";
import { claimGatewayProcessOwnership } from "../../infra/gateway-process-context.js";
import { migration as harnessAgentTagMigration } from "../../migrations/2026-11-21-harness-agent-tag.js";
import { runPlayerOneMigrations } from "../../migrations/index.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { getAgentTags, setAgentTags } from "../tags/store.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { checkRegisteredSeed, settleSeededHarnessAgent } from "./seed.js";
import type { SeededHarnessAgent } from "./seeded.js";
import { giveHarnessAgentTag, HARNESS_AGENT_TAG } from "./tag.js";

/**
 * Every harness agent carries the agents page's "Harnesses" tag, given once as
 * it is made (seeded, created, or by the one-time step for those made before),
 * and never again: a person who takes it off keeps it off, across restarts.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const CLAUDE: SeededHarnessAgent = { agentId: "claude", harness: "claude" };

let stateDir = "";
const savedEnv = new Map<string, string | undefined>();
let lines: string[] = [];
const log = { info: (msg: string) => lines.push(msg), warn: (msg: string) => lines.push(`WARN ${msg}`) };

/** The databases as a new process finds them: closed, and opened again from their files. */
function restart(): void {
  closeOrchestrationDb();
  closePlayerOneDb();
  clearConfigCache();
  clearConfigSnapshotCache();
}

/** What a boot does that could give the tag: the seed passes and the common runner. */
async function boot(): Promise<void> {
  await checkRegisteredSeed(CLAUDE, log);
  await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);
  runPlayerOneMigrations({ migrations: [harnessAgentTagMigration], log });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-tag-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [{ id: "main" }] } })}\n`);
  restart();
  // On a file, so a restart finds what the last process left.
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  claimGatewayProcessOwnership();
  loadToolConfigCache();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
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
  loadToolConfigCache();
});

describe("giving the Harnesses tag", () => {
  it("adds it beside the agent's other tags, once, whatever its case", () => {
    const tags: Record<string, string[]> = { robin: ["Workers"], kit: ["harnesses"] };
    const deps = {
      getTags: (agentId: string) => tags[agentId] ?? [],
      setTags: (agentId: string, next: string[]) => (tags[agentId] = next),
    };
    expect(giveHarnessAgentTag("robin", deps)).toBe(true);
    expect(tags.robin).toEqual(["Workers", HARNESS_AGENT_TAG]);
    expect(giveHarnessAgentTag("robin", deps)).toBe(false);
    expect(giveHarnessAgentTag("kit", deps)).toBe(false);
    expect(tags.kit).toEqual(["harnesses"]);
  });
});

describe("a seeded harness agent's tag", () => {
  it("is given when it is first seeded", async () => {
    await boot();
    expect(getAgentTags("claude")).toEqual([HARNESS_AGENT_TAG]);
    expect(lines.filter((line) => line.startsWith("WARN"))).toEqual([]);
  });

  // Hostile: every boot path that could hand it back, after a person took it off.
  it("stays off after a person takes it off, across a restart", async () => {
    await boot();
    setAgentTags("claude", ["Workers"]);
    restart();
    await boot();
    restart();
    await boot();
    expect(getAgentTags("claude")).toEqual(["Workers"]);
  });
});
