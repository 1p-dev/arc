/**
 * Producer half of the agent roster the search indexer reads.
 *
 * The search indexer is a separate service with its own build, so it cannot
 * import this module and keeps a copy of its rule in
 * services/search-indexer/src/agent-roster.ts. The copy it had before read only
 * 1p.json `agents.list` and always added `main`. When per-agent files became
 * the default storage on 2026-06-11 that list went away, and the indexer went
 * on indexing one empty `agent:main` on hosts with forty agents, with nothing
 * failing anywhere.
 *
 * So this test makes and deletes agents through this module's own writers and
 * asserts that the indexer's reader names exactly the agents the runtime
 * composes, in the same order. If you change how agents are stored, listed or
 * deleted, this fails until the indexer's copy moves with you.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listAgentIds } from "../agents/agent-scope.js";
import {
  clearAgentDeletionTombstone,
  composeAgentsListFromFiles,
  deleteAgentEntryFile,
  writeAgentEntryFileIfChanged,
} from "./agent-files.js";
import type { PlayerOneConfig } from "./config.js";

/** The part of the indexer's reader this test calls. */
type IndexerAgentRoster = {
  readAgentRoster: (params: { stateDir: string; list?: unknown }) => {
    agents: Array<{ id: string; entry: { name?: string } }>;
    failedIds: string[];
  };
};

// Loaded from source by URL rather than imported: a static import would put a
// file outside this package's root into the type-check (TS6059). The reader
// uses node built-ins only, so it loads here without the indexer's own install.
const INDEXER_ROSTER_URL = new URL("../../../services/search-indexer/src/agent-roster.ts", import.meta.url);
const { readAgentRoster } = (await import(INDEXER_ROSTER_URL.href)) as IndexerAgentRoster;

const stateDirs: string[] = [];

afterEach(() => {
  for (const dir of stateDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A state dir in the runtime's default storage mode, which unit tests must opt into. */
function makeState(): { stateDir: string; env: NodeJS.ProcessEnv } {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-files-indexer-contract-"));
  stateDirs.push(stateDir);
  return { stateDir, env: { ...process.env, PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_AGENT_FILES: "only" } };
}

function runtimeIds(config: PlayerOneConfig, env: NodeJS.ProcessEnv): string[] {
  return listAgentIds(composeAgentsListFromFiles(config, { env }));
}

function indexerIds(config: PlayerOneConfig, stateDir: string): string[] {
  return readAgentRoster({ stateDir, list: config.agents?.list }).agents.map((agent) => agent.id);
}

function writeRaw(stateDir: string, dirName: string, text: string): void {
  fs.mkdirSync(path.join(stateDir, "agents", dirName), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "agents", dirName, "agent.json"), text);
}

describe("the search indexer's agent roster", () => {
  it("names the bootstrap agent alone when nothing is registered", () => {
    const { stateDir, env } = makeState();

    expect(indexerIds({}, stateDir)).toEqual(runtimeIds({}, env));
    expect(indexerIds({}, stateDir)).toEqual(["main"]);
  });

  it("names exactly the agents the runtime composes from its files", () => {
    const { stateDir, env } = makeState();
    writeAgentEntryFileIfChanged({ id: "beta", name: "Beta" }, env);
    writeAgentEntryFileIfChanged({ id: "alpha", default: true }, env);
    writeAgentEntryFileIfChanged({ id: "gone" }, env);
    deleteAgentEntryFile("gone", env);
    writeAgentEntryFileIfChanged({ id: "revived" }, env);
    deleteAgentEntryFile("revived", env);
    clearAgentDeletionTombstone("revived", env);
    writeAgentEntryFileIfChanged({ id: "revived" }, env);
    // Directories with no usable registration: sessions only, bad JSON, an id
    // that is not the directory's.
    fs.mkdirSync(path.join(stateDir, "agents", "legacy", "sessions"), { recursive: true });
    writeRaw(stateDir, "broken", "{ half-written");
    writeRaw(stateDir, "mismatch", JSON.stringify({ schemaVersion: 1, agent: { id: "someone-else" } }));

    expect(indexerIds({}, stateDir)).toEqual(runtimeIds({}, env));
    expect(indexerIds({}, stateDir)).toEqual(["alpha", "beta", "revived"]);
    expect(readAgentRoster({ stateDir }).failedIds.toSorted()).toEqual(["broken", "mismatch"]);
  });

  it("composes agents.list with the files as the runtime does, the file winning by id", () => {
    const { stateDir, env } = makeState();
    const config: PlayerOneConfig = {
      agents: {
        list: [
          { id: "main", default: true },
          { id: "listed", name: "From the list" },
        ],
      },
    };
    writeAgentEntryFileIfChanged({ id: "listed", name: "From the file" }, env);
    writeAgentEntryFileIfChanged({ id: "zeta" }, env);
    writeAgentEntryFileIfChanged({ id: "delta" }, env);

    expect(indexerIds(config, stateDir)).toEqual(runtimeIds(config, env));
    expect(indexerIds(config, stateDir)).toEqual(["main", "listed", "delta", "zeta"]);
    const listed = readAgentRoster({ stateDir, list: config.agents?.list }).agents.find(
      (agent) => agent.id === "listed",
    );
    expect(listed?.entry.name).toBe("From the file");
  });
});
