import fs from "node:fs";
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const BetterSqlite3 = require("better-sqlite3");

const PROFILE_PORT = Number.parseInt(process.env.PROFILE_PORT ?? "34318", 10);
const PROFILE_API_KEY = process.env.PROFILE_API_KEY ?? "profile-api-key";
const PROFILE_QUERY = process.env.PROFILE_QUERY ?? "agent";
const PROFILE_LIMIT = Number.parseInt(process.env.PROFILE_LIMIT ?? "5", 10);
const PROFILE_BASELINE_REQUESTS = Number.parseInt(process.env.PROFILE_BASELINE_REQUESTS ?? "3", 10);
const PROFILE_UNDER_LOAD_REQUESTS = Number.parseInt(process.env.PROFILE_UNDER_LOAD_REQUESTS ?? "6", 10);
const PROFILE_REQUEST_INTERVAL_MS = Number.parseInt(process.env.PROFILE_REQUEST_INTERVAL_MS ?? "200", 10);
const PROFILE_SCOPE_KEY = process.env.PROFILE_SCOPE_KEY?.trim() || "";
const PROFILE_DB_PATH = process.env.PROFILE_DB_PATH?.trim() || "";

async function main() {
  if (!PROFILE_DB_PATH) {
    throw new Error("PROFILE_DB_PATH is required");
  }

  const distEntry = path.resolve("dist/index.js");
  if (!fs.existsSync(distEntry)) {
    throw new Error("dist/index.js not found. Run `npm run build` in search-indexer first.");
  }

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "agency-search-profile-"));
  let child = null;

  try {
    const copiedDbPath = path.join(tempRoot, "search-indexer.db");
    await copyDatabaseFamily(PROFILE_DB_PATH, copiedDbPath);

    const db = new BetterSqlite3(copiedDbPath, { readonly: true });
    const topScopes = db.prepare(`
      SELECT scope_key, COUNT(*) AS n
      FROM search_documents
      WHERE scope_key IS NOT NULL
      GROUP BY scope_key
      ORDER BY n DESC
      LIMIT 10
    `).all();

    const chosenScope = pickScopeKey(topScopes);
    if (!chosenScope) {
      throw new Error("No non-null scope_key rows found in search_documents");
    }

    const scopeDocuments = loadScopeDocuments(db, chosenScope);
    const directProfile = profileDirectSql(db, PROFILE_QUERY, PROFILE_LIMIT);
    db.close();

    const fixture = await createRuntimeFixture(tempRoot);
    const childEnv = {
      ...process.env,
      SEARCH_INDEXER_PORT: String(PROFILE_PORT),
      SEARCH_INDEXER_API_KEY: PROFILE_API_KEY,
      SEARCH_INDEXER_DB_PATH: copiedDbPath,
      SEARCH_INDEXER_OPENCLAW_CONFIG_PATH: fixture.configPath,
      SEARCH_INDEXER_OPENCLAW_STATE_DIR: fixture.stateDir,
      SEARCH_INDEXER_OPENCLAW_CONFIG_HOME: fixture.configHome,
      SEARCH_INDEXER_PLUGIN_DB_PATH: fixture.pluginDbPath,
      SEARCH_INDEXER_WORKSPACE_BASE_PATH: fixture.workspaceBasePath,
      SEARCH_INDEXER_HOME_DIR: fixture.homeDir,
      SEARCH_INDEXER_REINDEX_INTERVAL_MS: "0",
      SEARCH_INDEXER_PROFILE_SEARCH: process.env.SEARCH_INDEXER_PROFILE_SEARCH ?? "1",
      SEARCH_INDEXER_SLOW_SEARCH_MS: process.env.SEARCH_INDEXER_SLOW_SEARCH_MS ?? "1",
      SEARCH_INDEXER_PROFILE_WRITE_BATCHES: process.env.SEARCH_INDEXER_PROFILE_WRITE_BATCHES ?? "1",
      SEARCH_INDEXER_SLOW_WRITE_BATCH_MS: process.env.SEARCH_INDEXER_SLOW_WRITE_BATCH_MS ?? "1",
    };
    if (process.env.SEARCH_INDEXER_UPSERT_BATCH_SIZE) {
      childEnv.SEARCH_INDEXER_UPSERT_BATCH_SIZE = process.env.SEARCH_INDEXER_UPSERT_BATCH_SIZE;
    }
    if (process.env.SEARCH_INDEXER_DELETE_BATCH_SIZE) {
      childEnv.SEARCH_INDEXER_DELETE_BATCH_SIZE = process.env.SEARCH_INDEXER_DELETE_BATCH_SIZE;
    }
    if (process.env.SEARCH_INDEXER_TARGET_BATCH_MS) {
      childEnv.SEARCH_INDEXER_TARGET_BATCH_MS = process.env.SEARCH_INDEXER_TARGET_BATCH_MS;
    }
    if (process.env.SEARCH_INDEXER_BATCH_CHECK_EVERY) {
      childEnv.SEARCH_INDEXER_BATCH_CHECK_EVERY = process.env.SEARCH_INDEXER_BATCH_CHECK_EVERY;
    }

    const childLogs = [];
    child = spawn(process.execPath, [distEntry], {
      cwd: path.resolve("."),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => appendLogs(childLogs, chunk, "stdout"));
    child.stderr.on("data", (chunk) => appendLogs(childLogs, chunk, "stderr"));

    await waitForStatus();

    const baseline = [];
    for (let i = 0; i < PROFILE_BASELINE_REQUESTS; i += 1) {
      baseline.push(await timeSearchRequest(PROFILE_QUERY, PROFILE_LIMIT));
      await sleep(PROFILE_REQUEST_INTERVAL_MS);
    }

    let replaceDone = false;
    const replacePromise = postJson("/ingest/replace", {
      scopeKey: chosenScope,
      documents: scopeDocuments,
    }).finally(() => {
      replaceDone = true;
    });

    const underLoad = [];
    while (!replaceDone && underLoad.length < PROFILE_UNDER_LOAD_REQUESTS) {
      underLoad.push(await timeSearchRequest(PROFILE_QUERY, PROFILE_LIMIT));
      await sleep(PROFILE_REQUEST_INTERVAL_MS);
    }
    const replaceResult = await replacePromise;

    const recovery = [];
    for (let i = 0; i < PROFILE_BASELINE_REQUESTS; i += 1) {
      recovery.push(await timeSearchRequest(PROFILE_QUERY, PROFILE_LIMIT));
      await sleep(PROFILE_REQUEST_INTERVAL_MS);
    }

    console.log(JSON.stringify({
      ok: true,
      query: PROFILE_QUERY,
      limit: PROFILE_LIMIT,
      dbPath: PROFILE_DB_PATH,
      copiedDbPath,
      upsertBatchSize: childEnv.SEARCH_INDEXER_UPSERT_BATCH_SIZE ?? "default(200)",
      chosenScope,
      chosenScopeDocuments: scopeDocuments.length,
      topScopes,
      directProfile,
      baseline,
      underLoad,
      recovery,
      replaceResult,
      recentIndexerLogs: childLogs.slice(-80),
    }, null, 2));
  } finally {
    if (child) {
      child.kill();
      await onceExit(child).catch(() => undefined);
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

function appendLogs(lines, chunk, stream) {
  const text = String(chunk);
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tagged = `[${stream}] ${line}`;
    lines.push(tagged);
    console.log(tagged);
  }
}

function pickScopeKey(topScopes) {
  if (PROFILE_SCOPE_KEY) return PROFILE_SCOPE_KEY;
  const workspaceScope = topScopes.find((row) => String(row.scope_key).startsWith("workspace_files:"));
  return workspaceScope?.scope_key ?? topScopes[0]?.scope_key ?? "";
}

function loadScopeDocuments(db, scopeKey) {
  const rows = db.prepare(`
    SELECT
      doc_id, type, source_id, title, body, scope_key, staleness_key,
      created_at, updated_at, job_id, run_id, task_id, agent_id,
      workspace_id, workspace_path, skill_key, session_key, session_title,
      lineage, seq, entry_id, entry_ts, turn_no, chunk_no, chunk_count,
      message_role, message_created_at, tags,
      created_at_ts, updated_at_ts
    FROM search_documents
    WHERE scope_key = ?
    ORDER BY rowid
  `).all(scopeKey);

  return rows.map((row) => ({
    id: row.doc_id,
    type: row.type,
    source_id: row.source_id,
    title: row.title ?? "",
    body: row.body ?? "",
    scope_key: row.scope_key ?? undefined,
    staleness_key: row.staleness_key ?? undefined,
    created_at: row.created_at ?? undefined,
    updated_at: row.updated_at ?? undefined,
    job_id: row.job_id ?? undefined,
    run_id: row.run_id ?? undefined,
    task_id: row.task_id ?? undefined,
    agent_id: row.agent_id ?? undefined,
    workspace_id: row.workspace_id ?? undefined,
    workspace_path: row.workspace_path ?? undefined,
    skill_key: row.skill_key ?? undefined,
    session_key: row.session_key ?? undefined,
    session_title: row.session_title ?? undefined,
    lineage: row.lineage ?? undefined,
    seq: row.seq ?? undefined,
    entry_id: row.entry_id ?? undefined,
    entry_ts: row.entry_ts ?? undefined,
    turn_no: row.turn_no ?? undefined,
    chunk_no: row.chunk_no ?? undefined,
    chunk_count: row.chunk_count ?? undefined,
    message_role: row.message_role ?? undefined,
    message_created_at: row.message_created_at ?? undefined,
    tags: row.tags ? JSON.parse(String(row.tags)) : undefined,
    created_at_ts: row.created_at_ts ?? undefined,
    updated_at_ts: row.updated_at_ts ?? undefined,
  }));
}

function profileDirectSql(db, query, limit) {
  const ftsQuery = toFtsQuery(query);
  const cases = [
    {
      name: "count",
      run: () => db.prepare("SELECT COUNT(*) AS n FROM search_fts WHERE search_fts MATCH ?").get(ftsQuery),
    },
    {
      name: "rowid-limit",
      run: () => db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?").all(ftsQuery, limit),
    },
    {
      name: "join-basic",
      run: () => db.prepare(`
        SELECT d.rowid, d.type, d.title
        FROM search_fts
        JOIN search_documents d ON d.rowid = search_fts.rowid
        WHERE search_fts MATCH ?
        ORDER BY search_fts.rank
        LIMIT ?
      `).all(ftsQuery, limit),
    },
    {
      name: "join-snippet",
      run: () => db.prepare(`
        SELECT d.rowid, d.type, snippet(search_fts, 1, '<mark>', '</mark>', '...', 48) AS hl_body
        FROM search_fts
        JOIN search_documents d ON d.rowid = search_fts.rowid
        WHERE search_fts MATCH ?
        ORDER BY search_fts.rank
        LIMIT ?
      `).all(ftsQuery, limit),
    },
  ];

  return cases.map((entry) => {
    const startedAt = performance.now();
    const result = entry.run();
    return {
      case: entry.name,
      ms: Math.round(performance.now() - startedAt),
      rows: Array.isArray(result) ? result.length : Number(result?.n ?? 0),
    };
  });
}

function toFtsQuery(raw) {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens
    .map((token, index) => {
      const clean = token.replace(/["'*(){}[\]^~:]/g, "");
      if (!clean) return null;
      return index === tokens.length - 1 ? `"${clean}"*` : `"${clean}"`;
    })
    .filter(Boolean)
    .join(" ");
}

async function createRuntimeFixture(tempRoot) {
  const configPath = path.join(tempRoot, "openclaw.json");
  const stateDir = path.join(tempRoot, "state");
  const workspaceBasePath = path.join(tempRoot, "workspaces");
  const homeDir = path.join(tempRoot, "home");
  // A config home that is NOT the state dir, so the profile run has the shape a
  // container deploy has rather than the one a dev box happens to have.
  const configHome = path.join(homeDir, ".openclaw");
  const pluginDbPath = path.join(tempRoot, "orchestration.db");

  await mkdir(stateDir, { recursive: true });
  await mkdir(workspaceBasePath, { recursive: true });
  await mkdir(configHome, { recursive: true });
  await writeFile(configPath, "{}\n");
  await writeFile(pluginDbPath, "");

  return { configPath, stateDir, configHome, workspaceBasePath, homeDir, pluginDbPath };
}

async function copyDatabaseFamily(sourceDbPath, targetDbPath) {
  await copyFile(sourceDbPath, targetDbPath);
  for (const suffix of ["-wal", "-shm"]) {
    const source = `${sourceDbPath}${suffix}`;
    const target = `${targetDbPath}${suffix}`;
    if (fs.existsSync(source)) {
      await copyFile(source, target);
    }
  }
}

async function waitForStatus() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const status = await getJson("/admin/status");
      if (status?.ok === true) return;
    } catch {
      // ignore and retry
    }
    await sleep(250);
  }
  throw new Error("Timed out waiting for search-indexer to start");
}

async function timeSearchRequest(query, limit) {
  const startedAt = performance.now();
  const result = await getJson(`/search?q=${encodeURIComponent(query)}&limit=${limit}`);
  return {
    ms: Math.round(performance.now() - startedAt),
    estimatedTotalHits: result?.estimatedTotalHits ?? null,
    processingTimeMs: result?.processingTimeMs ?? null,
  };
}

async function getJson(pathname) {
  return requestJson("GET", pathname);
}

async function postJson(pathname, body) {
  return requestJson("POST", pathname, body);
}

async function requestJson(method, pathname, body) {
  const payload = body == null ? "" : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = fetchLike(method, pathname, payload, resolve, reject);
    req.end(payload);
  });
}

function fetchLike(method, pathname, payload, resolve, reject) {
  const http = require("node:http");
  const req = http.request({
    hostname: "127.0.0.1",
    port: PROFILE_PORT,
    path: pathname,
    method,
    headers: {
      ...(payload
        ? {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
          }
        : {}),
      authorization: `Bearer ${PROFILE_API_KEY}`,
    },
  }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if ((res.statusCode ?? 500) >= 400) {
        reject(new Error(`${method} ${pathname} -> ${res.statusCode}: ${text}`));
        return;
      }
      resolve(text ? JSON.parse(text) : {});
    });
  });
  req.on("error", reject);
  return req;
}

function onceExit(child) {
  return new Promise((resolve, reject) => {
    child.once("exit", (code, signal) => {
      if (code === 0 || signal) resolve();
      else reject(new Error(`child exited with code ${code ?? "null"}`));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
