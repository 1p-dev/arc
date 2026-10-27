import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAgentName } from "../agents/agent-name.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readAgentCardNames } from "../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { AGENT_CARDS_ID, createAgentCardsMigration } from "./2026-10-27-agent-cards.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time pass that gives every local agent its own contact card, the
 * one home of its name, driven through the common runner as boot drives it.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir: string;
let previousStateDir: string | undefined;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

// Registrations as older builds wrote them, `identity.name` included.
function configWith(list: unknown[]): PlayerOneConfig {
  return { agents: { list } } as PlayerOneConfig;
}

// The instance this was found on: renamed on the Agent page, which wrote only `name`.
const SPLIT_MAIN = { id: "main", default: true, name: "Tester", identity: { name: "Easy", emoji: "✨" } };

function boot(config: PlayerOneConfig) {
  const migration = createAgentCardsMigration({ loadConfig: () => config });
  return runPlayerOneMigrations({ migrations: [migration], log });
}

function cardNames(): Record<string, string> {
  return Object.fromEntries([...readAgentCardNames()].map(([agentId, card]) => [agentId, card.name]));
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cards-migration-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the agent cards migration", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(AGENT_CARDS_ID);
  });

  it("gives each local agent one card, taking `name` over a stale `identity.name`", () => {
    const config = configWith([SPLIT_MAIN, { id: "general", identity: { name: "Gina" } }, { id: "coder" }]);

    const summary = boot(config);

    expect(summary.results).toEqual([expect.objectContaining({ id: AGENT_CARDS_ID, outcome: "ran", verified: true })]);
    expect(cardNames()).toEqual({ main: "Tester", general: "Gina", coder: "coder" });
    // What the prompt and the roster now say, for the agent that was split.
    expect(resolveAgentName(config, "main")).toBe("Tester");
    expect(lines.filter((line) => line.includes("agent card(s) made"))).toEqual([
      expect.stringMatching(/^2026-10-27-agent-cards: 3 agent card\(s\) made: main=c-.+, general=c-.+, coder=c-.+$/u),
    ]);
  });

  it("names an unnamed main Ready, the default", () => {
    boot(configWith([{ id: "main", default: true }]));
    expect(cardNames()).toEqual({ main: "Ready" });
  });

  it("leaves imported A2A agents alone: their cards are `2026-10-27-agent-card-faces`'s to make", () => {
    const config = configWith([
      { id: "main", name: "Tester" },
      { id: "peer-mai", name: "Mai", runtime: { type: "a2a" } } as never,
    ]);
    boot(config);
    expect(cardNames()).toEqual({ main: "Tester" });
    // The registration's copy of the share card's name is no longer read.
    expect(resolveAgentName(config, "peer-mai")).toBe("peer-mai");
  });

  it("keeps a card that already exists, and a second pass makes nothing", () => {
    ensureAgentCard({ agentId: "main", name: "Named Earlier" });
    const config = configWith([SPLIT_MAIN, { id: "general", name: "Gina" }]);

    const migration = createAgentCardsMigration({ loadConfig: () => config });
    const context = { db: undefined as never, log };
    expect(migration.verify(context)).toBe(false);
    migration.run(context);
    migration.run(context);

    expect(cardNames()).toEqual({ main: "Named Earlier", general: "Gina" });
    expect(migration.verify(context)).toBe(true);
  });

  it("marks a tenant already in shape without running", () => {
    ensureAgentCard({ agentId: "main", name: "Tester" });
    const summary = boot(configWith([SPLIT_MAIN]));
    expect(summary.results).toEqual([expect.objectContaining({ id: AGENT_CARDS_ID, outcome: "adopted" })]);
  });
});
