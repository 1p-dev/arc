/**
 * files_search -- workspace-local FTS5 + flows search.
 *
 * Dedicated tool for sandboxed / customer-facing agents. Only returns
 * hits from the caller's own workspace and workspace-local flows. No
 * Fold, no sessions, no agent/job/task lookups, no management actions.
 *
 * Deliberately separate from `context_search` so the invariant (sandbox
 * cannot reach cross-workspace or cross-tenant context) is structural
 * rather than a per-feature policy check. If `context_search` grows a
 * new provider or parameter later, nothing about this tool changes.
 */

import { querySearchIndex, type SearchQueryResult } from "easy/plugin-sdk/easy-search";
import { searchFlows, type SearchableFlow } from "easy/plugin-sdk/easy-flowdown-tools";
import {
  getAgentWorkspaceIdSync,
  workspaceGetDefault,
} from "easy/plugin-sdk/easy-workspaces";
import { toolErrorResult } from "easy/plugin-sdk/easy-tool-registry";

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_FTS5_LIMIT = 5;
const DEFAULT_FLOWS_LIMIT = 2;

type FilesSearchParams = {
  keywords?: string;
  query?: string;
  limit?: number;
  timeout?: number;
};

type Result = {
  provider: "fts5" | "flows";
  path: string;
  snippet: string;
};

export function createFilesSearchTool(agentId: string, workspaceDir?: string) {
  return {
    name: "files_search",
    label: "Files Search",
    description:
      "Keyword search over files in your workspace. Returns matching paths with short snippets.",
    parameters: {
      type: "object",
      properties: {
        keywords: {
          type: "string",
          description: "Keywords to search for. Required.",
        },
        limit: {
          type: "number",
          description: "Maximum total results (default: 7).",
        },
        timeout: {
          type: "number",
          description: "Per-provider timeout in ms (default: 2000).",
        },
      },
      required: ["keywords"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const p = params as FilesSearchParams;
      const keywords = (p.keywords ?? p.query ?? "").trim();
      if (!keywords) {
        return toolErrorResult(
          "missing_keywords",
          "keywords required",
          "files_search: error | keywords required",
        );
      }
      try {
        return await runSearch(agentId, keywords, workspaceDir, p);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolErrorResult(
          "search_failed",
          msg,
          `files_search: error | ${msg}`,
        );
      }
    },
  };
}

async function runSearch(
  agentId: string,
  keywords: string,
  workspaceDir: string | undefined,
  params: FilesSearchParams,
): Promise<string> {
  const startTime = performance.now();
  const timeoutMs = params.timeout ?? DEFAULT_TIMEOUT_MS;
  const workspaceId = getAgentWorkspaceIdSync(agentId);

  const searches: Array<{ label: string; promise: Promise<Result[]> }> = [];

  // FTS5 workspace_file docs, pinned to this agent's workspace_id.
  // Without a workspace id we skip FTS5 entirely rather than risk
  // leaking files from other workspaces.
  if (workspaceId) {
    searches.push({
      label: "fts5",
      // Mirror the outer withTimeout in the indexer gate: if this call's race
      // expires while the query is still queued, the gate sheds it instead of
      // leaving an orphan to run against the indexer with no consumer.
      promise: searchWorkspaceFiles(keywords, DEFAULT_FTS5_LIMIT, workspaceId, {
        admitWithinMs: timeoutMs,
        timeoutMs,
      }),
    });
  }

  // Workspace-local .flow.md (+ default workspace as shared library).
  if (workspaceDir) {
    searches.push({
      label: "flows",
      promise: searchLocalFlows(keywords, DEFAULT_FLOWS_LIMIT, workspaceDir),
    });
  }

  const settled = await Promise.allSettled(
    searches.map(({ promise }) => withTimeout(promise, timeoutMs)),
  );

  const results: Result[] = [];
  const errors: string[] = [];
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    const label = searches[i].label;
    if (outcome.status === "fulfilled") {
      results.push(...outcome.value);
    } else {
      const reason = outcome.reason;
      const msg = reason instanceof TimeoutError
        ? `timed out (${timeoutMs}ms)`
        : reason instanceof Error
          ? reason.message
          : String(reason);
      errors.push(`[${label}] ${msg}`);
    }
  }

  const capped = dedupeByPath(results).slice(0, params.limit ?? 7);
  const elapsed = Math.round(performance.now() - startTime);

  return format({
    keywords,
    results: capped,
    errors,
    elapsed,
    noWorkspace: !workspaceId,
  });
}

async function searchWorkspaceFiles(
  keywords: string,
  limit: number,
  workspaceId: string,
  gateOpts?: { timeoutMs?: number; admitWithinMs?: number },
): Promise<Result[]> {
  const safeWs = workspaceId.replace(/"/g, "");
  const filter = `type = "workspace_file" AND workspace_id = "${safeWs}"`;
  const result: SearchQueryResult = await querySearchIndex(
    {
      q: keywords,
      filter,
      limit,
    },
    gateOpts,
  );
  const out: Result[] = [];
  for (const hit of result.hits) {
    const wsPath = (hit.workspace_path as string) ?? (hit.title as string) ?? "";
    const body = stripHighlight((hit.hl_body as string) ?? "") || ((hit.body as string) ?? "");
    const title = (hit.title as string) ?? "";
    const snippet = truncate(title || body, 120);
    if (!wsPath || !snippet) continue;
    out.push({ provider: "fts5", path: wsPath, snippet });
  }
  return out;
}

async function searchLocalFlows(
  keywords: string,
  limit: number,
  workspaceDir: string,
): Promise<Result[]> {
  let globalWorkspacePath: string | undefined;
  try {
    const defaultWs = await workspaceGetDefault();
    if (defaultWs?.localPath) globalWorkspacePath = defaultWs.localPath;
  } catch {
    // best-effort
  }
  const flows = searchFlows(
    keywords,
    { agentWorkspacePath: workspaceDir, globalWorkspacePath },
    limit,
  );
  return flows.map((f: SearchableFlow) => {
    const fallback = `(flow with ${f.stepNames.length} steps)`;
    return {
      provider: "flows" as const,
      path: f.path,
      snippet: truncate(f.description || fallback, 120),
    };
  });
}

function dedupeByPath(results: Result[]): Result[] {
  const seen = new Set<string>();
  const out: Result[] = [];
  for (const r of results) {
    const key = r.path.replace(/:\d+(-\d+)?$/, "").trim();
    if (!key) {
      out.push(r);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function format(opts: {
  keywords: string;
  results: Result[];
  errors: string[];
  elapsed: number;
  noWorkspace: boolean;
}): string {
  const lines: string[] = [];
  const flags: string[] = [`${opts.elapsed}ms`, `${opts.results.length} results`];
  if (opts.errors.length > 0) flags.push(`${opts.errors.length} error(s)`);
  lines.push(`files_search: "${opts.keywords}" | ${flags.join(" | ")}`);
  lines.push("");
  for (const r of opts.results) {
    lines.push(`[${r.provider}] | ${r.path}`);
    lines.push(`  ${r.snippet}`);
    lines.push("");
  }
  for (const e of opts.errors) {
    lines.push(e);
    lines.push("");
  }
  if (opts.noWorkspace && opts.results.length === 0) {
    lines.push("(no workspace registered yet)");
  }
  return lines.join("\n").trimEnd();
}

function stripHighlight(s: string): string {
  return s.replace(/<\/?mark>/g, "");
}

function truncate(str: string, maxLen: number): string {
  if (!str) return "";
  const clean = str.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3) + "...";
}

class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
