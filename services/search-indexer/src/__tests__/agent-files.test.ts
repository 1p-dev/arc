import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { GatewayReaderHttpError, type GatewayHistoryReader } from "../gateway-client.js";
import { readAgentRoster } from "../agent-roster.js";
import { createServer } from "../server.js";
import { readPlayerOneSkillDocuments } from "../sources/player-one.js";

/**
 * Agents as the runtime has kept them since 2026-06-11: one file per agent,
 * `<state>/agents/<id>/agent.json` shaped `{ schemaVersion: 1, agent }`, a
 * `.deleted` tombstone where one was deleted, and a 1p.json that carries no
 * `agents.list` at all. The indexer read only the list and always added
 * `main`, so on mai (41 agents) and host.example.com (15) it indexed one empty
 * `agent:main` and nothing else.
 *
 * The runtime side of the same rule is pinned by
 * runtime/src/config/agent-files.search-indexer-contract.test.ts, which runs
 * this service's reader over files the runtime's own writers made.
 */

type Fixture = {
  root: string;
  stateDir: string;
  configPath: string;
  configHome: string;
  db: Database;
  server: ReturnType<typeof createServer>;
};

const tempDirs = new Set<string>();
const openServers = new Set<ReturnType<typeof createServer>>();
const openDbs = new Set<Database>();

afterEach(async () => {
  for (const server of openServers) {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  openServers.clear();
  for (const db of openDbs) db.close();
  openDbs.clear();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

/** No sessions: these tests are about the agents and skills sources only. */
const emptyGateway: GatewayHistoryReader = {
  listCatalogPage: async () => ({ sessions: [], searchableMarks: true as const }),
  getCatalogSession: async () => null,
  readHistoryPage: async () => {
    throw new Error("this fixture serves no sessions");
  },
  readReports: async () => {
    throw new Error("this fixture serves no sessions");
  },
};

/** A state dir in agent-files mode: 1p.json has `agents` but no `list`, as on both hosts. */
function createFixture(
  playerOneConfig: unknown = { agents: { defaults: {} } },
  gatewayReader: GatewayHistoryReader = emptyGateway,
): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-agents-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const configHome = path.join(root, "config-home");
  fs.mkdirSync(path.join(configHome, "skills"), { recursive: true });
  const configPath = path.join(stateDir, "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(playerOneConfig));
  const db = openDatabase(path.join(root, "search.db"));
  ensureSchema(db);
  openDbs.add(db);
  const config: SearchIndexerConfig = {
    port: 0,
    apiKey: "",
    dbPath: path.join(root, "search.db"),
    gatewayUrl: "http://gateway:18789",
    gatewayApiKeyFile: path.join(root, "history-read.token"),
    gatewayRequestTimeoutMs: 1_000,
    sessionPaceMs: 0,
    playerOneConfigPath: configPath,
    playerOneStateDir: stateDir,
    playerOneConfigHome: configHome,
    pluginDbPath: path.join(root, "missing-plugin.db"),
    workspaceBasePath: path.join(root, "workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
  };
  const server = createServer({ config, db, gatewayReader });
  openServers.add(server);
  return { root, stateDir, configPath, configHome, db, server };
}

/** Write one registration file the way the runtime's serializeAgentFile does. */
function writeAgent(fixture: Fixture, id: string, agent: Record<string, unknown> = { id }): void {
  const dir = path.join(fixture.stateDir, "agents", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent }, null, 2)}\n`);
}

/** Delete one agent the way the runtime's deleteAgentEntryFile does: unlink, then tombstone. */
function deleteAgent(fixture: Fixture, id: string): void {
  const dir = path.join(fixture.stateDir, "agents", id);
  fs.rmSync(path.join(dir, "agent.json"), { force: true });
  fs.rmSync(path.join(dir, "profile.json"), { force: true });
  fs.writeFileSync(path.join(dir, ".deleted"), `${new Date().toISOString()}\n`);
}

function writeRawAgentFile(fixture: Fixture, dirName: string, text: string): void {
  const dir = path.join(fixture.stateDir, "agents", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.json"), text);
}

function writeProfile(fixture: Fixture, id: string, profile: Record<string, unknown>): void {
  fs.writeFileSync(path.join(fixture.stateDir, "agents", id, "profile.json"), JSON.stringify(profile));
}

function writeSkill(root: string, name: string): void {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(
    path.join(root, name, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${name} fixture.`, "---", "", `Body of ${name}.`, ""].join("\n"),
  );
}

/** Agent documents by scope key (the stored doc_id is a hash of `agent:<id>`). */
function agentDocs(db: Database): Array<{ scope_key: string; title: string; body: string }> {
  return db.prepare(
    "SELECT scope_key, title, body FROM search_documents WHERE type = 'agent' ORDER BY scope_key",
  ).all() as Array<{ scope_key: string; title: string; body: string }>;
}

function agentDocIds(db: Database): string[] {
  return agentDocs(db).map((row) => row.scope_key);
}

function skillDocs(db: Database): Array<{ scope_key: string; title: string; body: string }> {
  return db.prepare(
    "SELECT scope_key, title, body FROM search_documents WHERE type = 'skill' ORDER BY scope_key",
  ).all() as Array<{ scope_key: string; title: string; body: string }>;
}

function skillDocIds(db: Database): string[] {
  return db.prepare("SELECT scope_key FROM search_documents WHERE type = 'skill' ORDER BY scope_key")
    .all()
    .map((row) => String(row.scope_key));
}

function latestRun(db: Database): { status: string; error_count: number; error_text: string | null } {
  return db.prepare(
    "SELECT status, error_count, error_text FROM search_sync_runs ORDER BY rowid DESC LIMIT 1",
  ).get() as { status: string; error_count: number; error_text: string | null };
}

async function postScope(
  server: ReturnType<typeof createServer>,
  scope: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  if (!server.listening) await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/ingest/reindex-scope`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope }),
  });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

describe("agents registered by file", () => {
  it("indexes every agent the runtime registers, and no tombstoned or sessions-only dir", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha", {
      id: "alpha",
      name: "Alpha",
      identity: { name: "Al", theme: "lighthouse keeper" },
    });
    writeAgent(fixture, "beta", {
      id: "beta",
      // Registration config that must never reach the full-text index.
      sandbox: { docker: { env: { API_TOKEN: "do-not-index-7731" } } }, // secret-scan-ok: fake token, the fixture proves it is never indexed
    });
    writeProfile(fixture, "beta", {
      agentId: "beta",
      description: "Reconciles harbour ledgers",
      capabilities: ["bookkeeping"],
      searchKeywords: ["ledger"],
    });
    writeAgent(fixture, "gamma");
    deleteAgent(fixture, "gamma");
    // An old agent dir that holds only sessions has no registration at all.
    fs.mkdirSync(path.join(fixture.stateDir, "agents", "legacy", "sessions"), { recursive: true });

    await fixture.server.runFullReindex();

    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    const [alpha, beta] = agentDocs(fixture.db);
    expect(alpha?.title).toBe("Alpha");
    expect(alpha?.body).toContain("lighthouse keeper");
    expect(beta?.title).toBe("beta");
    expect(beta?.body).toContain("Reconciles harbour ledgers");
    expect(beta?.body).toContain("bookkeeping");
    expect(beta?.body).toContain("ledger");
    expect(beta?.body).not.toContain("do-not-index-7731");
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 0, error_text: null });
  });

  it("indexes the bootstrap main only while no agent is registered", async () => {
    const fixture = createFixture();

    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:main"]);

    writeAgent(fixture, "alpha");
    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha"]);
  });

  it("names each bad agent file in the run, indexes the rest, and still finishes", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha");
    writeRawAgentFile(fixture, "broken", "{ half-written sentinel-5521");
    writeRawAgentFile(fixture, "nowrapper", JSON.stringify({ schemaVersion: 1 }));
    writeAgent(fixture, "mismatch", { id: "someone-else" });

    await expect(fixture.server.runFullReindex()).resolves.toMatchObject({ ok: true });

    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha"]);
    const run = latestRun(fixture.db);
    expect(run.status).toBe("done");
    // Every bad file is counted and, with no session to leave room for, named.
    expect(run.error_count).toBe(3);
    expect(run.error_text).toContain("agent_file_invalid:broken:invalid_json");
    expect(run.error_text).toContain("agent_file_invalid:mismatch:id_mismatch");
    expect(run.error_text).toContain("agent_file_invalid:nowrapper:missing_agent");
    expect(run.error_text).not.toContain("more");
    // The run row names the file, never what is in it.
    expect(run.error_text).not.toContain("sentinel-5521");
    expect(readAgentRoster({ stateDir: fixture.stateDir }).issues).toEqual([
      "agent_file_invalid:broken:invalid_json",
      "agent_file_invalid:mismatch:id_mismatch",
      "agent_file_invalid:nowrapper:missing_agent",
    ]);
  });

  it("leaves the sessions room in the run summary, however many agent files are bad", async () => {
    // Agents are read before sessions and a run keeps five error samples, first
    // come first kept. Six bad files used to take all five, so the session that
    // failed to index showed only as "+N more".
    const goneSession = "agent:alpha:gone-session";
    const fixture = createFixture(undefined, {
      ...emptyGateway,
      listCatalogPage: async () => ({
        searchableMarks: true as const,
        sessions: [{
          sessionKey: goneSession,
          sessionId: "gone-session",
          updatedAt: 1,
          rev: "1",
          reportsRev: "1",
          lineage: null,
          title: null,
          excluded: false,
          publicChat: false,
        }],
      }),
      readHistoryPage: async (sessionKey) => {
        throw new GatewayReaderHttpError(404, `/sessions/${encodeURIComponent(sessionKey)}/history`);
      },
    });
    writeAgent(fixture, "alpha");
    for (const n of [1, 2, 3, 4, 5, 6]) writeRawAgentFile(fixture, `bad${n}`, "{ half-written");

    await expect(fixture.server.runDeltaReindex()).resolves.toMatchObject({ ok: true });

    const run = latestRun(fixture.db);
    expect(run.status).toBe("done");
    expect(run.error_count).toBe(7);
    // Four of the five samples are left to the bad files, and the session has the last.
    expect(run.error_text).toContain("agent_file_invalid:bad4:invalid_json");
    expect(run.error_text).not.toContain("agent_file_invalid:bad5");
    expect(run.error_text).toContain(goneSession);
    expect(run.error_text).toContain("+2 more");
  });

  it("does not follow a symlinked agent directory out of the state dir, as the runtime does not", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha");
    const outside = path.join(fixture.root, "outside", "intruder");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, "agent.json"),
      JSON.stringify({ schemaVersion: 1, agent: { id: "intruder", name: "Intruder" } }),
    );
    fs.symlinkSync(outside, path.join(fixture.stateDir, "agents", "intruder"), "dir");

    await fixture.server.runFullReindex();

    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha"]);
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 0 });
  });

  it("keeps a failed agent's last good document, drops a deleted agent's, and clears on repair", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha");
    writeAgent(fixture, "beta", { id: "beta", name: "Beta" });
    writeAgent(fixture, "gamma");
    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta", "agent:gamma"]);

    writeRawAgentFile(fixture, "beta", "{ half-written");
    deleteAgent(fixture, "gamma");
    await fixture.server.runDeltaReindex();

    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    expect(agentDocs(fixture.db)[1]?.title).toBe("Beta");
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 1 });
    expect(latestRun(fixture.db).error_text).toContain("agent_file_invalid:beta:invalid_json");

    writeAgent(fixture, "beta", { id: "beta", name: "Beta, repaired" });
    await fixture.server.runDeltaReindex();

    expect(agentDocs(fixture.db)[1]?.title).toBe("Beta, repaired");
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 0, error_text: null });
  });

  it("keeps every last good document when no agent file can be used, rather than indexing a bare main", async () => {
    // With every agent.json broken the runtime falls back to its bootstrap
    // `main`, which has no entry. Indexing that replaced main's real document
    // with an empty one titled "main".
    const fixture = createFixture();
    writeAgent(fixture, "main", { id: "main", name: "Main Real", identity: { theme: "harbour pilot" } });
    writeAgent(fixture, "beta", { id: "beta", name: "Beta" });
    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:beta", "agent:main"]);

    writeRawAgentFile(fixture, "main", "{ half-written");
    writeRawAgentFile(fixture, "beta", "{ half-written");
    await expect(fixture.server.runDeltaReindex()).resolves.toMatchObject({ ok: true });

    expect(agentDocIds(fixture.db)).toEqual(["agent:beta", "agent:main"]);
    const main = agentDocs(fixture.db).find((row) => row.scope_key === "agent:main");
    expect(main?.title).toBe("Main Real");
    expect(main?.body).toContain("harbour pilot");
    expect(agentDocs(fixture.db).find((row) => row.scope_key === "agent:beta")?.title).toBe("Beta");
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 2 });
    expect(latestRun(fixture.db).error_text).toContain("agent_file_invalid:main:invalid_json");
  });

  // Root reads a file whatever its mode, so there is nothing to test as root.
  it.skipIf(process.getuid?.() === 0)("keeps the last good document of an agent whose file cannot be read", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha", { id: "alpha", name: "Alpha" });
    writeAgent(fixture, "beta");
    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);

    const alphaFile = path.join(fixture.stateDir, "agents", "alpha", "agent.json");
    fs.chmodSync(alphaFile, 0o000);
    try {
      await expect(fixture.server.runDeltaReindex()).resolves.toMatchObject({ ok: true });
    } finally {
      fs.chmodSync(alphaFile, 0o644);
    }

    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    expect(agentDocs(fixture.db)[0]?.title).toBe("Alpha");
    const run = latestRun(fixture.db);
    expect(run).toMatchObject({ status: "done", error_count: 1 });
    expect(run.error_text).toContain("agent_file_invalid:alpha:unreadable_EACCES");
  });

  it("fails nothing and deletes nothing when 1p.json or the agents dir cannot be read", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha");
    writeAgent(fixture, "beta");
    writeSkill(path.join(fixture.configHome, "skills"), "managed-one");
    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    expect(skillDocIds(fixture.db)).toEqual(["skill:managed-one"]);

    const goodConfig = fs.readFileSync(fixture.configPath, "utf8");
    fs.writeFileSync(fixture.configPath, "{ not: json5 at all");
    await expect(fixture.server.runDeltaReindex()).resolves.toMatchObject({ ok: true });

    expect(latestRun(fixture.db).status).toBe("done");
    // Named by its code alone: the parser's message can quote the file.
    expect(latestRun(fixture.db).error_text).toContain("source_failed:agents:player_one_config_unreadable");
    expect(latestRun(fixture.db).error_text).toContain("source_failed:skills:player_one_config_unreadable");
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    expect(skillDocIds(fixture.db)).toEqual(["skill:managed-one"]);

    fs.writeFileSync(fixture.configPath, goodConfig);
    const agentsDir = path.join(fixture.stateDir, "agents");
    fs.renameSync(agentsDir, `${agentsDir}.moved`);
    fs.writeFileSync(agentsDir, "not a directory");
    await expect(fixture.server.runDeltaReindex()).resolves.toMatchObject({ ok: true });

    expect(latestRun(fixture.db).status).toBe("done");
    expect(latestRun(fixture.db).error_text).toContain("source_failed:agents:agents_dir_unreadable");
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    expect(skillDocIds(fixture.db)).toEqual(["skill:managed-one"]);
  });

  it("still indexes agents kept in 1p.json agents.list, the file winning by id", async () => {
    const fixture = createFixture({
      agents: {
        list: [
          { id: "main", default: true, name: "Main" },
          { id: "listed", name: "From the list" },
        ],
      },
    });
    writeAgent(fixture, "listed", { id: "listed", name: "From the file" });
    writeAgent(fixture, "zeta");

    await fixture.server.runFullReindex();

    expect(agentDocIds(fixture.db)).toEqual(["agent:listed", "agent:main", "agent:zeta"]);
    expect(agentDocs(fixture.db).find((row) => row.scope_key === "agent:listed")?.title).toBe("From the file");
  });

  it("applies the same rules through the agents scope endpoint, never wiping the corpus", async () => {
    const fixture = createFixture();
    writeAgent(fixture, "alpha");
    writeAgent(fixture, "beta", { id: "beta", name: "Beta" });
    writeAgent(fixture, "gamma");

    const first = await postScope(fixture.server, "agents");
    expect(first.json).toMatchObject({ ok: true, indexed: 3 });
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta", "agent:gamma"]);

    writeRawAgentFile(fixture, "beta", "{ half-written");
    deleteAgent(fixture, "gamma");
    const second = await postScope(fixture.server, "agents");

    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ ok: true, deleted: 1 });
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    expect(agentDocs(fixture.db)[1]?.title).toBe("Beta");
    const run = latestRun(fixture.db);
    expect(run).toMatchObject({ status: "done", error_count: 1 });
    expect(run.error_text).toContain("agent_file_invalid:beta:invalid_json");
  });

  it("keeps an agent created while an hourly run reads its sessions", async () => {
    // The hourly run reads the roster first and then spends minutes on the
    // sessions. An agent created in that time is indexed by the runtime's own
    // scope=agents post, and the run's orphan sweep must not then delete it.
    let atSessions!: () => void;
    const reachedSessions = new Promise<void>((resolve) => {
      atSessions = resolve;
    });
    let releaseSessions!: () => void;
    const sessionsReleased = new Promise<void>((resolve) => {
      releaseSessions = resolve;
    });
    const fixture = createFixture(undefined, {
      ...emptyGateway,
      listCatalogPage: async () => {
        atSessions();
        await sessionsReleased;
        return { sessions: [], searchableMarks: true as const };
      },
    });
    writeAgent(fixture, "alpha");

    const hourly = fixture.server.runDeltaReindex();
    await reachedSessions;
    writeAgent(fixture, "newcomer");
    const posted = await postScope(fixture.server, "agents");
    expect(posted.json).toMatchObject({ ok: true, indexed: 2 });
    releaseSessions();

    expect(await hourly).toMatchObject({ ok: true, deleted: 0 });
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:newcomer"]);
  });

  it("names an agent or skill whose document cannot be written, keeps what it had, and moves on", async () => {
    // One scope's own write failing (a constraint, a row too big) is that scope's
    // failure, as it is for a workspace or a session: it must not end the hourly
    // run, nor the scope endpoint's.
    const fixture = createFixture();
    writeAgent(fixture, "alpha", { id: "alpha", name: "Alpha" });
    writeAgent(fixture, "beta", { id: "beta", name: "Beta" });
    writeSkill(path.join(fixture.configHome, "skills"), "managed-one");
    writeSkill(path.join(fixture.configHome, "skills"), "managed-two");
    await fixture.server.runDeltaReindex();
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);

    for (const [name, scopeKey] of [["agent", "agent:alpha"], ["skill", "skill:managed-one"]]) {
      for (const event of ["INSERT", "UPDATE"]) {
        fixture.db.exec(`
          CREATE TRIGGER refuse_${name}_${event.toLowerCase()} BEFORE ${event} ON search_documents
          WHEN NEW.scope_key = '${scopeKey}'
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `);
      }
    }
    writeAgent(fixture, "alpha", { id: "alpha", name: "Alpha, renamed" });
    writeAgent(fixture, "beta", { id: "beta", name: "Beta, renamed" });
    writeAgent(fixture, "gamma");

    const hourly = await fixture.server.runFullReindex();

    expect(hourly.ok).toBe(true);
    const run = latestRun(fixture.db);
    expect(run).toMatchObject({ status: "done", error_count: 2 });
    expect(run.error_text).toContain("SQLITE_CONSTRAINT_TRIGGER:agent:alpha");
    expect(run.error_text).toContain("SQLITE_CONSTRAINT_TRIGGER:skill:managed-one");
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta", "agent:gamma"]);
    expect(agentDocs(fixture.db).map((row) => row.title)).toEqual(
      expect.arrayContaining(["Alpha", "Beta, renamed"]),
    );
    expect(skillDocIds(fixture.db)).toEqual(["skill:managed-one", "skill:managed-two"]);

    for (const scope of ["agents", "skills"]) {
      const posted = await postScope(fixture.server, scope);
      expect(posted).toMatchObject({ status: 200, json: { ok: true, deleted: 0, errors: 1 } });
      expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 1 });
    }
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta", "agent:gamma"]);
    expect(skillDocIds(fixture.db)).toEqual(["skill:managed-one", "skill:managed-two"]);
  });

  it("an agents scope run the index database fails records how far it got, not zeros", async () => {
    // Agents are applied in id order: alpha is written and the bad file counted
    // before zulu's write fails the database. The run row says so, as the
    // hourly run's does.
    const fixture = createFixture();
    writeAgent(fixture, "alpha");
    writeAgent(fixture, "zulu");
    writeRawAgentFile(fixture, "broken", "{ half-written");
    fixture.db.exec(`
      CREATE TRIGGER fail_zulu BEFORE INSERT ON search_documents
      WHEN NEW.scope_key = 'agent:zulu'
      BEGIN SELECT json('not json'); END
    `);

    const posted = await postScope(fixture.server, "agents");

    expect(posted.status).toBe(500);
    const run = fixture.db.prepare(
      `SELECT status, processed_count, upserted_count, error_count
         FROM search_sync_runs ORDER BY rowid DESC LIMIT 1`,
    ).get();
    expect(run).toMatchObject({ status: "failed", upserted_count: 1, error_count: 2 });
    expect(Number(run?.processed_count)).toBeGreaterThanOrEqual(1);
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha"]);
  });
});

function readSkillIds(fixture: Fixture): string[] {
  return readPlayerOneSkillDocuments({
    configPath: fixture.configPath,
    stateDir: fixture.stateDir,
    configHome: fixture.configHome,
    homeDir: path.join(fixture.root, "home"),
  }).documents.map((doc) => doc.source_id);
}

describe("skills of agents registered by file", () => {
  it("reads the workspace skills of an agent that exists only as a file", () => {
    const fixture = createFixture();
    const workspace = path.join(fixture.root, "workspaces", "alpha");
    writeSkill(path.join(workspace, "skills"), "alpha-only");
    writeAgent(fixture, "alpha", { id: "alpha", workspace });

    expect(readSkillIds(fixture)).toContain("alpha-only");
  });

  it("gives agents.defaults.workspace to the default agent, which is not always main", () => {
    // The runtime's rule (agent-scope.ts resolveAgentWorkspaceDir). Every other
    // agent with no workspace of its own, main included, gets <state>/workspace-<id>.
    const fixture = createFixture();
    const sharedWorkspace = path.join(fixture.root, "defaults-workspace");
    fs.writeFileSync(fixture.configPath, JSON.stringify({ agents: { defaults: { workspace: sharedWorkspace } } }));
    writeAgent(fixture, "alpha", { id: "alpha", default: true });
    writeAgent(fixture, "main", { id: "main" });
    writeSkill(path.join(sharedWorkspace, "skills"), "defaults-workspace-skill");
    writeSkill(path.join(fixture.stateDir, "workspace-main", "skills"), "main-own-skill");
    writeSkill(path.join(fixture.stateDir, "workspace-alpha", "skills"), "alpha-fallback-skill");

    const ids = readSkillIds(fixture);

    expect(ids).toContain("defaults-workspace-skill");
    expect(ids).toContain("main-own-skill");
    expect(ids).not.toContain("alpha-fallback-skill");
  });

  it("deletes no skill while an agent's file is bad, since its workspace cannot be found", async () => {
    const fixture = createFixture();
    const betaWorkspace = path.join(fixture.root, "workspaces", "beta");
    writeSkill(path.join(fixture.configHome, "skills"), "managed-one");
    writeSkill(path.join(betaWorkspace, "skills"), "beta-only");
    writeAgent(fixture, "alpha");
    writeAgent(fixture, "beta", { id: "beta", name: "Beta", workspace: betaWorkspace });
    await fixture.server.runDeltaReindex();
    expect(skillDocIds(fixture.db)).toEqual(["skill:beta-only", "skill:managed-one"]);

    writeRawAgentFile(fixture, "beta", "{ half-written");
    // New skills still arrive while deletions wait.
    writeSkill(path.join(fixture.configHome, "skills"), "managed-two");
    await expect(fixture.server.runDeltaReindex()).resolves.toMatchObject({ ok: true });

    expect(skillDocIds(fixture.db)).toEqual(["skill:beta-only", "skill:managed-one", "skill:managed-two"]);
    expect(agentDocIds(fixture.db)).toEqual(["agent:alpha", "agent:beta"]);
    // The agent's file is the one error; holding back the skill sweep is not another.
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 1 });

    // Repaired, the sweep runs again and removes what is really gone.
    writeAgent(fixture, "beta", { id: "beta", name: "Beta", workspace: betaWorkspace });
    fs.rmSync(path.join(fixture.configHome, "skills", "managed-one"), { recursive: true });
    await fixture.server.runDeltaReindex();

    expect(skillDocIds(fixture.db)).toEqual(["skill:beta-only", "skill:managed-two"]);
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 0, error_text: null });
  });

  it("applies the same rules through the skills scope endpoint, never wiping the skills", async () => {
    const fixture = createFixture();
    const betaWorkspace = path.join(fixture.root, "workspaces", "beta");
    writeSkill(path.join(fixture.configHome, "skills"), "managed-one");
    writeSkill(path.join(betaWorkspace, "skills"), "beta-only");
    writeAgent(fixture, "beta", { id: "beta", workspace: betaWorkspace });

    const first = await postScope(fixture.server, "skills");
    expect(first.json).toMatchObject({ ok: true, indexed: 2, deleted: 0, errors: 0 });
    expect(skillDocIds(fixture.db)).toEqual(["skill:beta-only", "skill:managed-one"]);
    const managedBody = skillDocs(fixture.db)[1]?.body;

    // A bad agent file: its workspace's skills stay, and the run says why.
    writeRawAgentFile(fixture, "beta", "{ half-written");
    const held = await postScope(fixture.server, "skills");
    expect(held).toMatchObject({ status: 200, json: { ok: true, deleted: 0, errors: 1 } });
    expect(skillDocIds(fixture.db)).toEqual(["skill:beta-only", "skill:managed-one"]);
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 1 });
    expect(latestRun(fixture.db).error_text).toContain("agent_file_invalid:beta:invalid_json");

    // An agents path that cannot be listed: the run finishes and deletes nothing.
    const agentsDir = path.join(fixture.stateDir, "agents");
    fs.renameSync(agentsDir, `${agentsDir}.moved`);
    fs.writeFileSync(agentsDir, "not a directory");
    const unreadable = await postScope(fixture.server, "skills");
    expect(unreadable).toMatchObject({ status: 200, json: { ok: true, deleted: 0, errors: 1 } });
    expect(skillDocIds(fixture.db)).toEqual(["skill:beta-only", "skill:managed-one"]);
    expect(skillDocs(fixture.db)[1]?.body).toBe(managedBody);
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 1 });
    expect(latestRun(fixture.db).error_text).toContain("source_failed:skills:agents_dir_unreadable");

    // Readable again and the agent repaired: what is really gone is removed.
    fs.rmSync(agentsDir);
    fs.renameSync(`${agentsDir}.moved`, agentsDir);
    writeAgent(fixture, "beta", { id: "beta", workspace: betaWorkspace });
    fs.rmSync(path.join(betaWorkspace, "skills", "beta-only"), { recursive: true });
    const swept = await postScope(fixture.server, "skills");
    expect(swept.json).toMatchObject({ ok: true, deleted: 1, errors: 0 });
    expect(skillDocIds(fixture.db)).toEqual(["skill:managed-one"]);
    expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 0, error_text: null });
  });
});
