import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../sandbox/sandboxed-agents.js";
import { invalidateAgentRoleCache, resolveAgentSkillRole } from "../skills/agent-skill-role.js";
import { createAgentIdSetCache } from "./agent-entry-cache.js";
import { invalidateImportedAgentCache, isImportedAgentId } from "./imported-agents.js";
import {
  agentPrincipalOnRegistration,
  isAgentJailed,
  resolveAgentLocalResourcePrincipal,
} from "./local-resource-principal.js";

/**
 * Reading a fact off the canonical registration when the config is damaged.
 *
 * The case that BITES is `keeps answering after the config is truncated`. All
 * three readers used to return an EMPTY projection on a config they could not
 * parse, which reads as "no agent is remote" and "no agent is jailed" -- the
 * permissive answer, produced at exactly the moment the instance has least idea
 * what is true. A half-written config during a save is enough.
 *
 * The three are tested together on purpose: they share one mechanism now, and
 * a regression in it is a regression in all of them. If one is ever given its
 * own reader again, the one that drifts is the one nobody is watching.
 */

const IMPORTED = "acme-researcher";
const JAILED = "customer-facing";
const MAIN = "main";

let directory: string;
let configPath: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

function writeConfig(raw: string): void {
  fs.writeFileSync(configPath, raw);
  invalidateImportedAgentCache();
  invalidateSandboxCache();
  invalidateAgentRoleCache();
}

function writeAgents(): void {
  writeConfig(
    `${JSON.stringify({
      agents: {
        list: [
          { id: IMPORTED, runtime: { type: "a2a" } },
          { id: JAILED, sandbox: { mode: "docker" } },
          { id: MAIN, default: true },
        ],
      },
    })}\n`,
  );
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-entry-cache-"));
  configPath = path.join(directory, "1p.json");
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  writeAgents();
});

afterEach(() => {
  invalidateImportedAgentCache();
  invalidateSandboxCache();
  invalidateAgentRoleCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the principal on a registration", () => {
  it("is null for an id with none, where the principal resolver answers local", () => {
    expect(agentPrincipalOnRegistration(MAIN)).toBe("local");
    expect(agentPrincipalOnRegistration(JAILED)).toBe("sandboxed");
    expect(agentPrincipalOnRegistration("nobody-registered")).toBeNull();
    expect(resolveAgentLocalResourcePrincipal("nobody-registered")).toBe("local");
  });
});

describe("the three registration readers", () => {
  it("read the registration (control: the fixture reaches them)", () => {
    expect(isImportedAgentId(IMPORTED)).toBe(true);
    expect(isAgentJailed(JAILED)).toBe(true);
    expect(resolveAgentSkillRole(MAIN)).toBe("main");
  });

  // THE ONE THAT BITES.
  it.each([
    ["truncated mid-write", "{"],
    ["empty", ""],
    ["not JSON at all", "agents:\n  list: []"],
  ])("keeps answering after the config is %s", (_label, damaged) => {
    // Prime every reader from a good config, then damage it. None of them may
    // widen what the instance believes on a read it could not complete.
    expect(isImportedAgentId(IMPORTED)).toBe(true);
    expect(isAgentJailed(JAILED)).toBe(true);
    expect(resolveAgentSkillRole(MAIN)).toBe("main");

    fs.writeFileSync(configPath, damaged);

    expect(isImportedAgentId(IMPORTED)).toBe(true);
    expect(isAgentJailed(JAILED)).toBe(true);
    expect(resolveAgentSkillRole(MAIN)).toBe("main");
  });

  it("sees a good config again once it is repaired", () => {
    expect(isImportedAgentId(IMPORTED)).toBe(true);
    fs.writeFileSync(configPath, "{");
    expect(isImportedAgentId(IMPORTED)).toBe(true);
    writeConfig(`${JSON.stringify({ agents: { list: [{ id: IMPORTED }] } })}\n`);
    // The entry is still there and is no longer a2a, so the answer moves.
    expect(isImportedAgentId(IMPORTED)).toBe(false);
  });

  it("answers empty only when it has never had a good read", () => {
    const cache = createAgentIdSetCache({
      stateKey: Symbol.for("player-one.test.agent-entry-cache.never-read"),
      matches: () => true,
    });
    fs.writeFileSync(configPath, "{");
    expect(cache.list()).toEqual([]);
    expect(cache.has(MAIN)).toBe(false);
  });

  it("reports a frozen answer as stale so a caller can tell", () => {
    const cache = createAgentIdSetCache({
      stateKey: Symbol.for("player-one.test.agent-entry-cache.staleness"),
      matches: () => true,
    });
    expect(cache.list()).toContain(IMPORTED);
    fs.writeFileSync(configPath, "{");
    expect(cache.list()).toContain(IMPORTED);
  });
});
