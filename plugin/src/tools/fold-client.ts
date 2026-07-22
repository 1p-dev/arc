/**
 * HTTP client for the self-hosted Fold semantic search API.
 *
 * Fold provides codebase indexing, semantic search, and memory management.
 * This client wraps the REST API exposed by a Fold instance.
 */

import { abortReasonError, getGate, gateWidthFromEnv, type GateRunOptions } from "../request-gate.js";
import { resolveDefaultFoldEndpointCredential } from "../fold-endpoint-credentials.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FoldProject = {
  id: string;
  slug: string;
  name: string;
  description?: string;
  provider: "local" | "github" | "gitlab";
  root_path: string;
  memory_count: number;
  include: string[];
  exclude: string[];
  created_at: string;
  updated_at: string;
};

export type FoldProjectStats = {
  project_id: string;
  project_slug: string;
  total_memories: number;
  memories_by_type: Record<string, number>;
  memories_by_source: Record<string, number>;
  total_links: number;
  total_vectors: number;
};

export type FoldMemory = {
  id: string;
  project_id: string;
  type: string;
  title?: string;
  content: string;
  source: "file" | "agent" | "git";
  author?: string;
  tags: string[];
  file_path?: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  line_start?: number;
  line_end?: number;
};

export type FoldSearchResult = {
  id: string;
  title?: string;
  content: string;
  snippet: string;
  score: number;
  strength: number;
  combined_score: number;
  metadata: Record<string, unknown>;
  created_at: string;
  line_start?: number;
  line_end?: number;
  /**
   * Same-file sibling sections the server grouped under this (best) hit
   * (Fold >= 0.5.24). Same item shape, one level deep, up to five. Each entry
   * carries its own line_start/line_end for targeted reads. Omitted when empty
   * and absent entirely on older servers -- treat a missing key as "no extra
   * sections", not an error. Do NOT dedupe results by file_path yourself: that
   * discards the sections the server already grouped for you.
   */
  related_sections?: FoldSearchResult[];
};

export type FoldContextItemMetadata = {
  file_path?: string;
  author?: string;
  tags?: string[];
  /** Line range of the chunk within file_path (Fold servers with the context
   *  line-metadata fix; older servers omit them -- treat absence as "whole
   *  file", not an error). */
  line_start?: number;
  line_end?: number;
};

export type FoldContextItem = {
  id: string;
  source?: "file" | "agent" | "git";
  title?: string;
  content: string;
  relevance: number;
  metadata: FoldContextItemMetadata;
};

/** POST /projects/:id/context -- Fold's task-driven, LLM-summarised context bundle. */
export type FoldContextResponse = {
  task: string;
  context: FoldContextItem[];
  summary?: string;
  suggestions: string[];
};

export type FoldReindexResponse = {
  job_id: string;
  status: string;
  message: string;
  /** Mode requested by this client call. */
  requested_force: boolean;
  /** Mode recorded on the effective job. Null means the server would not let
   *  us verify it, which callers must not treat as a confirmed full rebuild. */
  effective_force: boolean | null;
  /** True when Fold returned an already-active job instead of creating one. */
  deduplicated: boolean;
};

export type FoldJobInfo = {
  id: string;
  job_type: string;
  status: string;
  project_id?: string | null;
  metadata?: Record<string, unknown>;
};

export type FoldRelocateResponse = {
  project: FoldProject;
  /** Present only when `reindex: true` queued an incremental reconcile. */
  job_id?: string | null;
  message?: string;
};

export type FoldNotifyChangesResponse = {
  job_id: string;
  message: string;
};

export type FoldHealthResponse = {
  status: string;
  version: string;
  timestamp: string;
};

export type FoldLlmProvider = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  auth_type: string;
  has_api_key: boolean;
  has_oauth_token: boolean;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type FoldEmbeddingProvider = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  search_priority: number;
  auth_type: string;
  has_api_key: boolean;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * Hard ceiling on any single Fold API request. Fold requests used to be
 * signal-less fetches: a caller that gave up (tool timeout) left the request
 * running, burning the Fold container's small CPU quota behind its back --
 * the 2026-07-03 context_search pile-up. Every request now carries an abort
 * signal with this backstop even when the caller passes none.
 */
const FOLD_REQUEST_BACKSTOP_MS = 30_000;

/**
 * Max concurrent Fold /search requests per endpoint, process-wide (all
 * FoldClient instances pointing at the same baseUrl share one gate). Tenant
 * fold containers run with ~0.2 CPU; a handful of concurrent semantic
 * searches is all they can serve inside a per-source deadline.
 * EASY_FOLD_SEARCH_CONCURRENCY overrides; 0 = unbounded.
 */
const FOLD_SEARCH_CONCURRENCY_DEFAULT = 3;

/** Gate options for search(): timeoutMs (post-admission deadline) + admitWithinMs (queue-wait bound). */
export type FoldSearchGateOptions = GateRunOptions;

export class FoldClient {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    // Combine the caller's signal (gate deadline) with the local backstop so
    // no Fold request can outlive an abandoned caller. fetch rejects with the
    // abort reason, so gate errors surface with their own name/message. The
    // wiring must span the BODY reads too -- a stalled body would otherwise
    // hang uncancellably past the header phase, pinning a gate slot.
    const controller = new AbortController();
    const backstop = setTimeout(
      () => controller.abort(new Error(`Fold API ${method} ${path} timed out (${FOLD_REQUEST_BACKSTOP_MS}ms backstop)`)),
      FOLD_REQUEST_BACKSTOP_MS,
    );
    backstop.unref?.();
    let onAbort: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        clearTimeout(backstop);
        throw abortReasonError(signal);
      }
      onAbort = () => controller.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const res = await fetch(url.toString(), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        let detail = "";
        try {
          const errBody = (await res.json()) as { error?: { message?: string }; message?: string };
          detail = errBody?.error?.message || errBody?.message || "";
        } catch {
          detail = await res.text().catch(() => "");
        }
        throw new Error(`Fold API ${method} ${path} failed (${res.status}): ${detail}`);
      }

      if (res.status === 204 || res.headers.get("content-length") === "0") {
        return {} as T;
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(backstop);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  // -- Health ---------------------------------------------------------------

  async health(): Promise<FoldHealthResponse> {
    return this.request("GET", "/health");
  }

  // -- Projects -------------------------------------------------------------

  /**
   * List ALL projects. Fold paginates GET /projects (default page = 20), so
   * a bare call silently returns page 1 only — live-verified on a 39-project
   * tenant, where the orphan sweep, the UI's project picker and the
   * context-source sync all saw just the first 20. Pages through until
   * `total` is reached (bounded).
   */
  async listProjects(): Promise<{ projects: FoldProject[]; total: number }> {
    const pageSize = 100;
    const projects: FoldProject[] = [];
    let total = 0;
    for (let page = 0; page < 50; page++) {
      const res = await this.request<{ projects: FoldProject[]; total: number }>(
        "GET", "/projects", undefined, { limit: pageSize, offset: page * pageSize },
      );
      projects.push(...res.projects);
      total = res.total ?? projects.length;
      if (projects.length >= total || res.projects.length === 0) break;
    }
    return { projects, total };
  }

  async getProject(idOrSlug: string): Promise<FoldProject> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}`);
  }

  async createProject(params: {
    slug: string;
    name: string;
    description?: string;
    provider?: "local" | "github" | "gitlab";
    root_path: string;
    include?: string[];
    exclude?: string[];
  }): Promise<FoldProject> {
    return this.request("POST", "/projects", {
      slug: params.slug,
      name: params.name,
      description: params.description,
      provider: params.provider ?? "local",
      root_path: params.root_path,
      include: params.include ?? ["**/*"],
      exclude: params.exclude,
    });
  }

  async updateProject(
    idOrSlug: string,
    params: Partial<Pick<FoldProject, "name" | "description" | "include" | "exclude">>,
  ): Promise<FoldProject> {
    return this.request("PATCH", `/projects/${encodeURIComponent(idOrSlug)}`, params);
  }

  async deleteProject(idOrSlug: string): Promise<void> {
    await this.request("DELETE", `/projects/${encodeURIComponent(idOrSlug)}`);
  }

  async getProjectStats(idOrSlug: string): Promise<FoldProjectStats> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}/stats`);
  }

  async getJob(jobId: string): Promise<FoldJobInfo> {
    return this.request("GET", `/status/jobs/${encodeURIComponent(jobId)}`);
  }

  /**
   * Queue a reindex. By default this is incremental -- the server skips
   * unchanged files (content hash + index-format version), so it's cheap.
   * Pass `force: true` to bypass change detection and re-summarise EVERY
   * file: a full rebuild whose LLM token cost scales with the index size
   * (servers >= 0.5.12). Reserve force for "the index is wrong / re-summarise
   * everything"; never fire it in a loop.
   */
  async reindexProject(
    idOrSlug: string,
    opts?: { force?: boolean },
  ): Promise<FoldReindexResponse> {
    const requestedForce = opts?.force === true;
    const response = await this.request<{
      job_id: string;
      status: string;
      message: string;
      requested_force?: boolean;
      effective_force?: boolean;
      deduplicated?: boolean;
    }>(
      "POST",
      `/projects/${encodeURIComponent(idOrSlug)}/reindex`,
      requestedForce ? { force: true } : undefined,
    );

    const deduplicated = response.deduplicated ?? /already (?:queued|in progress)/iu.test(response.message);
    let effectiveForce = typeof response.effective_force === "boolean"
      ? response.effective_force
      : null;

    // Current Fold servers expose the effective mode on the job metadata but
    // older reindex responses omit it. Force requests are always verified from
    // the effective job. Deduplicated normal requests are also inspected since
    // they may have joined an active force pass.
    if (effectiveForce === null && response.job_id && (requestedForce || deduplicated)) {
      try {
        const job = await this.getJob(response.job_id);
        const jobForce = job.metadata?.force;
        effectiveForce = typeof jobForce === "boolean" ? jobForce : null;
      } catch {
        effectiveForce = null;
      }
    } else if (effectiveForce === null) {
      effectiveForce = false;
    }

    return {
      ...response,
      requested_force: requestedForce,
      effective_force: effectiveForce,
      deduplicated,
    };
  }

  /**
   * Move a LOCAL project's `root_path` to a new location. By default this is a
   * pure metadata swap: memories are keyed by `slug + relative path`, so the
   * same files at the same relative paths under the new root leave every
   * memory/vector/Qdrant point valid — nothing is re-embedded and Qdrant is not
   * touched. The server also re-points its own file watcher and quiesces any
   * in-flight index jobs. Pass `reindex: true` to additionally queue an
   * incremental (non-force) reconcile that hash-skips unchanged files and prunes
   * anything that didn't make the move. Move the files FIRST — the new dir must
   * exist and be readable or the server rejects with 400. Local provider only.
   */
  async relocateProject(
    idOrSlug: string,
    params: { new_root_path: string; reindex?: boolean },
  ): Promise<FoldRelocateResponse> {
    return this.request(
      "POST",
      `/projects/${encodeURIComponent(idOrSlug)}/relocate`,
      params.reindex
        ? { new_root_path: params.new_root_path, reindex: true }
        : { new_root_path: params.new_root_path },
    );
  }

  // -- Memories -------------------------------------------------------------

  async listMemories(
    projectIdOrSlug: string,
    params?: { limit?: number; offset?: number },
  ): Promise<{ memories: FoldMemory[]; total: number }> {
    return this.request("GET", `/projects/${encodeURIComponent(projectIdOrSlug)}/memories`, undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async addMemory(
    projectIdOrSlug: string,
    params: { content: string; title?: string; tags?: string[] },
  ): Promise<FoldMemory> {
    return this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/memories`, params);
  }

  async deleteMemory(projectIdOrSlug: string, memoryId: string): Promise<void> {
    await this.request("DELETE", `/projects/${encodeURIComponent(projectIdOrSlug)}/memories/${encodeURIComponent(memoryId)}`);
  }

  // -- Search ---------------------------------------------------------------

  /**
   * Semantic search, admitted through the per-endpoint concurrency gate.
   * All searches against this baseUrl -- from any FoldClient instance, any
   * session, any tool call -- queue FIFO behind the gate width, so a fan-out
   * burst degrades to queueing instead of flooring the Fold container.
   * `opts.timeoutMs` is an execution deadline measured after admission;
   * `opts.admitWithinMs` sheds the search (GateSkippedError) if the backend
   * is saturated. Omit both for plain gated behaviour (non-search Fold API
   * calls stay ungated).
   */
  async search(
    projectIdOrSlug: string,
    params: { query: string; limit?: number; min_score?: number; source?: "agent" | "file" | "git"; after?: string; before?: string },
    opts?: FoldSearchGateOptions,
  ): Promise<{ query: string; results: FoldSearchResult[] }> {
    const gate = getGate(
      `fold-search:${this.baseUrl}`,
      gateWidthFromEnv("EASY_FOLD_SEARCH_CONCURRENCY", FOLD_SEARCH_CONCURRENCY_DEFAULT),
    );
    return gate.run(opts ?? {}, (signal) =>
      this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/search`, params, undefined, signal),
    );
  }

  /**
   * Task-driven context bundle (POST /projects/:id/context): the most relevant
   * memories for a task plus an LLM summary. Heavier than search() (the server
   * runs a vector search AND an LLM call), so it shares the same per-endpoint
   * search gate. Context items carry metadata.line_start/line_end on servers
   * with the context line-metadata fix; older servers omit them.
   */
  async contextBundle(
    projectIdOrSlug: string,
    params: { task: string; sources?: Array<"agent" | "file" | "git">; limit?: number; include_similar?: boolean },
    opts?: FoldSearchGateOptions,
  ): Promise<FoldContextResponse> {
    const gate = getGate(
      `fold-search:${this.baseUrl}`,
      gateWidthFromEnv("EASY_FOLD_SEARCH_CONCURRENCY", FOLD_SEARCH_CONCURRENCY_DEFAULT),
    );
    return gate.run(opts ?? {}, (signal) =>
      this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/context`, params, undefined, signal),
    );
  }

  // -- LLM Providers --------------------------------------------------------

  async listLlmProviders(): Promise<FoldLlmProvider[]> {
    return this.request("GET", "/providers/llm");
  }

  async createLlmProvider(params: {
    name: string;
    enabled?: boolean;
    priority?: number;
    auth_type?: string;
    api_key?: string;
    config?: Record<string, unknown>;
  }): Promise<FoldLlmProvider> {
    return this.request("POST", "/providers/llm", params);
  }

  async updateLlmProvider(
    id: string,
    params: { enabled?: boolean; priority?: number; api_key?: string; config?: Record<string, unknown> },
  ): Promise<FoldLlmProvider> {
    return this.request("PUT", `/providers/llm/${encodeURIComponent(id)}`, params);
  }

  async deleteLlmProvider(id: string): Promise<void> {
    await this.request("DELETE", `/providers/llm/${encodeURIComponent(id)}`);
  }

  // -- Embedding Providers --------------------------------------------------

  async listEmbeddingProviders(): Promise<FoldEmbeddingProvider[]> {
    return this.request("GET", "/providers/embedding");
  }

  async createEmbeddingProvider(params: {
    name: string;
    enabled?: boolean;
    priority?: number;
    search_priority?: number;
    auth_type?: string;
    api_key?: string;
    config?: Record<string, unknown>;
  }): Promise<FoldEmbeddingProvider> {
    return this.request("POST", "/providers/embedding", params);
  }

  async updateEmbeddingProvider(
    id: string,
    params: { enabled?: boolean; priority?: number; search_priority?: number; api_key?: string; config?: Record<string, unknown> },
  ): Promise<FoldEmbeddingProvider> {
    return this.request("PUT", `/providers/embedding/${encodeURIComponent(id)}`, params);
  }

  async deleteEmbeddingProvider(id: string): Promise<void> {
    await this.request("DELETE", `/providers/embedding/${encodeURIComponent(id)}`);
  }

  // -- Notify Changes -------------------------------------------------------

  async notifyChanges(
    projectIdOrSlug: string,
    params: { changed?: string[]; removed?: string[] },
  ): Promise<FoldNotifyChangesResponse> {
    return this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/notify-changes`, params);
  }

  // -- Files ----------------------------------------------------------------

  async readFile(projectIdOrSlug: string, filePath: string): Promise<string> {
    const url = new URL(`${this.baseUrl}/projects/${encodeURIComponent(projectIdOrSlug)}/files/${filePath}`);
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      throw new Error(`Fold file read failed (${res.status}): ${filePath}`);
    }
    return res.text();
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let _client: { credentialId: string; client: FoldClient } | null = null;
let _configCache: { url: string | null } | undefined;

function readFoldConfigFromOpenclaw(): { url: string | null } {
  if (_configCache !== undefined) return _configCache;
  try {
    // Lazy require so unit tests that stub `fs` don't break.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("fs") as typeof import("fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getConfigPath } = require("../openclaw-paths.js") as typeof import("../openclaw-paths.js");
    const raw = fs.readFileSync(getConfigPath(), "utf-8");
    const parsed = JSON.parse(raw) as { fold?: { url?: unknown } };
    const url = typeof parsed?.fold?.url === "string" && parsed.fold.url.trim() ? parsed.fold.url.trim() : null;
    _configCache = { url };
  } catch {
    _configCache = { url: null };
  }
  return _configCache;
}

function resolveFoldUrl(): string | null {
  // The URL is non-secret routing metadata. Credential resolution and legacy
  // token migration are owned by fold-endpoint-credentials.
  const envUrl = process.env.FOLD_URL?.trim() || null;
  return envUrl ?? readFoldConfigFromOpenclaw().url;
}

export async function getFoldClient(): Promise<FoldClient | null> {
  const resolved = await resolveDefaultFoldEndpointCredential();
  if (!resolved) return null;
  if (_client?.credentialId === resolved.credentialId) return _client.client;
  const client = new FoldClient(resolved.url, resolved.token);
  _client = { credentialId: resolved.credentialId, client };
  return client;
}

export function isFoldConfigured(): boolean {
  return Boolean(resolveFoldUrl());
}

/** The resolved Fold endpoint URL (env-first, openclaw.json fallback),
 *  trailing-slash-normalised. Null when unconfigured. Lets callers compare a
 *  stored `fold_endpoint_url` against the endpoint the client actually talks
 *  to — healing a binding against the WRONG endpoint on multi-endpoint
 *  installs would corrupt it. */
export function getFoldBaseUrl(): string | null {
  const url = resolveFoldUrl();
  return url ? url.replace(/\/+$/, "") : null;
}
