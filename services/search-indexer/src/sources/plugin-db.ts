import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { SearchDocument } from "../types.js";
const require = createRequire(import.meta.url);

type DatabaseLike = {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Array<Record<string, unknown>>;
  };
  close: () => void;
};

type DatabaseSyncCtor = new (path: string) => DatabaseLike;

function requireSqlite(): { DatabaseSync: DatabaseSyncCtor } {
  try {
    return require("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
  } catch {
    const BetterSqlite3 = require("better-sqlite3") as new (path: string, options?: Record<string, unknown>) => DatabaseLike;
    return {
      DatabaseSync: class BetterSqliteShim {
        private readonly db: DatabaseLike;

        constructor(filePath: string) {
          this.db = new BetterSqlite3(filePath, { readonly: true, fileMustExist: true });
        }

        prepare(sql: string) {
          return this.db.prepare(sql);
        }

        close() {
          this.db.close();
        }
      },
    };
  }
}

/**
 * Build job and task documents from the plugin DB. These are bounded metadata (no file
 * bodies), so they are read in one pass; the caller groups them by `scope_key` and applies
 * each scope independently. Workspace files are handled separately by
 * {@link iterateWorkspaceScopes} so a large workspace tree never accumulates in memory.
 */
export function readJobTaskDocuments(pluginDbPath: string): SearchDocument[] {
  if (!fs.existsSync(pluginDbPath)) return [];
  const { DatabaseSync } = requireSqlite();
  const db = new DatabaseSync(pluginDbPath);

  try {
    const docs: SearchDocument[] = [];
    const jobs = selectAll(db, "jobs");
    const runs = selectAll(db, "runs");

    const jobsById = new Map(jobs.map((row) => [String(row.id), row]));
    const runsById = new Map(runs.map((row) => [String(row.id), row]));
    const runsByJobId = groupBy(runs, (row) => String(row.jobId));
    const activitiesByTaskId = hasTable(db, "activities")
      ? groupByQuery(db, "SELECT * FROM activities ORDER BY timestamp ASC", (row) => String(row.taskId))
      : new Map<string, Array<Record<string, unknown>>>();

    for (const row of jobs) {
      const jobId = String(row.id);
      docs.push({
        id: `job:${jobId}`,
        type: "job",
        source_id: jobId,
        title: String(row.title ?? row.id),
        body: buildJobBody(row, runsByJobId.get(jobId) ?? []),
        scope_key: `job:${jobId}`,
        created_at: asOptionalString(row.createdAt),
        updated_at: asOptionalString(row.updatedAt),
        job_id: jobId,
        tags: ["job", String(row.status ?? "unknown")],
      });
    }

    const tasks = db.prepare("SELECT * FROM tasks").all();
    for (const row of tasks) {
      const taskId = String(row.id);
      const jobId = String(row.jobId);
      const runId = String(row.runId);
      docs.push({
        id: `task:${taskId}`,
        type: "task",
        source_id: taskId,
        title: String(row.title ?? row.id),
        body: buildTaskBody({
          taskRow: row,
          jobRow: jobsById.get(jobId),
          runRow: runsById.get(runId),
          activityRows: activitiesByTaskId.get(taskId) ?? [],
        }),
        scope_key: `job_tasks:${jobId}`,
        created_at: asOptionalString(row.createdAt),
        updated_at: latestTimestamp([
          asOptionalString(row.completedAt),
          asOptionalString(row.claimedAt),
          ...((activitiesByTaskId.get(taskId) ?? []).map((activity) => asOptionalString(activity.timestamp))),
        ]),
        job_id: jobId,
        run_id: runId,
        task_id: taskId,
        agent_id: asOptionalString(row.assignedTo),
        tags: compactTags([
          "task",
          String(row.status ?? "unknown"),
          asOptionalString(row.assignedTo),
        ]),
      });
    }

    return docs;
  } finally {
    db.close();
  }
}

/**
 * One workspace's documents, or `error` when its tree could not be crawled (an
 * unreadable directory, say). A failed workspace carries no documents and its
 * caller must keep what it indexed before: an empty set would read as "every
 * file was deleted".
 */
export type WorkspaceScope = { scopeKey: string; documents: SearchDocument[]; error?: unknown };

/**
 * Cached workspaceId -> filesystem root lookup for content enrichment. The replace path
 * receives docs carrying only workspace_id + relative path, so the root comes from the
 * plugin DB the same way {@link iterateWorkspaceScopes} derives it. Cached briefly:
 * workspace roots change on the order of user actions, not requests.
 */
export function createWorkspaceRootResolver(params: {
  pluginDbPath: string;
  workspaceBasePath: string;
  ttlMs?: number;
}): (workspaceId: string) => string | null {
  const ttlMs = params.ttlMs ?? 60_000;
  let cache = new Map<string, string>();
  let refreshedAt = 0;
  const missedAt = new Map<string, number>();

  return (workspaceId: string) => {
    const now = Date.now();
    // A workspace made since the last read must not wait out the TTL, or its files are
    // indexed by name only. An id that stays unknown reads again at most once a second.
    const unknown = !cache.has(workspaceId) && now - (missedAt.get(workspaceId) ?? 0) >= 1_000;
    if (unknown) missedAt.set(workspaceId, now);
    if (unknown || now - refreshedAt > ttlMs) {
      refreshedAt = now;
      if (fs.existsSync(params.pluginDbPath)) {
        const { DatabaseSync } = requireSqlite();
        let db: InstanceType<typeof DatabaseSync> | undefined;
        try {
          db = new DatabaseSync(params.pluginDbPath);
          const read = new Map<string, string>();
          for (const row of db.prepare("SELECT id, slug, localPath FROM workspaces").all()) {
            const id = String(row.id);
            const localPath = asOptionalString(row.localPath);
            const root = localPath ?? path.join(params.workspaceBasePath, String(row.slug ?? id));
            read.set(id, path.resolve(root));
          }
          cache = read;
        } catch {
          // A locked or mid-migration plugin DB keeps the roots already known rather than
          // failing the ingest.
        } finally {
          db?.close();
        }
      }
    }
    return cache.get(workspaceId) ?? null;
  };
}

/**
 * Yield one scope of workspace_file documents per workspace, crawling each workspace's
 * tree lazily. Streaming per workspace means the reindex holds at most one workspace's
 * file list at a time instead of every file across every workspace.
 */
export function* iterateWorkspaceScopes(
  pluginDbPath: string,
  workspaceBasePath: string,
): Generator<WorkspaceScope> {
  if (!fs.existsSync(pluginDbPath)) return;
  const { DatabaseSync } = requireSqlite();
  const db = new DatabaseSync(pluginDbPath);

  try {
    const workspaces = db.prepare("SELECT * FROM workspaces").all();
    for (const row of workspaces) {
      const workspaceId = String(row.id);
      const localPath = String(row.localPath ?? "");
      const effectiveRoot = localPath || path.join(workspaceBasePath, String(row.slug ?? workspaceId));
      if (!effectiveRoot || !fs.existsSync(effectiveRoot)) continue;

      let entries: ReturnType<typeof crawlWorkspaceFiles>;
      try {
        entries = crawlWorkspaceFiles(effectiveRoot);
      } catch (error) {
        // One workspace's tree must not end the generator, and with it every
        // workspace after it and the rest of the run.
        yield { scopeKey: `workspace_files:${workspaceId}`, documents: [], error };
        continue;
      }
      const documents: SearchDocument[] = [];
      for (const entry of entries) {
        documents.push({
          id: truncateId(`workspace_file:${workspaceId}:${entry.relativePath}`),
          type: "workspace_file",
          source_id: truncateId(`${workspaceId}:${entry.relativePath}`),
          title: entry.name,
          body: [
            entry.relativePath,
            asOptionalString(row.name),
            asOptionalString(row.slug),
            asOptionalString(row.description),
          ].filter(Boolean).join("\n"),
          scope_key: `workspace_files:${workspaceId}`,
          updated_at: entry.modifiedAt,
          workspace_id: workspaceId,
          workspace_path: entry.relativePath,
          tags: compactTags(["workspace_file", entry.extension || "noext"]),
        });
      }
      yield { scopeKey: `workspace_files:${workspaceId}`, documents };
    }
  } finally {
    db.close();
  }
}

/** Truncates to 191 chars, appending a short hash to preserve uniqueness. */
function truncateId(value: string, maxLen = 191): string {
  if (value.length <= maxLen) return value;
  const hash = crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `${value.slice(0, maxLen - 13)}:${hash}`;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function selectAll(
  db: DatabaseLike,
  tableName: string,
  suffix = "",
): Array<Record<string, unknown>> {
  if (!hasTable(db, tableName)) return [];
  return db.prepare(`SELECT * FROM ${tableName} ${suffix}`.trim()).all();
}

function hasTable(db: DatabaseLike, tableName: string): boolean {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .all(tableName);
  return rows.length > 0;
}

function compactTags(values: Array<string | undefined>): string[] {
  return values.filter((value): value is string => Boolean(value && value.trim()));
}

function latestTimestamp(values: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  let bestValue = -Infinity;

  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) continue;
    if (parsed > bestValue) {
      bestValue = parsed;
      best = value;
    }
  }

  return best;
}

function groupBy<T>(items: T[], keyFn: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const existing = groups.get(key);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  return groups;
}

function groupByQuery(
  db: DatabaseLike,
  sql: string,
  keyFn: (row: Record<string, unknown>) => string,
): Map<string, Array<Record<string, unknown>>> {
  const rows = db.prepare(sql).all();
  return groupBy(rows, keyFn);
}

function buildJobBody(
  row: Record<string, unknown>,
  runRows: Array<Record<string, unknown>>,
): string {
  const workspaces = parseJsonArray<Record<string, unknown>>(row.workspaces);
  const team = parseJsonObject(row.team);
  const members = Array.isArray(team?.members) ? team.members : [];

  const sections = [
    asOptionalString(row.shortDescription),
    asOptionalString(row.description),
    asOptionalString(row.plan),
    workspaces.length > 0
      ? `Workspaces:\n${workspaces
          .map((workspace) =>
            [
              valueToString(workspace.label),
              valueToString(workspace.uri),
              valueToString(workspace.provider),
              valueToString(workspace.mountPath),
            ].filter(Boolean).join(" | "),
          )
          .filter(Boolean)
          .join("\n")}`
      : undefined,
    members.length > 0
      ? `Team:\n${members
          .map((member) =>
            [
              valueToString(member.agentId),
              valueToString(member.role),
              ...(Array.isArray(member.capabilities)
                ? member.capabilities.map((capability: unknown) => valueToString(capability)).filter(Boolean)
                : []),
            ].filter(Boolean).join(" | "),
          )
          .filter(Boolean)
          .join("\n")}`
      : undefined,
    runRows.length > 0
      ? `Runs:\n${runRows
          .map((run) => buildRunSummary(run))
          .filter(Boolean)
          .join("\n\n")}`
      : undefined,
  ];

  return joinSections(sections);
}

function buildTaskBody(params: {
  taskRow: Record<string, unknown>;
  jobRow?: Record<string, unknown>;
  runRow?: Record<string, unknown>;
  activityRows: Array<Record<string, unknown>>;
}): string {
  const { taskRow, jobRow, runRow, activityRows } = params;
  const sections = [
    asOptionalString(taskRow.description),
    asOptionalString(taskRow.plan),
    asOptionalString(taskRow.result),
    jobRow ? buildJobContext(jobRow) : undefined,
    runRow ? buildRunContext(runRow) : undefined,
    buildActivityContext(activityRows),
  ];

  return joinSections(sections);
}

function buildJobContext(jobRow: Record<string, unknown>): string | undefined {
  const parts = [
    asOptionalString(jobRow.title),
    asOptionalString(jobRow.shortDescription),
    asOptionalString(jobRow.description),
    asOptionalString(jobRow.plan),
  ].filter(Boolean);

  if (parts.length === 0) return undefined;
  return `Job Context:\n${parts.join("\n")}`;
}

function buildRunContext(runRow: Record<string, unknown>): string | undefined {
  const parts = [
    asOptionalString(runRow.instruction),
    asOptionalString(runRow.plan),
    asOptionalString(runRow.summary),
    asOptionalString(runRow.status),
  ].filter(Boolean);

  if (parts.length === 0) return undefined;
  return `Run Context:\n${parts.join("\n")}`;
}

function buildActivityContext(activityRows: Array<Record<string, unknown>>): string | undefined {
  const lines = activityRows
    .slice(-8)
    .map((activity) =>
      [
        valueToString(activity.kind),
        valueToString(activity.agent),
        asOptionalString(activity.message),
      ].filter(Boolean).join(" | "),
    )
    .filter(Boolean);

  if (lines.length === 0) return undefined;
  return `Recent Activity:\n${lines.join("\n")}`;
}

function buildRunSummary(runRow: Record<string, unknown>): string | undefined {
  const parts = [
    asOptionalString(runRow.instruction),
    asOptionalString(runRow.plan),
    asOptionalString(runRow.summary),
    asOptionalString(runRow.status),
  ].filter(Boolean);

  return parts.length > 0 ? parts.join("\n") : undefined;
}

function joinSections(sections: Array<string | undefined>): string {
  return sections.filter(Boolean).join("\n\n");
}

function parseJsonArray<T>(value: unknown): T[] {
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function valueToString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Extensions we can usefully full-text index. */
const TEXT_EXTENSIONS = new Set([
  // prose / docs
  "md", "txt", "rst", "adoc", "org", "tex", "rtf",
  // data / config
  "csv", "tsv", "json", "jsonl", "ndjson",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "properties",
  "xml", "html", "htm", "svg",
  // code
  "js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx",
  "py", "rb", "go", "rs", "java", "kt", "scala",
  "c", "h", "cpp", "hpp", "cc", "cs", "fs",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "sql", "graphql", "gql", "prisma",
  "css", "scss", "less", "sass",
  "lua", "r", "jl", "ex", "exs", "erl", "hs",
  "swift", "m", "mm", "dart", "v", "zig",
  "tf", "hcl", "nix", "dhall",
  // misc text
  "log", "env", "makefile", "dockerfile",
]);

/** Names (no extension) we treat as text. */
const TEXT_NAMES = new Set([
  "makefile", "dockerfile", "rakefile", "gemfile",
  "procfile", "brewfile", "justfile", "vagrantfile",
  "license", "licence", "readme", "changelog", "authors",
  "todo", "contributing",
]);

// Kept in sync with `runtime/src/workspaces/watch-ignore.ts` (separate Docker
// build context prevents a direct import; `workspace-crawler-agreement.test.ts`
// pins agreement between the two crawlers).
const SKIP_DIRS = new Set([
  "node_modules", "__pycache__", ".venv", "venv", "tmp",
]);
const CAPTURE_FILE_NAME_RE = /^[a-f0-9]{32}\.json$/i;

const MAX_WORKSPACE_FILES = 5000;

function isTextFile(name: string): boolean {
  const ext = path.extname(name).replace(/^\./, "").toLowerCase();
  if (ext && TEXT_EXTENSIONS.has(ext)) return true;
  return TEXT_NAMES.has(name.toLowerCase());
}

function crawlWorkspaceFiles(root: string): Array<{
  relativePath: string;
  name: string;
  extension: string;
  modifiedAt: string;
}> {
  const results: Array<{
    relativePath: string;
    name: string;
    extension: string;
    modifiedAt: string;
  }> = [];

  // Paths first, stats second, so the cap can be applied to a sorted list.
  const candidates: Array<{ relativePath: string; name: string; abs: string }> = [];

  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isTextFile(entry.name)) continue;
      const relativePath = path.relative(root, abs).replace(/\\/g, "/");
      const segments = relativePath.split("/");
      if (
        segments.length >= 2 &&
        segments[segments.length - 2] === "captures" &&
        CAPTURE_FILE_NAME_RE.test(entry.name)
      ) {
        continue;
      }
      candidates.push({
        relativePath,
        name: entry.name,
        abs,
      });
    }
  }

  // Sort BEFORE truncating, and by the same key the plugin uses (#544). The cap
  // was applied inside the walk, so the retained set was the first N in
  // traversal order -- an arbitrary prefix, and directory iteration order is not
  // something anything promises to keep. This crawler and the plugin's must
  // select the SAME files or the two producers disagree about what a workspace
  // contains, which is the failure #522 was about in a different pair of
  // producers. Two independent walks cannot be relied on to agree on an order;
  // they can be relied on to agree on a sort.
  candidates.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );

  for (const candidate of candidates.slice(0, MAX_WORKSPACE_FILES)) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate.abs);
    } catch {
      continue; // vanished between readdir and stat -- skip, as the plugin does
    }
    results.push({
      relativePath: candidate.relativePath,
      name: candidate.name,
      extension: path.extname(candidate.name).replace(/^\./, "").toLowerCase(),
      modifiedAt: stat.mtime.toISOString(),
    });
  }

  return results;
}
