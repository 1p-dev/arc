import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import {
  AGENT_FILE_SCHEMA_VERSION,
  clearAgentEntryFilesCache,
  listAgentEntryFiles,
  writeAgentEntryFileIfChanged,
} from "../config/agent-files.js";
import * as cardNames from "../flowdown/runtime/agent-card-names.js";
import { clearAgentProfileCache, loadAgentRegistry } from "./agent-registry.js";
import {
  clearRegistrationConfigCache,
  getAllAgentProfiles,
  readCachedRegistrationConfig,
} from "./registry/profiles.js";

let tmpDir: string;
let prevStateDir: string | undefined;
let prevConfigPath: string | undefined;
let prevAgentFiles: string | undefined;

useAgentCardStoreForTests();

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wsa-agent-cache-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  prevAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  clearAgentEntryFilesCache();
  clearRegistrationConfigCache();
  clearAgentProfileCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
  }
  if (prevAgentFiles === undefined) {
    delete process.env.PLAYER_ONE_AGENT_FILES;
  } else {
    process.env.PLAYER_ONE_AGENT_FILES = prevAgentFiles;
  }
  clearAgentEntryFilesCache();
  clearRegistrationConfigCache();
  clearAgentProfileCache();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedAgents(count: number): void {
  fs.writeFileSync(path.join(tmpDir, "1p.json"), JSON.stringify({ agents: {} }), "utf-8");
  const names: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const id = `agent-${String(i).padStart(3, "0")}`;
    const dir = path.join(tmpDir, "agents", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "agent.json"),
      `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent: { id } })}\n`,
      "utf-8",
    );
    names[id] = `Agent ${i}`;
  }
  nameAgentsForTests(names);
}

describe("agent-files, registration config, and agent-registry caching", () => {
  it("serves unchanged agent.json files from the stat-validated cache without re-reading or re-listing", () => {
    seedAgents(30);
    const first = listAgentEntryFiles(process.env);
    expect(first.entries).toHaveLength(30);

    const readSpy = vi.spyOn(fs, "readFileSync");
    const readdirSpy = vi.spyOn(fs, "readdirSync");

    const second = listAgentEntryFiles(process.env);
    expect(second.entries).toHaveLength(30);
    expect(readSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();

    // Mutating one agent.json re-reads only that file.
    writeAgentEntryFileIfChanged({ id: "agent-005", model: { primary: "anthropic/claude-sonnet-4-6" } }, process.env);
    readSpy.mockClear();
    const third = listAgentEntryFiles(process.env);
    expect(third.entries.find((e) => e.id === "agent-005")?.model).toEqual({
      primary: "anthropic/claude-sonnet-4-6",
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it("caches 1p.json raw reads and loads contact card names in one bulk query instead of N queries", () => {
    seedAgents(30);
    const config1 = readCachedRegistrationConfig();
    expect(config1).not.toBeNull();

    const readSpy = vi.spyOn(fs, "readFileSync");
    const bulkCardsSpy = vi.spyOn(cardNames, "readAgentCardNames");
    const singleCardSpy = vi.spyOn(cardNames, "readAgentCardName");

    const config2 = readCachedRegistrationConfig();
    expect(config2).not.toBeNull();
    const profiles = getAllAgentProfiles(config2);
    expect(profiles.length).toBeGreaterThanOrEqual(30);
    expect(readSpy).not.toHaveBeenCalled();
    expect(bulkCardsSpy).toHaveBeenCalledTimes(1);
    expect(singleCardSpy).not.toHaveBeenCalled();

    // Verify loadAgentRegistry directly uses the bulk reader as well.
    bulkCardsSpy.mockClear();
    const registry = loadAgentRegistry(config2 as never, { env: process.env });
    expect(registry.size).toBe(30);
    expect(registry.get("agent-000")?.name).toBe("Agent 0");
    expect(bulkCardsSpy).toHaveBeenCalledTimes(1);
    expect(singleCardSpy).not.toHaveBeenCalled();
  });

  it("fails closed when 1p.json is removed after an earlier cached read", () => {
    seedAgents(5);
    expect(readCachedRegistrationConfig()).not.toBeNull();
    fs.unlinkSync(path.join(tmpDir, "1p.json"));
    expect(readCachedRegistrationConfig()).toBeNull();
  });
});
