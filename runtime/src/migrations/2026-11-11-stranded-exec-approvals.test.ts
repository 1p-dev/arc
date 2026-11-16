import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeAgentEntryFileIfChanged } from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { resolveExecApprovals, resolveExecApprovalsPath } from "../infra/exec-approvals.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  createStrandedExecApprovalsMigration,
  STRANDED_EXEC_APPROVALS_CLEARED_EVENT,
  STRANDED_EXEC_APPROVALS_ID,
} from "./2026-11-11-stranded-exec-approvals.js";
import type { KeptAgentsDeps } from "./certainly-gone-agents.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time clear of what deleted agents left in exec-approvals.json,
 * driven through the common runner as boot drives it. The rules it has to
 * hold: only the entries of ids that are certainly gone, never a registered
 * agent's, never the defaults or the shared entries, an entry the CLI set
 * before its agent was added kept for an agent the boot is adding, and once.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME"] as const;
let stateDir: string;
const savedEnv = new Map<string, string | undefined>();
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

const REGISTERED: KeptAgentsDeps = {
  registeredAgentIds: () => ["main", "scout"],
  defaultAgentId: () => "main",
};

function boot(deps: KeptAgentsDeps = REGISTERED) {
  return runPlayerOneMigrations({ migrations: [createStrandedExecApprovalsMigration(deps)], log });
}

/** As the file's own writer serialises it. */
function serialised(file: unknown): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

function writeApprovals(file: unknown): string {
  const text = typeof file === "string" ? file : serialised(file);
  fs.mkdirSync(path.dirname(resolveExecApprovalsPath()), { recursive: true });
  fs.writeFileSync(resolveExecApprovalsPath(), text);
  return text;
}

function readApprovalsText(): string {
  return fs.readFileSync(resolveExecApprovalsPath(), "utf8");
}

function agentKeys(): string[] {
  return Object.keys(JSON.parse(readApprovalsText()).agents);
}

function writeAgentFile(agentId: string, text: string): void {
  fs.mkdirSync(path.join(stateDir, "agents", agentId), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "agents", agentId, "agent.json"), text);
}

function clearedLines(): string[] {
  return lines.filter((line) => line.includes(STRANDED_EXEC_APPROVALS_CLEARED_EVENT));
}

const WIDE = {
  mode: "everything",
  allowlist: [
    { id: "a1", pattern: "/usr/bin/rm", lastUsedAt: 1 },
    { id: "a2", pattern: "/usr/bin/curl", lastUsedAt: 2 },
  ],
};

/** An instance that has deleted agents, with every kind of entry that must stay. */
function seedInstance() {
  writeAgentFile("scout", JSON.stringify({ schemaVersion: 1, agent: { id: "scout" } }));
  // Its registration fails its schema, so this boot's list does not have it.
  writeAgentFile("broken", "{ not json");
  const file = {
    version: 1,
    socket: { path: "/run/player-one/exec-approvals.sock", token: "socket-token" },
    // Not in the order a normalised write puts them, and with no ids on the
    // `*` entry's commands: a normalised write would change both.
    defaults: { mode: "most-things", ask: "on-miss", security: "allowlist" },
    agents: {
      "*": { allowlist: [{ pattern: "/usr/bin/uptime" }] },
      main: { mode: "conservative" },
      default: { allowlist: [{ pattern: "/usr/bin/date" }] },
      scout: { mode: "most-things", allowlist: [{ id: "s1", pattern: "/usr/bin/git" }] },
      Scout: { allowlist: [{ id: "s2", pattern: "/usr/bin/rg" }] },
      broken: { mode: "everything" },
      // A built-in agent: core provisioning, after the migrations, registers it when it is missing.
      general: { allowlist: [{ id: "g1", pattern: "/usr/bin/jq" }] },
      "gone-1": WIDE,
      "gone-2": { allowlist: [{ id: "b1", pattern: "/usr/bin/ssh", blocked: true }] },
      "gone-3": { mode: "most-things" },
    },
  };
  writeApprovals(file);
  return file;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "stranded-exec-approvals-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  // The config home, where the approvals file is, under this test's directory.
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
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
});

describe("the one-time clear of stranded exec approvals", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(STRANDED_EXEC_APPROVALS_ID);
  });

  it("removes the entries of ids that are not registered and have no agent.json, and names them", () => {
    seedInstance();
    expect(resolveExecApprovals("gone-1").permission).toEqual({ mode: "everything", source: "agent" });

    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: STRANDED_EXEC_APPROVALS_ID, outcome: "ran", verified: true }),
    ]);
    expect(agentKeys().filter((key) => key.startsWith("gone-"))).toEqual([]);
    // The next agent of the id follows the site's mode with none of the commands.
    const next = resolveExecApprovals("gone-1");
    expect(next.permission).toEqual({ mode: "most-things", source: "site" });
    expect(next.allowlist.map((entry) => entry.pattern)).toEqual(["/usr/bin/uptime"]);
    expect(clearedLines()).toEqual([
      expect.stringContaining(
        `evt=${STRANDED_EXEC_APPROVALS_CLEARED_EVENT} entries=3 modes=2 commands=3 agents=gone-1,gone-2,gone-3`,
      ),
    ]);
    // The commands themselves never reach the log.
    expect(lines.join("\n")).not.toContain("/usr/bin/");
  });

  it("keeps the entry of every agent that is not certainly gone: registered in either spelling, with an agent.json, built in or the default", () => {
    const before = seedInstance();
    // The default agent of this instance has no registration of its own.
    writeApprovals({ ...before, agents: { ...before.agents, ready: { mode: "everything" } } });

    boot({ registeredAgentIds: () => ["scout"], defaultAgentId: () => "ready" });

    expect(agentKeys()).toEqual(["*", "main", "default", "scout", "Scout", "broken", "general", "ready"]);
  });

  it("writes back the defaults, the socket and the shared entries as they were read, not normalised", () => {
    const before = seedInstance();

    boot();

    const { "gone-1": _1, "gone-2": _2, "gone-3": _3, ...kept } = before.agents;
    expect(readApprovalsText()).toBe(serialised({ ...before, agents: kept }));
  });

  it("keeps an entry the CLI set before its agent was added, for an agent added as this boot runs", () => {
    // As `approvals allowlist add --agent <id>` writes one, for ids not yet registered.
    const preset = { allowlist: [{ pattern: "/usr/bin/make", lastUsedAt: 5 }] };
    writeApprovals({ version: 1, agents: { coordinator: preset, nova: preset, later: preset } });

    boot({
      registeredAgentIds: () => {
        const read = ["main"];
        // The CLI's `agents add` in another process writes nova's
        // registration after the list was read.
        writeAgentFile("nova", JSON.stringify({ schemaVersion: 1, agent: { id: "nova" } }));
        return read;
      },
      defaultAgentId: () => "main",
    });

    // Core provisioning registers the coordinator after the migrations; nova's file is on disk.
    expect(agentKeys()).toEqual(["coordinator", "nova"]);
    // An agent added only after this boot cannot be told from a deleted one: the line names it.
    expect(clearedLines()).toEqual([expect.stringContaining("entries=1 modes=0 commands=1 agents=later:")]);
  });

  it("runs once: a second boot reads nothing and writes nothing, also when entries have been stranded again", () => {
    const before = seedInstance();
    expect(boot().results[0]?.outcome).toBe("ran");
    const stranded = writeApprovals({ ...before, agents: { ...before.agents, "gone-again": WIDE } });
    lines = [];
    const rename = vi.spyOn(fs, "renameSync");

    expect(boot().results[0]?.outcome).toBe("already-marked");

    expect(readApprovalsText()).toBe(stranded);
    expect(rename).not.toHaveBeenCalled();
    expect(clearedLines()).toEqual([]);
  });

  it("changes nothing when it is run a second time by itself", () => {
    seedInstance();
    const migration = createStrandedExecApprovalsMigration(REGISTERED);
    const context = { db: undefined as never, log };
    expect(migration.verify(context)).toBe(false);
    migration.run(context);
    const once = readApprovalsText();

    migration.run(context);

    expect(readApprovalsText()).toBe(once);
    expect(migration.verify(context)).toBe(true);
    expect(lines.at(-1)).toContain("entries=0 ");
  });

  it.each([
    ["cannot be read", { ...REGISTERED, registeredAgentIds: () => null }, /could not be read/],
    ["read as no agent at all", { ...REGISTERED, registeredAgentIds: () => [] }, /no agent at all/],
  ])("waits while the registrations %s: nothing is removed and no marker is written", (_name, deps, reason) => {
    const seeded = serialised(seedInstance());

    expect(boot(deps).results).toEqual([
      expect.objectContaining({ outcome: "deferred", deferredBecause: expect.stringMatching(reason) }),
    ]);
    expect(readApprovalsText()).toBe(seeded);
    // The next boot, with the registrations back, does the work.
    expect(boot().results[0]?.outcome).toBe("ran");
    expect(agentKeys()).toContain("scout");
    expect(agentKeys()).not.toContain("gone-1");
  });

  it.each([
    ["cannot be parsed", '{"version":1,"agents":{"gone-1":{"mode":"everything"}}'],
    ["is not version 1", serialised({ version: 2, agents: { "gone-1": { mode: "everything" } } })],
  ])("waits while the approvals file %s, and does not write over it or call it done", (_name, text) => {
    writeApprovals(text);

    expect(boot().results).toEqual([
      expect.objectContaining({ outcome: "deferred", deferredBecause: expect.stringMatching(/cannot be read/) }),
    ]);

    expect(readApprovalsText()).toBe(text);
  });

  it("is done at once on an instance with no entry of an agent's own, or no file, whatever the registrations read as", () => {
    const unreadable = { ...REGISTERED, registeredAgentIds: () => null };
    expect(createStrandedExecApprovalsMigration(unreadable).verify({ db: undefined as never, log })).toBe(true);
    expect(fs.existsSync(resolveExecApprovalsPath())).toBe(false);
    const before = writeApprovals({
      version: 1,
      defaults: { mode: "most-things" },
      agents: { "*": { allowlist: [{ pattern: "/usr/bin/uptime" }] }, main: { mode: "everything" } },
    });

    expect(boot(unreadable).results).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(readApprovalsText()).toBe(before);
    expect(clearedLines()).toEqual([]);
  });

  it("treats a key that is a path or an object's own name as an id like any other: looked up, never followed", () => {
    // A hand edit or an older build can have left any key. Each is only ever
    // tested for an agent.json, and stays a key of the file when it is kept.
    writeAgentFile("scout", "{}");
    writeApprovals(
      '{"version":1,"agents":{"__proto__":{"mode":"everything"},"constructor":{},"../../outside":{},"scout":{}}}\n',
    );
    const outside = path.join(stateDir, "..", `outside-${path.basename(stateDir)}`);

    expect(boot().results[0]?.outcome).toBe("ran");

    expect(agentKeys()).toEqual(["scout"]);
    expect(fs.existsSync(outside)).toBe(false);
    expect(clearedLines()).toEqual([expect.stringContaining("entries=3 modes=1 commands=0")]);
  });

  it("reads who is registered as boot does, from the config and the agents' own files: the registered migration, nothing handed to it", () => {
    const registered = PLAYER_ONE_MIGRATIONS.filter((entry) => entry.id === STRANDED_EXEC_APPROVALS_ID);
    expect(registered).toHaveLength(1);
    const configPath = path.join(stateDir, "1p.json");
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only");
    vi.stubEnv("PLAYER_ONE_DISABLE_CONFIG_CACHE", "1");
    const forgetConfig = () => {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearConfigSnapshotCache();
    };
    try {
      expect(writeAgentEntryFileIfChanged({ id: "ready", default: true })).toBe(true);
      expect(writeAgentEntryFileIfChanged({ id: "scout" })).toBe(true);
      writeApprovals({ version: 1, agents: { ready: WIDE, scout: WIDE, "gone-1": WIDE } });

      // A config that cannot be read: nobody can be called gone, so it waits.
      fs.writeFileSync(configPath, "{ not json");
      forgetConfig();
      expect(runPlayerOneMigrations({ migrations: registered, log }).results).toEqual([
        expect.objectContaining({ outcome: "deferred", deferredBecause: expect.stringMatching(/could not be read/) }),
      ]);
      expect(agentKeys()).toEqual(["ready", "scout", "gone-1"]);

      fs.writeFileSync(configPath, "{}\n");
      forgetConfig();
      expect(runPlayerOneMigrations({ migrations: registered, log }).results).toEqual([
        expect.objectContaining({ id: STRANDED_EXEC_APPROVALS_ID, outcome: "ran", verified: true }),
      ]);
      expect(agentKeys()).toEqual(["ready", "scout"]);
    } finally {
      vi.unstubAllEnvs();
      forgetConfig();
    }
  });
});
