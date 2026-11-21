import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { HARNESS_AGENT_TAG } from "../agents/agent-harness/tag.js";
import { getAgentTags, setAgentTags } from "../agents/tags/store.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { HARNESS_AGENT_TAG_ID, migration } from "./2026-11-21-harness-agent-tag.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time "Harnesses" tag for the harness agents an instance had before
 * this build, driven through the common runner as boot drives it: each one
 * tagged beside its other tags, an ordinary agent left alone, and once, so a
 * tag a person takes off afterwards stays off.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir = "";
let savedStateDir: string | undefined;
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };
const context = { db: undefined as never, log };

function boot() {
  return runPlayerOneMigrations({ migrations: [migration], log });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-tag-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the one-time Harnesses tag", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(HARNESS_AGENT_TAG_ID);
  });

  it("tags each harness agent beside its other tags and leaves an ordinary agent alone", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    setAgentTags("robin", ["Workers"]);
    setAgentTags("scout", ["Workers"]);
    expect(migration.verify(context)).toBe(false);

    boot();

    expect(getAgentTags("robin")).toEqual([HARNESS_AGENT_TAG, "Workers"]);
    expect(getAgentTags("scout")).toEqual(["Workers"]);
    expect(migration.verify(context)).toBe(true);
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_agent_tag tagged=1"));
  });

  it("is marked without running where every harness agent has it, or there are none", async () => {
    expect(migration.verify(context)).toBe(true);
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    setAgentTags("robin", ["harnesses"]);
    expect(migration.verify(context)).toBe(true);
  });

  // Hostile: a person's removal after the step ran, then a restart.
  it("runs once: a tag taken off afterwards stays off across a restart", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    boot();
    expect(getAgentTags("robin")).toEqual([HARNESS_AGENT_TAG]);
    setAgentTags("robin", []);
    closeOrchestrationDb();
    closePlayerOneDb();
    boot();
    expect(getAgentTags("robin")).toEqual([]);
  });
});
