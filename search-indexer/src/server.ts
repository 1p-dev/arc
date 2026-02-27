import http from "node:http";
import crypto from "node:crypto";
import type mysql from "mysql2/promise";
import type { MeiliSearch } from "meilisearch";
import { readPluginDocuments } from "./sources/plugin-db.js";
import { readOpenClawDocuments } from "./sources/openclaw.js";
import { deleteDocuments, deleteDocumentsByFilter, upsertDocuments } from "./meili.js";
import type { SearchIndexerConfig } from "./config.js";
import { beginRun, completeRun, createRunId, deleteScopeRows, deleteStaleDocumentRows, upsertDocumentRows } from "./tracking.js";
import type { SearchDocument, SearchRunStats } from "./types.js";

export function createServer(params: {
  config: SearchIndexerConfig;
  pool: mysql.Pool;
  meili: MeiliSearch;
}) {
  return http.createServer(async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && url.pathname === "/admin/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin/reindex/full") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      const runId = createRunId();
      const stats: SearchRunStats = { processed: 0, upserted: 0, deleted: 0, errors: 0 };
      try {
        await beginRun({
          pool: params.pool,
          runId,
          runType: "full",
          source: "all",
        });
        const documents = normalizeDocuments(collectAllDocuments(params.config));
        stats.processed = documents.length;
        await upsertDocuments({
          client: params.meili,
          indexName: params.config.meiliIndex,
          documents,
        });
        await upsertDocumentRows({
          pool: params.pool,
          documents,
        });
        const activeIds = new Set(documents.map((doc) => doc.id));
        const staleIds = await deleteStaleDocumentRows({
          pool: params.pool,
          activeIds,
        });
        await deleteDocuments({
          client: params.meili,
          indexName: params.config.meiliIndex,
          ids: staleIds,
        });
        stats.upserted = documents.length;
        stats.deleted = staleIds.length;
        await completeRun({
          pool: params.pool,
          runId,
          status: "done",
          stats,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, runId, indexed: documents.length, deleted: staleIds.length }));
      } catch (error) {
        stats.errors += 1;
        await completeRun({
          pool: params.pool,
          runId,
          status: "failed",
          stats,
          errorText: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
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

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, scopeKey, indexed: documents.length }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/search") {
      const query = url.searchParams.get("q") ?? "";
      const type = url.searchParams.get("type") ?? undefined;
      const filter = type ? `type = "${type}"` : undefined;
      const index = params.meili.index(params.config.meiliIndex);
      const result = await index.search(query, {
        filter,
        limit: 25,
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
}

function collectAllDocuments(config: SearchIndexerConfig): SearchDocument[] {
  return [
    ...readPluginDocuments(config.pluginDbPath, config.workspaceBasePath),
    ...readOpenClawDocuments({
      configPath: config.openclawConfigPath,
      stateDir: config.openclawStateDir,
      homeDir: config.homeDir,
    }),
  ];
}

function normalizeDocuments(documents: SearchDocument[]): SearchDocument[] {
  return documents.map((doc) => ({
    ...doc,
    id: normalizeDocumentId(doc.id),
  }));
}

function normalizeDocumentId(value: string): string {
  if (/^[A-Za-z0-9_-]{1,511}$/.test(value)) {
    return value;
  }

  return `doc_${crypto.createHash("sha256").update(value).digest("hex")}`;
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
