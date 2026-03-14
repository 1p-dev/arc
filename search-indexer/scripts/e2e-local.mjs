import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import mysql from "mysql2/promise";

const require = createRequire(import.meta.url);
const { DatabaseSync } = (() => {
  try {
    return require("node:sqlite");
  } catch {
    const BetterSqlite3 = require("better-sqlite3");
    return {
      DatabaseSync: class BetterSqliteShim {
        constructor(filePath) {
          this.db = new BetterSqlite3(filePath);
        }

        exec(sql) {
          this.db.exec(sql);
        }

        prepare(sql) {
          return this.db.prepare(sql);
        }

        close() {
          this.db.close();
        }
      },
    };
  }
})();

const MYSQL_CONTAINER = `agency-search-e2e-mysql-${Date.now()}`;
const MEILI_CONTAINER = `agency-search-e2e-meili-${Date.now()}`;
const MYSQL_PORT = 33306;
const MEILI_PORT = 37700;
const INDEXER_PORT = 34318;
const INDEX_NAME = "global_search_e2e";
const API_KEY = "e2e-api-key";
const MEILI_KEY = "e2e-meili-key";
const MYSQL_ROOT_PASSWORD = "rootpass";
const MYSQL_DB = "agency_search_e2e";

const INITIAL = {
  job: "job-alpha-proof",
  task: "task-beta-proof",
  workspaceFile: "workspace-gamma-proof",
  agent: "agent-delta-proof",
  skill: "skill-epsilon-proof",
  session: "session-zeta-proof",
};

const UPDATED = {
  job: "job-alpha-proof-updated",
  task: "task-beta-proof-updated",
  workspaceFile: "workspace-gamma-proof-updated",
  agent: "agent-delta-proof-updated",
  skill: "skill-epsilon-proof-updated",
  session: "session-zeta-proof-updated",
};

async function main() {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "agency-search-e2e-"));
  const cleanup = [];
  let indexerProcess = null;

  try {
    const fixture = await createFixture(tempRoot);

    await startContainers();
    cleanup.push(() => stopContainer(MEILI_CONTAINER));
    cleanup.push(() => stopContainer(MYSQL_CONTAINER));

    await waitForMeili();
    await waitForMySql();
    await ensureDatabase();

    indexerProcess = startIndexer(fixture);
    cleanup.push(async () => {
      if (!indexerProcess) return;
      indexerProcess.kill();
      await onceExit(indexerProcess).catch(() => undefined);
    });
    await waitForIndexer();

    const status = await getJson(`http://127.0.0.1:${INDEXER_PORT}/admin/status`);
    assert(status.ok === true, "indexer status endpoint failed");

    const initialReindex = await postJson(`http://127.0.0.1:${INDEXER_PORT}/admin/reindex/full`, {}, API_KEY);
    assert(initialReindex.ok === true, "initial full reindex failed");
    console.log(JSON.stringify({ phase: "initial-reindex", initialReindex }, null, 2));

    const unchangedReindex = await postJson(`http://127.0.0.1:${INDEXER_PORT}/admin/reindex/full`, {}, API_KEY);
    assert(unchangedReindex.ok === true, "unchanged full reindex failed");
    assert(unchangedReindex.indexed === 0, `expected unchanged reindex to upsert 0 docs, got ${unchangedReindex.indexed}`);
    console.log(JSON.stringify({ phase: "unchanged-reindex", unchangedReindex }, null, 2));

    const initialProof = await collectProof("initial");
    await mutateFixture(fixture);
    const updatedReindex = await postJson(`http://127.0.0.1:${INDEXER_PORT}/admin/reindex/full`, {}, API_KEY);
    assert(updatedReindex.ok === true, "updated full reindex failed");
    console.log(JSON.stringify({ phase: "updated-reindex", updatedReindex }, null, 2));
    const updatedProof = await collectProof("updated");

    console.log(JSON.stringify({
      ok: true,
      status,
      initialReindex,
      unchangedReindex,
      updatedReindex,
      initialProof,
      updatedProof,
    }, null, 2));
  } finally {
    for (const action of cleanup.reverse()) {
      await action().catch(() => undefined);
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function createFixture(tempRoot) {
  const stateDir = path.join(tempRoot, "state");
  const sessionsDir = path.join(stateDir, "sessions");
  const skillsDir = path.join(stateDir, "skills");
  const workspaceBase = path.join(tempRoot, "workspaces");
  const homeDir = path.join(tempRoot, "home");
  const homeSkillsDir = path.join(homeDir, ".agents", "skills");
  const pluginDbPath = path.join(tempRoot, "orchestration.db");

  await mkdir(sessionsDir, { recursive: true });
  await mkdir(skillsDir, { recursive: true });
  await mkdir(workspaceBase, { recursive: true });
  await mkdir(homeSkillsDir, { recursive: true });

  const workspaceDir = path.join(workspaceBase, "workspace-one");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(path.join(workspaceDir, `${INITIAL.workspaceFile}.md`), "workspace proof");

  await mkdir(path.join(skillsDir, "skill-one"), { recursive: true });
  await writeFile(path.join(skillsDir, "skill-one", "SKILL.md"), `# Skill One\n\nHandles ${INITIAL.skill}.`);

  const sessionStorePath = path.join(sessionsDir, "sessions.json");
  const configPath = path.join(tempRoot, "openclaw.json");
  await writeFile(configPath, JSON.stringify({
    session: { store: sessionStorePath },
    agents: {
      defaults: { workspace: workspaceBase },
      list: [
        { id: "main", name: INITIAL.agent, identity: { name: "Main Agent", theme: "proof" } },
      ],
    },
    skills: {
      load: { extraDirs: [skillsDir, homeSkillsDir] },
    },
  }, null, 2));

  await writeFile(sessionStorePath, JSON.stringify({
    "agent:main:main": {
      sessionId: "session-1",
      updatedAt: Date.now(),
      sessionFile: "session-1.jsonl",
      displayName: "Proof Session",
    },
  }, null, 2));

  await writeFile(path.join(sessionsDir, "session-1.jsonl"), [
    JSON.stringify({ type: "session", version: 1, id: "session-1", timestamp: new Date().toISOString() }),
    JSON.stringify({ message: { role: "user", content: [{ type: "text", text: `Locate ${INITIAL.session} in history` }], timestamp: Date.now() } }),
    JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: `I found ${INITIAL.session} in the transcript` }], timestamp: Date.now() + 1_000 } }),
  ].join("\n"));

  createPluginDb(pluginDbPath, workspaceDir);

  return {
    tempRoot,
    configPath,
    stateDir,
    homeDir,
    workspaceBase,
    workspaceDir,
    pluginDbPath,
    sessionStorePath,
    sessionsDir,
    skillsDir,
  };
}

function createPluginDb(pluginDbPath, workspaceDir) {
  const db = new DatabaseSync(pluginDbPath);
  db.exec(`
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      slug TEXT,
      title TEXT NOT NULL,
      shortDescription TEXT,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      workspaces TEXT NOT NULL,
      team TEXT NOT NULL,
      orchestrator TEXT,
      runs TEXT NOT NULL,
      createdByAgent TEXT,
      createdBySession TEXT,
      plan TEXT,
      planUpdatedAt TEXT
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      jobId TEXT NOT NULL,
      runId TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      assignedTo TEXT,
      dependsOn TEXT NOT NULL,
      createdBy TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      claimedAt TEXT,
      completedAt TEXT,
      result TEXT,
      plan TEXT,
      planApprovedBy TEXT,
      sessionKey TEXT,
      workspaceIndexes TEXT NOT NULL,
      artifacts TEXT NOT NULL
    );
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      localPath TEXT NOT NULL,
      isDefault INTEGER NOT NULL DEFAULT 0,
      isManual INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO jobs (id, slug, title, shortDescription, description, status, createdAt, updatedAt, workspaces, team, orchestrator, runs, createdByAgent, createdBySession, plan, planUpdatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "job-1",
    "job-one",
    INITIAL.job,
    "Initial job proof",
    `Job description ${INITIAL.job}`,
    "active",
    now,
    now,
    "[]",
    JSON.stringify({ coordinator: { agentId: "main", role: "lead", mode: "normal" }, members: [], config: { planApproval: false } }),
    null,
    "[]",
    "main",
    "agent:main:main",
    `Plan ${INITIAL.job}`,
    now,
  );

  db.prepare(`
    INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, dependsOn, createdBy, createdAt, claimedAt, completedAt, result, plan, planApprovedBy, sessionKey, workspaceIndexes, artifacts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "task-1",
    "job-1",
    "run-1",
    INITIAL.task,
    `Task description ${INITIAL.task}`,
    "pending",
    "main",
    "[]",
    "main",
    now,
    null,
    null,
    null,
    `Task plan ${INITIAL.task}`,
    null,
    "agent:main:main",
    "[0]",
    "[]",
  );

  db.prepare(`
    INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "workspace-1",
    "workspace-one",
    "Workspace One",
    "Workspace proof",
    workspaceDir,
    1,
    1,
    now,
    now,
  );
  db.close();
}

async function mutateFixture(fixture) {
  const db = new DatabaseSync(fixture.pluginDbPath);
  const now = new Date().toISOString();
  db.prepare("UPDATE jobs SET title = ?, description = ?, updatedAt = ?, plan = ? WHERE id = ?")
    .run(UPDATED.job, `Job description ${UPDATED.job}`, now, `Plan ${UPDATED.job}`, "job-1");
  db.prepare("UPDATE tasks SET title = ?, description = ?, plan = ? WHERE id = ?")
    .run(UPDATED.task, `Task description ${UPDATED.task}`, `Task plan ${UPDATED.task}`, "task-1");
  db.close();

  await writeFile(path.join(fixture.workspaceDir, `${UPDATED.workspaceFile}.txt`), "workspace updated proof");

  const config = JSON.parse(await readFile(fixture.configPath, "utf8"));
  config.agents.list.push({ id: "helper", name: UPDATED.agent, identity: { name: "Helper", theme: "updated" } });
  await writeFile(fixture.configPath, JSON.stringify(config, null, 2));

  const updatedSkillDir = path.join(fixture.skillsDir, "skill-two");
  await mkdir(updatedSkillDir, { recursive: true });
  await writeFile(path.join(updatedSkillDir, "SKILL.md"), `# Skill Two\n\nHandles ${UPDATED.skill}.`);

  await fs.promises.appendFile(
    path.join(fixture.sessionsDir, "session-1.jsonl"),
    `\n${JSON.stringify({ message: { role: "user", content: [{ type: "text", text: `Follow-up about ${UPDATED.session}` }], timestamp: Date.now() + 2_000 } })}`,
  );
}

async function collectProof(phase) {
  const results = {
    phase,
    job: await expectSearch(INITIAL_OR_UPDATED("job", phase), "job"),
    task: await expectSearch(INITIAL_OR_UPDATED("task", phase), "task"),
    workspaceFile: await expectSearch(INITIAL_OR_UPDATED("workspaceFile", phase), "workspace_file"),
    agent: await expectSearch(INITIAL_OR_UPDATED("agent", phase), "agent"),
    skill: await expectSearch(INITIAL_OR_UPDATED("skill", phase), "skill"),
    sessionMessage: await expectSearch(INITIAL_OR_UPDATED("session", phase), "session_message"),
  };

  const sessionHit = results.sessionMessage.hit;
  assert(typeof sessionHit.message_index === "number", `${phase}: session hit missing message_index`);
  return results;
}

function INITIAL_OR_UPDATED(key, phase) {
  return phase === "initial" ? INITIAL[key] : UPDATED[key];
}

async function expectSearch(query, type) {
  const url = new URL(`http://127.0.0.1:${INDEXER_PORT}/search`);
  url.searchParams.set("q", query);
  url.searchParams.set("type", type);
  const result = await getJson(url.toString());
  const hit = Array.isArray(result.hits) ? result.hits.find((entry) => entry.type === type) : null;
  assert(hit, `search missing ${type} hit for ${query}: ${JSON.stringify(result)}`);
  return { query, type, estimatedTotalHits: result.estimatedTotalHits, hit };
}

async function startContainers() {
  await stopContainer(MYSQL_CONTAINER).catch(() => undefined);
  await stopContainer(MEILI_CONTAINER).catch(() => undefined);

  await run("docker", [
    "run", "--rm", "-d",
    "--name", MYSQL_CONTAINER,
    "-e", `MYSQL_ROOT_PASSWORD=${MYSQL_ROOT_PASSWORD}`,
    "-p", `${MYSQL_PORT}:3306`,
    "mysql:8.4",
  ]);

  await run("docker", [
    "run", "--rm", "-d",
    "--name", MEILI_CONTAINER,
    "-e", `MEILI_MASTER_KEY=${MEILI_KEY}`,
    "-p", `${MEILI_PORT}:7700`,
    "getmeili/meilisearch:v1.12",
  ]);
}

function startIndexer(fixture) {
  const child = spawn(
    process.execPath,
    ["dist/index.js"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SEARCH_INDEXER_PORT: String(INDEXER_PORT),
        SEARCH_INDEXER_API_KEY: API_KEY,
        SEARCH_INDEXER_MEILI_URL: `http://127.0.0.1:${MEILI_PORT}`,
        SEARCH_INDEXER_MEILI_MASTER_KEY: MEILI_KEY,
        SEARCH_INDEXER_MEILI_INDEX: INDEX_NAME,
        SEARCH_INDEXER_MYSQL_URL: `mysql://root:${MYSQL_ROOT_PASSWORD}@127.0.0.1:${MYSQL_PORT}/${MYSQL_DB}`,
        SEARCH_INDEXER_OPENCLAW_CONFIG_PATH: fixture.configPath,
        SEARCH_INDEXER_OPENCLAW_STATE_DIR: fixture.stateDir,
        SEARCH_INDEXER_PLUGIN_DB_PATH: fixture.pluginDbPath,
        SEARCH_INDEXER_WORKSPACE_BASE_PATH: fixture.workspaceBase,
        SEARCH_INDEXER_HOME_DIR: fixture.homeDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => process.stdout.write(`[indexer] ${chunk}`));
  child.stderr.on("data", (chunk) => process.stderr.write(`[indexer] ${chunk}`));
  return child;
}

async function waitForIndexer() {
  await retry(async () => {
    const res = await fetch(`http://127.0.0.1:${INDEXER_PORT}/admin/status`);
    if (!res.ok) throw new Error(`indexer status ${res.status}`);
  }, 30_000, 500);
}

async function waitForMeili() {
  await retry(async () => {
    const res = await fetch(`http://127.0.0.1:${MEILI_PORT}/health`);
    if (!res.ok) throw new Error(`meili status ${res.status}`);
  }, 60_000, 1_000);
}

async function waitForMySql() {
  await retry(async () => {
    const connection = await mysql.createConnection({
      host: "127.0.0.1",
      port: MYSQL_PORT,
      user: "root",
      password: MYSQL_ROOT_PASSWORD,
    });
    await connection.end();
  }, 60_000, 1_000);
}

async function ensureDatabase() {
  const connection = await mysql.createConnection({
    host: "127.0.0.1",
    port: MYSQL_PORT,
    user: "root",
    password: MYSQL_ROOT_PASSWORD,
  });
  await connection.query(`CREATE DATABASE IF NOT EXISTS \`${MYSQL_DB}\``);
  await connection.end();
}

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`${url} -> ${res.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function postJson(url, payload, apiKey) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`${url} -> ${res.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function stopContainer(name) {
  await run("docker", ["rm", "-f", name], { allowFailure: true });
}

async function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "pipe" });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (code) => {
      if (code === 0 || options.allowFailure) {
        resolve({ stdout, stderr, code });
        return;
      }
      reject(new Error(`${command} ${args.join(" ")} failed (${code}): ${stderr || stdout}`));
    });
  });
}

async function retry(fn, timeoutMs, intervalMs) {
  const startedAt = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (Date.now() - startedAt >= timeoutMs) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

function onceExit(child) {
  return new Promise((resolve) => child.once("exit", resolve));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

await main();
