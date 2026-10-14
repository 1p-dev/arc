/**
 * The permission-modes stamp (planning/exec-approvals/agent-permission-modes.md,
 * section 6): at the first boot of the release each instance writes what it
 * effectively does today as its explicit mode, so nobody is switched into
 * asking, and a new instance starts on Most things.
 *
 * The decision is tested as a pure function over the config and the approvals
 * file, one case per row of the plan's table; the boot half is driven through
 * the common runner exactly as startup drives it, against real files, to pin
 * that it writes `exec-approvals.json` and nothing else (never the operator's
 * config), and that it runs once.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { clearConfigCache, clearConfigSnapshotCache, clearRuntimeConfigSnapshot } from "../config/io.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { resolveExecApprovalsPath, type ExecApprovalsFile } from "../infra/exec-approvals.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { captureEnv, playerOneEnvNamesToClear } from "../test-utils/env.js";
import {
  EXEC_PERMISSION_MODES_MIGRATION_ID,
  createExecPermissionModesMigration,
  decideExecPermissionStamp,
  instanceHasSessionTranscripts,
  migration,
} from "./2026-09-24-exec-permission-modes.js";
import { PLAYER_ONE_MIGRATIONS, playerOneMigrationMarkerKey, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

const config = (value: unknown) => value as PlayerOneConfig;
const approvals = (value: unknown) => value as ExecApprovalsFile;
const EMPTY_APPROVALS = approvals({ version: 1, agents: {} });

/** An agent entry as the config carries it once agent files are composed in. */
const agent = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, workspace: `~/w-${id}`, ...extra });

describe("the stamp for each effective state (section 6's table)", () => {
  it("the implicit host path, which skips the gate, is Everything", () => {
    const stamp = decideExecPermissionStamp({ config: config({}), approvals: EMPTY_APPROVALS, used: true });
    expect(stamp.site).toBe("everything");
    expect(stamp.agents).toEqual({});
  });

  it("stays Everything on the implicit path whatever the gate settings say, since they are never reached (decision 3: mixed takes the side that asks less)", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { ask: "always" } } }),
      approvals: approvals({
        version: 1,
        defaults: { security: "allowlist", ask: "on-miss" },
        // Always answers, left by agents that sometimes name host "gateway".
        agents: { main: { allowlist: [{ id: "a", pattern: "/usr/bin/python3" }] } },
      }),
      used: true,
    });
    expect(stamp.site).toBe("everything");
    expect(stamp.agents).toEqual({});
  });

  it("an explicit gateway host with the default allowlist and ask on a miss is Conservative", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { host: "gateway" } } }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.site).toBe("conservative");
  });

  it("ask always on the gateway host is Conservative", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { host: "gateway", security: "full", ask: "always" } } }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.site).toBe("conservative");
  });

  it("security full on the gateway host is Everything", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { host: "gateway", security: "full" } } }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.site).toBe("everything");
  });

  it("ask off on the gateway host is Everything, from the config or from the approvals file", () => {
    expect(
      decideExecPermissionStamp({
        config: config({ tools: { exec: { host: "gateway", ask: "off" } } }),
        approvals: EMPTY_APPROVALS,
        used: true,
      }).site,
    ).toBe("everything");
    expect(
      decideExecPermissionStamp({
        config: config({ tools: { exec: { host: "gateway" } } }),
        approvals: approvals({ version: 1, defaults: { ask: "off" }, agents: {} }),
        used: true,
      }).site,
    ).toBe("everything");
  });

  it("reads security the way the gate does: the approvals file alone cannot lift the config's allowlist to full", () => {
    // The gate takes the lower of the two (resolveExecHostApprovalContext), so
    // this instance asks on a miss today, and keeps asking.
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { host: "gateway" } } }),
      approvals: approvals({ version: 1, defaults: { security: "full" }, agents: {} }),
      used: true,
    });
    expect(stamp.site).toBe("conservative");
  });

  it("host.example.com's shape (security full in the config, full and off in the approvals file) is Everything", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { security: "full" } }, agents: { defaults: { sandbox: { mode: "off" } } } }),
      approvals: approvals({
        version: 1,
        defaults: { security: "full", ask: "off", askFallback: "full" },
        agents: { pepper: { security: "full", ask: "off" } },
      }),
      used: true,
    });
    expect(stamp).toMatchObject({ site: "everything", agents: {} });
  });
});

describe("agents with their own exec settings", () => {
  it("an agent that names the gateway host on an implicit instance gets its own Conservative", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ agents: { list: [agent("main"), agent("nova", { tools: { exec: { host: "gateway" } } })] } }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.site).toBe("everything");
    expect(stamp.agents).toEqual({ nova: "conservative" });
  });

  it("an agent whose own settings land where the site does gets no mode of its own", () => {
    const stamp = decideExecPermissionStamp({
      config: config({
        agents: { list: [agent("main"), agent("nova", { tools: { exec: { host: "gateway", security: "full" } } })] },
      }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.agents).toEqual({});
  });

  it("an agent's entry in the approvals file counts: ask off there makes it Everything on a Conservative site", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { host: "gateway" } }, agents: { list: [agent("main"), agent("nova")] } }),
      approvals: approvals({ version: 1, agents: { nova: { ask: "off" } } }),
      used: true,
    });
    expect(stamp.site).toBe("conservative");
    expect(stamp.agents).toEqual({ nova: "everything" });
  });

  it("a wildcard entry in the approvals file is part of the site default", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { host: "gateway" } } }),
      approvals: approvals({ version: 1, agents: { "*": { ask: "off" } } }),
      used: true,
    });
    expect(stamp.site).toBe("everything");
  });

  it("a sandboxed agent gets no mode, since its commands run in its jail", () => {
    const stamp = decideExecPermissionStamp({
      config: config({
        agents: { list: [agent("main"), agent("gauge", { sandbox: { mode: "all" } })] },
      }),
      approvals: approvals({ version: 1, agents: { main: { allowlist: [{ id: "a", pattern: "/usr/bin/jq" }] } } }),
      used: true,
    });
    expect(stamp).toMatchObject({ site: "everything", agents: {} });
  });

  it("a sandboxed agent that sets the gateway host runs there, and is stamped for it", () => {
    const stamp = decideExecPermissionStamp({
      config: config({
        agents: {
          list: [agent("main"), agent("gauge", { sandbox: { mode: "all" }, tools: { exec: { host: "gateway" } } })],
        },
      }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.agents).toEqual({ gauge: "conservative" });
  });

  it("an agent whose commands go to the paired computer gets no mode: Sidekick's access level governs it", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ agents: { list: [agent("main"), agent("rider", { tools: { exec: { host: "node" } } })] } }),
      approvals: EMPTY_APPROVALS,
      used: true,
    });
    expect(stamp.agents).toEqual({});
  });
});

describe("a new instance", () => {
  it("starts on Most things when it has never run a session and nothing about exec was set", () => {
    const stamp = decideExecPermissionStamp({ config: config({}), approvals: EMPTY_APPROVALS, used: false });
    expect(stamp).toMatchObject({ site: "most-things", agents: {} });
  });

  it("keeps an explicit exec setting it was provisioned with: never switched into asking", () => {
    const stamp = decideExecPermissionStamp({
      config: config({ tools: { exec: { security: "full", ask: "off" } } }),
      approvals: EMPTY_APPROVALS,
      used: false,
    });
    expect(stamp.site).toBe("everything");
  });

  it("is told apart by its session transcripts, the one sign of use every release has kept", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "exec-permission-modes-used-"));
    try {
      const agentsDir = path.join(root, "agents");
      expect(instanceHasSessionTranscripts(agentsDir)).toBe(false);
      fs.mkdirSync(path.join(agentsDir, "main", "sessions"), { recursive: true });
      fs.writeFileSync(path.join(agentsDir, "main", "sessions", "sessions.json"), "{}");
      expect(instanceHasSessionTranscripts(agentsDir)).toBe(false);
      fs.mkdirSync(path.join(agentsDir, "coder", "sessions"), { recursive: true });
      fs.writeFileSync(path.join(agentsDir, "coder", "sessions", "0b1c.jsonl"), "{}\n");
      expect(instanceHasSessionTranscripts(agentsDir)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("at boot, through the common runner", () => {
  const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
  const envKeys = [
    "HOME",
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_DISABLE_CONFIG_CACHE",
    ...playerOneEnvNamesToClear("PLAYER_ONE_HOME"),
    ...playerOneEnvNamesToClear("PLAYER_ONE_CONFIG_DIR"),
    ...playerOneEnvNamesToClear("PLAYER_ONE_TEST_FAST"),
    ...playerOneEnvNamesToClear("PLAYER_ONE_AGENT_FILES"),
  ];
  let envSnapshot: ReturnType<typeof captureEnv>;
  let root: string;
  let home: string;
  let stateDir: string;
  let configPath: string;
  let lines: string[];
  const log: PlayerOneMigrationLogger = {
    info: (line) => lines.push(line),
    warn: (line) => lines.push(`warn: ${line}`),
  };

  const boot = () => runPlayerOneMigrations({ migrations: [migration], log });
  const stored = () => JSON.parse(fs.readFileSync(resolveExecApprovalsPath(), "utf8")) as ExecApprovalsFile;
  const marked = () =>
    Boolean(
      getPlayerOneDb()
        .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
        .get(playerOneMigrationMarkerKey(EXEC_PERMISSION_MODES_MIGRATION_ID)),
    );

  function writeConfig(value: unknown): void {
    fs.writeFileSync(configPath, `${JSON.stringify(value, null, 2)}\n`);
  }

  function writeAgentFile(id: string, extra: Record<string, unknown> = {}): void {
    const dir = path.join(stateDir, "agents", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: agent(id, extra) }, null, 2)}\n`,
    );
  }

  function writeTranscript(agentId: string): void {
    const dir = path.join(stateDir, "agents", agentId, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "0b1c.jsonl"), '{"type":"session"}\n');
  }

  function writeApprovals(value: unknown): void {
    fs.mkdirSync(path.dirname(resolveExecApprovalsPath()), { recursive: true });
    fs.writeFileSync(resolveExecApprovalsPath(), `${JSON.stringify(value, null, 2)}\n`);
  }

  /** Every file under `dir` by content hash, 1p.db (the runner's own store) left out. */
  function snapshotTree(dir: string): Record<string, string> {
    const rows: Record<string, string> = {};
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (!entry.name.startsWith("1p.db")) {
          rows[path.relative(dir, full)] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        }
      }
    };
    walk(dir);
    return rows;
  }

  beforeEach(() => {
    envSnapshot = captureEnv(envKeys);
    for (const key of envKeys) {
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "exec-permission-modes-boot-"));
    home = path.join(root, "home");
    stateDir = path.join(root, "state");
    configPath = path.join(stateDir, "1p.json");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.HOME = home;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
    // As shipped: agents live in their own files (vitest's default is off).
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    // The config home exists on every running instance; a home with none has
    // a test of its own below.
    fs.mkdirSync(path.dirname(resolveExecApprovalsPath()), { recursive: true });
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
    closePlayerOneDb();
    claimGatewayProcessOwnership();
    lines = [];
  });

  afterEach(() => {
    delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
    closePlayerOneDb();
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
    envSnapshot.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is registered with the common runner", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(EXEC_PERMISSION_MODES_MIGRATION_ID);
    expect(migration.id).toBe(EXEC_PERMISSION_MODES_MIGRATION_ID);
  });

  it("stamps a used instance from its real files, keeps every allow entry, and writes nothing but exec-approvals.json", () => {
    writeConfig({ agents: { defaults: {} } });
    writeAgentFile("main");
    writeAgentFile("nova", { tools: { exec: { host: "gateway" } } });
    writeAgentFile("gauge", { sandbox: { mode: "all" } });
    writeTranscript("main");
    writeApprovals({
      version: 1,
      socket: { path: "~/.1p/exec-approvals.sock", token: "fixture-token" },
      defaults: {},
      agents: { main: { allowlist: [{ id: "keep-me", pattern: "/usr/bin/jq", lastUsedAt: 1 }] } },
    });
    const approvalsBefore = fs.readFileSync(resolveExecApprovalsPath(), "utf8");
    const stateBefore = snapshotTree(stateDir);
    const homeBefore = snapshotTree(home);

    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: EXEC_PERMISSION_MODES_MIGRATION_ID, outcome: "ran", verified: true }),
    ]);
    expect(marked()).toBe(true);
    const after = stored();
    expect(after.defaults?.mode).toBe("everything");
    expect(after.agents?.nova?.mode).toBe("conservative");
    expect(after.agents?.gauge).toBeUndefined();
    expect(after.agents?.main?.mode).toBeUndefined();
    expect(after.agents?.main?.allowlist).toEqual([{ id: "keep-me", pattern: "/usr/bin/jq", lastUsedAt: 1 }]);
    expect(after.socket).toEqual({ path: "~/.1p/exec-approvals.sock", token: "fixture-token" });
    expect(fs.readFileSync(resolveExecApprovalsPath(), "utf8")).not.toBe(approvalsBefore);

    // The operator's config and agent files are byte for byte what they were:
    // the stamp lives in exec-approvals.json only (section 7), and the old
    // tools.exec keys stay where they are for a rollback.
    expect(snapshotTree(stateDir)).toEqual(stateBefore);
    const approvalsKey = path.relative(home, resolveExecApprovalsPath());
    const withoutApprovals = (rows: Record<string, string>) =>
      Object.fromEntries(Object.entries(rows).filter(([rel]) => rel !== approvalsKey));
    expect(withoutApprovals(snapshotTree(home))).toEqual(withoutApprovals(homeBefore));
    expect(lines.join("\n")).toContain("Everything");
  });

  it("runs once: the second boot reads nothing and writes nothing", () => {
    writeConfig({ agents: { defaults: {} } });
    writeTranscript("main");
    boot();
    const bytes = fs.readFileSync(resolveExecApprovalsPath(), "utf8");
    const stateBefore = snapshotTree(stateDir);
    const homeBefore = snapshotTree(home);

    // Even a changed config cannot re-decide it: the marker holds.
    writeConfig({ agents: { defaults: {} }, tools: { exec: { host: "gateway" } } });
    const configBytes = fs.readFileSync(configPath, "utf8");
    const second = boot();

    expect(second.results.map((result) => result.outcome)).toEqual(["already-marked"]);
    expect(fs.readFileSync(resolveExecApprovalsPath(), "utf8")).toBe(bytes);
    expect(fs.readFileSync(configPath, "utf8")).toBe(configBytes);
    expect(snapshotTree(home)).toEqual(homeBefore);
    expect(Object.keys(snapshotTree(stateDir))).toEqual(Object.keys(stateBefore));
  });

  it("creates the approvals file for a new instance, on Most things (host.example.com had none)", () => {
    writeConfig({ agents: { defaults: {} } });
    expect(fs.existsSync(resolveExecApprovalsPath())).toBe(false);

    boot();

    expect(stored()).toMatchObject({ version: 1, defaults: { mode: "most-things" }, agents: {} });
  });

  it("adopts a file that already carries a site default, and changes nothing in it", () => {
    writeConfig({ agents: { defaults: {} }, tools: { exec: { host: "gateway" } } });
    writeTranscript("main");
    writeApprovals({ version: 1, defaults: { mode: "most-things" }, agents: {} });
    const bytes = fs.readFileSync(resolveExecApprovalsPath(), "utf8");

    const summary = boot();

    expect(summary.results.map((result) => result.outcome)).toEqual(["adopted"]);
    expect(fs.readFileSync(resolveExecApprovalsPath(), "utf8")).toBe(bytes);
    expect(marked()).toBe(true);
  });

  it("leaves an approvals file it cannot read alone, and tries again on the next boot", () => {
    writeConfig({ agents: { defaults: {} } });
    writeTranscript("main");
    fs.mkdirSync(path.dirname(resolveExecApprovalsPath()), { recursive: true });
    fs.writeFileSync(resolveExecApprovalsPath(), "{ not json");

    const summary = boot();

    expect(summary.results.map((result) => result.outcome)).toEqual(["failed"]);
    expect(fs.readFileSync(resolveExecApprovalsPath(), "utf8")).toBe("{ not json");
    expect(marked()).toBe(false);
  });

  it("stamps a fresh install under the Player One name where it lives, and grows no ~/.1p", () => {
    // The store resolves the file under the config home, so a home with
    // neither spelling gets ~/.1p, the name a fresh install has (the
    // 171-jump fresh-install pin holds the same for the whole boot).
    writeConfig({ agents: { defaults: {} } });
    fs.rmSync(path.join(home, ".1p"), { recursive: true, force: true });
    fs.rmSync(path.join(home, ".1p"), { recursive: true, force: true });

    const summary = boot();

    expect(summary.results.map((result) => result.outcome)).toEqual(["ran"]);
    expect(resolveExecApprovalsPath()).toBe(path.join(home, ".1p", "exec-approvals.json"));
    expect(stored().defaults?.mode).toBe("most-things");
    expect(fs.existsSync(path.join(home, ".1p"))).toBe(false);
  });

  it("decides from the config it is given, so the decision and the boot cannot drift apart", () => {
    const injected = createExecPermissionModesMigration({
      loadConfig: () => config({ tools: { exec: { host: "gateway" } } }),
      used: () => true,
    });

    runPlayerOneMigrations({ migrations: [injected], log });

    expect(stored().defaults?.mode).toBe("conservative");
  });
});
