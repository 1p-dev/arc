import http from "node:http";
import crypto from "node:crypto";
import type mysql from "mysql2/promise";
import type { MeiliSearch } from "meilisearch";
import { readPluginDocuments, readDeletedSessionKeys } from "./sources/plugin-db.js";
import {
  readOpenClawDocuments,
  readOpenClawAgentDocuments,
  readOpenClawSkillDocuments,
  readOpenClawSingleSessionDocuments,
  readOpenClawSessionDocuments,
} from "./sources/openclaw.js";
import { deleteDocuments, deleteDocumentsByFilter, upsertDocuments } from "./meili.js";
import type { SearchIndexerConfig } from "./config.js";
import {
  beginRun,
  completeRun,
  createRunId,
  deleteScopeRows,
  deleteStaleDocumentRows,
  loadExistingDocumentStates,
  resolveStalenessKey,
  upsertDocumentRows,
} from "./tracking.js";
import type { SearchDocument } from "./types.js";

export function createServer(params: {
  config: SearchIndexerConfig;
  pool: mysql.Pool;
  meili: MeiliSearch;
}): http.Server & { runFullReindex: () => Promise<{ ok: boolean; indexed: number; deleted: number; skipped?: boolean }> } {
  async function runFullReindex(): Promise<{ ok: boolean; indexed: number; deleted: number; skipped?: boolean }> {
    const documents = normalizeDocuments(collectAllDocuments(params.config));
    const existingStates = await loadExistingDocumentStates(params.pool);
    const documentsToUpsert = documents.filter((doc) => {
      const existing = existingStates.get(doc.id);
      if (!existing) return true;
      const nextStalenessKey = resolveStalenessKey(doc);
      if (existing.stalenessKey) return existing.stalenessKey !== nextStalenessKey;
      return existing.contentHash !== hashDocument(doc);
    });
    const activeIds = new Set(documents.map((doc) => doc.id));
    const staleIds = await deleteStaleDocumentRows({ pool: params.pool, activeIds });

    if (documentsToUpsert.length === 0 && staleIds.length === 0) {
      return { ok: true, indexed: 0, deleted: 0, skipped: true };
    }

    const runId = createRunId();
    await beginRun({ pool: params.pool, runId, runType: "full", source: "all" });
    await upsertDocuments({ client: params.meili, indexName: params.config.meiliIndex, documents: documentsToUpsert });
    await upsertDocumentRows({ pool: params.pool, documents: documentsToUpsert });
    await deleteDocuments({ client: params.meili, indexName: params.config.meiliIndex, ids: staleIds });
    await completeRun({ pool: params.pool, runId, status: "done", stats: { processed: documents.length, upserted: documentsToUpsert.length, deleted: staleIds.length, errors: 0 } });
    return { ok: true, indexed: documentsToUpsert.length, deleted: staleIds.length };
  }

  const server = http.createServer(async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // Log all non-status requests for debugging
    if (url.pathname !== "/admin/status") {
      console.log(`[http] ${req.method} ${url.pathname}${url.search}`);
    }

    if (req.method === "GET" && url.pathname === "/admin/status") {
      const status = await getAdminStatus(params.pool, params.meili, params.config.meiliIndex);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(status));
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin/reindex/full") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const result = await runFullReindex();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/replace") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req) as { scopeKey?: string; documents?: SearchDocument[] };
        const scopeKey = typeof body.scopeKey === "string" ? body.scopeKey.trim() : "";
        const documents = normalizeDocuments(Array.isArray(body.documents) ? body.documents : []);
        if (!scopeKey) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "scopeKey required" }));
          return;
        }

        const runId = createRunId();
        await beginRun({ pool: params.pool, runId, runType: "replace", source: "replace" });

        for (const doc of documents) {
          doc.scope_key = scopeKey;
        }

        await deleteDocumentsByFilter({
          client: params.meili,
          indexName: params.config.meiliIndex,
          filter: `scope_key = "${scopeKey.replaceAll('"', '\\"')}"`,
        });
        await deleteScopeRows({
          pool: params.pool,
          scopeKey,
        });

        await upsertDocuments({
          client: params.meili,
          indexName: params.config.meiliIndex,
          documents,
        });
        await upsertDocumentRows({
          pool: params.pool,
          documents,
        });

        await completeRun({ pool: params.pool, runId, status: "done", stats: { processed: documents.length, upserted: documents.length, deleted: 0, errors: 0 } });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, scopeKey, indexed: documents.length }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/reindex-scope") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req) as {
          scope?: string;
          sessionKey?: string;
          agentId?: string;
        };
        const scope = typeof body.scope === "string" ? body.scope.trim() : "";
        if (!scope) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "scope required (session, agents, skills, sessions)" }));
          return;
        }

        const runId = createRunId();
        const runSource = (scope === "session" ? "session" : scope) as import("./types.js").SearchRunSource;
        let documents: SearchDocument[] = [];
        let scopeKey = "";
        let deleted = 0;

        switch (scope) {
          case "session": {
            const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
            if (!sessionKey) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "sessionKey required for scope=session" }));
              return;
            }
            scopeKey = `session:${sessionKey}`;
            documents = readOpenClawSingleSessionDocuments({
              configPath: params.config.openclawConfigPath,
              stateDir: params.config.openclawStateDir,
              sessionKey,
              agentId: typeof body.agentId === "string" ? body.agentId.trim() : undefined,
            });
            break;
          }
          case "sessions": {
            await beginRun({ pool: params.pool, runId, runType: "scope", source: "sessions" });
            documents = readOpenClawSessionDocuments({
              configPath: params.config.openclawConfigPath,
              stateDir: params.config.openclawStateDir,
            });
            documents = normalizeDocuments(documents);
            await deleteDocumentsByFilter({
              client: params.meili,
              indexName: params.config.meiliIndex,
              filter: `type = "session" OR type = "session_message"`,
            });
            if (documents.length > 0) {
              await upsertDocuments({ client: params.meili, indexName: params.config.meiliIndex, documents });
              await upsertDocumentRows({ pool: params.pool, documents });
            }
            await completeRun({ pool: params.pool, runId, status: "done", stats: { processed: documents.length, upserted: documents.length, deleted: 0, errors: 0 } });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, scope, indexed: documents.length }));
            return;
          }
          case "agents": {
            await beginRun({ pool: params.pool, runId, runType: "scope", source: "agents" });
            scopeKey = "agents:all";
            documents = readOpenClawAgentDocuments({
              configPath: params.config.openclawConfigPath,
              stateDir: params.config.openclawStateDir,
            });
            documents = normalizeDocuments(documents);
            await deleteDocumentsByFilter({
              client: params.meili,
              indexName: params.config.meiliIndex,
              filter: `type = "agent"`,
            });
            if (documents.length > 0) {
              await upsertDocuments({ client: params.meili, indexName: params.config.meiliIndex, documents });
              await upsertDocumentRows({ pool: params.pool, documents });
            }
            await completeRun({ pool: params.pool, runId, status: "done", stats: { processed: documents.length, upserted: documents.length, deleted: 0, errors: 0 } });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, scope, indexed: documents.length }));
            return;
          }
          case "skills": {
            await beginRun({ pool: params.pool, runId, runType: "scope", source: "skills" });
            scopeKey = "skills:all";
            documents = readOpenClawSkillDocuments({
              configPath: params.config.openclawConfigPath,
              stateDir: params.config.openclawStateDir,
              homeDir: params.config.homeDir,
            });
            documents = normalizeDocuments(documents);
            await deleteDocumentsByFilter({
              client: params.meili,
              indexName: params.config.meiliIndex,
              filter: `type = "skill"`,
            });
            if (documents.length > 0) {
              await upsertDocuments({ client: params.meili, indexName: params.config.meiliIndex, documents });
              await upsertDocumentRows({ pool: params.pool, documents });
            }
            await completeRun({ pool: params.pool, runId, status: "done", stats: { processed: documents.length, upserted: documents.length, deleted: 0, errors: 0 } });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, scope, indexed: documents.length }));
            return;
          }
          default:
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `unknown scope: ${scope}` }));
            return;
        }

        // Single-scope replace (used by session)
        await beginRun({ pool: params.pool, runId, runType: "scope", source: runSource });
        documents = normalizeDocuments(documents);
        for (const doc of documents) {
          doc.scope_key = scopeKey;
        }
        await deleteDocumentsByFilter({
          client: params.meili,
          indexName: params.config.meiliIndex,
          filter: `scope_key = "${scopeKey.replaceAll('"', '\\"')}"`,
        });
        await deleteScopeRows({ pool: params.pool, scopeKey });
        if (documents.length > 0) {
          await upsertDocuments({ client: params.meili, indexName: params.config.meiliIndex, documents });
          await upsertDocumentRows({ pool: params.pool, documents });
        }
        await completeRun({ pool: params.pool, runId, status: "done", stats: { processed: documents.length, upserted: documents.length, deleted, errors: 0 } });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, scope, scopeKey, indexed: documents.length }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/search") {
      const query = url.searchParams.get("q") ?? "";
      const type = url.searchParams.get("type") ?? undefined;
      const filterParam = url.searchParams.get("filter") ?? undefined;
      const limitParam = url.searchParams.get("limit");
      const offsetParam = url.searchParams.get("offset");
      const sortParam = url.searchParams.get("sort") ?? undefined;

      // Build filter: combine type shorthand with explicit filter
      const filters: string[] = [];
      if (type) filters.push(`type = "${type}"`);
      if (filterParam) filters.push(filterParam);
      const filter = filters.length > 0 ? filters : undefined;

      const limit = limitParam ? Math.min(Math.max(parseInt(limitParam, 10) || 25, 1), 100) : 25;
      const offset = offsetParam ? Math.max(parseInt(offsetParam, 10) || 0, 0) : 0;
      const sort = sortParam ? sortParam.split(",").map((s: string) => s.trim()).filter(Boolean) : undefined;

      const index = params.meili.index(params.config.meiliIndex);
      const result = await index.search(query, {
        filter,
        limit,
        offset,
        sort,
        attributesToHighlight: ["title", "body", "session_title"],
        highlightPreTag: "<mark>",
        highlightPostTag: "</mark>",
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  return Object.assign(server, { runFullReindex });
}

async function getAdminStatus(
  pool: mysql.Pool,
  meili: MeiliSearch,
  indexName: string,
): Promise<Record<string, unknown>> {
  const [[documentsRow], [runsRow], [lastRunRows], [typeRows], [recentRunRows]] = await Promise.all([
    pool.query(`
      SELECT
        COUNT(*) AS total_documents,
        MAX(indexed_at) AS last_indexed_at
      FROM search_documents
    `),
    pool.query(`
      SELECT
        COUNT(*) AS total_runs,
        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS successful_runs,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
        MAX(finished_at) AS last_finished_at
      FROM search_sync_runs
    `),
    pool.query(`
      SELECT
        id,
        run_type,
        source,
        status,
        started_at,
        finished_at,
        processed_count,
        upserted_count,
        deleted_count,
        error_count,
        error_text
      FROM search_sync_runs
      ORDER BY started_at DESC
      LIMIT 1
    `),
    pool.query(`
      SELECT
        type,
        COUNT(*) AS total
      FROM search_documents
      GROUP BY type
      ORDER BY type ASC
    `),
    pool.query(`
      SELECT
        id,
        run_type,
        source,
        status,
        started_at,
        finished_at,
        processed_count,
        upserted_count,
        deleted_count,
        error_count,
        error_text
      FROM search_sync_runs
      ORDER BY started_at DESC
      LIMIT 20
    `),
  ]);

  const index = meili.index(indexName);
  const typedIndex = index as unknown as {
    getStats?: () => Promise<Record<string, unknown>>;
  };
  const meiliStats = typedIndex.getStats ? await typedIndex.getStats() : undefined;

  const docs = Array.isArray(documentsRow) ? (documentsRow[0] as Record<string, unknown> | undefined) : undefined;
  const runs = Array.isArray(runsRow) ? (runsRow[0] as Record<string, unknown> | undefined) : undefined;
  const lastRun = Array.isArray(lastRunRows) && lastRunRows.length > 0 ? lastRunRows[0] as Record<string, unknown> : null;
  const documentsByType = Array.isArray(typeRows)
    ? Object.fromEntries(
        typeRows.map((row) => [stringValue((row as Record<string, unknown>).type) ?? "unknown", numberValue((row as Record<string, unknown>).total)]),
      )
    : {};
  const recentRuns = Array.isArray(recentRunRows)
    ? recentRunRows.map((row) => mapRunRow(row as Record<string, unknown>))
    : [];

  return {
    ok: true,
    indexName,
    documents: {
      total: numberValue(docs?.total_documents),
      lastIndexedAt: stringValue(docs?.last_indexed_at),
      meiliNumberOfDocuments: numberValue(meiliStats?.numberOfDocuments),
      byType: documentsByType,
      meiliRaw: meiliStats ?? null,
    },
    runs: {
      total: numberValue(runs?.total_runs),
      successful: numberValue(runs?.successful_runs),
      failed: numberValue(runs?.failed_runs),
      lastFinishedAt: stringValue(runs?.last_finished_at),
      latest: lastRun ? mapRunRow(lastRun) : null,
      recent: recentRuns,
    },
  };
}

function mapRunRow(row: Record<string, unknown>) {
  return {
    id: stringValue(row.id),
    runType: stringValue(row.run_type),
    source: stringValue(row.source),
    status: stringValue(row.status),
    startedAt: stringValue(row.started_at),
    finishedAt: stringValue(row.finished_at),
    processedCount: numberValue(row.processed_count),
    upsertedCount: numberValue(row.upserted_count),
    deletedCount: numberValue(row.deleted_count),
    errorCount: numberValue(row.error_count),
    errorText: stringValue(row.error_text),
  };
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (value instanceof Date) return value.toISOString();
  return undefined;
}

function collectAllDocuments(config: SearchIndexerConfig): SearchDocument[] {
  const deletedSessionKeys = readDeletedSessionKeys(config.pluginDbPath);
  const docs = [
    ...readPluginDocuments(config.pluginDbPath, config.workspaceBasePath),
    ...readOpenClawDocuments({
      configPath: config.openclawConfigPath,
      stateDir: config.openclawStateDir,
      homeDir: config.homeDir,
    }),
  ];
  if (deletedSessionKeys.size === 0) return docs;
  return docs.filter((doc) => {
    if (doc.type !== "session" && doc.type !== "session_message") return true;
    return !doc.session_key || !deletedSessionKeys.has(doc.session_key);
  });
}

function isoToEpoch(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function normalizeDocuments(documents: SearchDocument[]): SearchDocument[] {
  return documents.map((doc) => ({
    ...doc,
    id: normalizeDocumentId(doc.id),
    created_at_ts: doc.created_at_ts ?? isoToEpoch(doc.created_at),
    updated_at_ts: doc.updated_at_ts ?? isoToEpoch(doc.updated_at ?? doc.message_created_at),
  }));
}

function normalizeDocumentId(value: string): string {
  if (/^[A-Za-z0-9_-]{1,511}$/.test(value)) {
    return value;
  }

  return `doc_${crypto.createHash("sha256").update(value).digest("hex")}`;
}

function hashDocument(doc: SearchDocument): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        type: doc.type,
        source_id: doc.source_id,
        title: doc.title,
        body: doc.body,
        updated_at: doc.updated_at,
        tags: doc.tags ?? [],
      }),
    )
    .digest("hex");
}

function isAuthorized(req: http.IncomingMessage, config: SearchIndexerConfig): boolean {
  if (!config.apiKey) return true;
  const header = req.headers.authorization;
  return header === `Bearer ${config.apiKey}`;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : {};
}
