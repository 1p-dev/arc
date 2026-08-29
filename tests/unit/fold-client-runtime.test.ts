import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FoldApiError,
  FoldClient,
  isKnownFoldProjectActivity,
  isKnownFoldProjectHealthStatus,
  isKnownFoldProjectPausePhase,
} from "../../easyclaw/src/knowledge/fold-client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("FoldClient project runtime API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the exact root-relative health, range usage and job usage routes", async () => {
    const calls: Array<{ method: string; path: string; search: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      calls.push({
        method: init?.method ?? "GET",
        path: parsed.pathname,
        search: parsed.search,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (parsed.pathname.endsWith("/health")) {
        return jsonResponse({
          project: { id: "canonical-id", slug: "notes", name: "Notes" },
          status: "future_health_state",
          activity: "future_activity",
          description: "A future state.",
          pause: {
            paused: false,
            phase: "future_phase",
            paused_at: null,
            until: null,
            automatic_resume: false,
            deferred_work: {
              files: false,
              commits: false,
              full_reindex: false,
              full_commit_sync: false,
            },
          },
          queue: {
            pending: 0,
            running: 0,
            retrying: 0,
            paused: 0,
            waiting: 0,
            failed_last_24_hours: 0,
          },
          indexing: {
            in_progress: false,
            job_id: null,
            processed_items: null,
            total_items: null,
            progress_percent: null,
            last_indexed_at: null,
            token_usage: null,
          },
          errors: { count_last_24_hours: 0, last_error_at: null, issues: [] },
          checked_at: "2026-07-30T12:00:00Z",
        });
      }
      if (parsed.pathname.includes("/jobs/")) {
        return jsonResponse({
          job_id: "job/1",
          project_id: "canonical-id",
          operation: "indexing",
          input_tokens: 1,
          output_tokens: 2,
          total_tokens: 3,
          llm_tokens: 3,
          semantic_tokens: 0,
          indexing_tokens: 3,
          search_tokens: 0,
          other_tokens: 0,
          requests: 1,
          estimated_requests: 0,
          accuracy: "measured",
          updated_at: "2026-07-30T12:00:00Z",
        });
      }
      return jsonResponse({
        from: "2026-07-29T00:00:00Z",
        until: "2026-07-30T00:00:00Z",
        totals: {},
        daily: [],
      });
    });
    const client = new FoldClient("https://fold.example.test/", "token");

    const health = await client.getProjectHealth("notes", {
      include_usage: true,
      range: "7d",
    });
    await client.getProjectTokenUsage("canonical-id", {
      from: "2026-07-29T00:00:00Z",
      until: "2026-07-30T00:00:00Z",
    });
    const job = await client.getProjectJobTokenUsage("canonical-id", "job/1");

    expect(health.status).toBe("future_health_state");
    expect(health.activity).toBe("future_activity");
    expect(health.pause.phase).toBe("future_phase");
    expect(job.job_id).toBe("job/1");
    expect(calls).toEqual([
      {
        method: "GET",
        path: "/projects/notes/health",
        search: "?include_usage=true&range=7d",
        body: undefined,
      },
      {
        method: "GET",
        path: "/projects/canonical-id/token-usage",
        search: "?from=2026-07-29T00%3A00%3A00Z&until=2026-07-30T00%3A00%3A00Z",
        body: undefined,
      },
      {
        method: "GET",
        path: "/projects/canonical-id/jobs/job%2F1/token-usage",
        search: "",
        body: undefined,
      },
    ]);
    expect(isKnownFoldProjectHealthStatus(health.status)).toBe(false);
    expect(isKnownFoldProjectActivity(health.activity)).toBe(false);
    expect(isKnownFoldProjectPausePhase(health.pause.phase)).toBe(false);
    expect(isKnownFoldProjectHealthStatus("indexing_pausing")).toBe(true);
  });

  it("supports missing, null and timed pause bodies and bodyless resume", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (init?.method === "DELETE") {
        return jsonResponse({
          project_id: "project-id",
          resumed_jobs: 1,
          queued_jobs: 2,
          description: "Active.",
        });
      }
      return jsonResponse({
        project_id: "project-id",
        pause: {
          paused: true,
          phase: "paused",
          paused_at: "2026-07-30T12:00:00Z",
          until: null,
          automatic_resume: false,
          deferred_work: {
            files: false,
            commits: false,
            full_reindex: false,
            full_commit_sync: false,
          },
        },
        description: "Paused.",
      });
    });
    const client = new FoldClient("https://fold.example.test", "token");

    await client.pauseProject("project-id");
    await client.pauseProject("project-id", { until: null });
    await client.pauseProject("project-id", { until: "2026-07-31T12:00:00Z" });
    await client.resumeProject("project-id");

    expect(calls).toEqual([
      { method: "PUT", body: undefined },
      { method: "PUT", body: { until: null } },
      { method: "PUT", body: { until: "2026-07-31T12:00:00Z" } },
      { method: "DELETE", body: undefined },
    ]);
  });

  it.each([
    [400, "VALIDATION_ERROR"],
    [401, "INVALID_TOKEN"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
    [500, "INTERNAL_ERROR"],
  ])("preserves status %s and structured error code", async (status, code) => {
    vi.stubGlobal("fetch", async () =>
      jsonResponse({ error: { code, message: "diagnostic detail" } }, status));
    const client = new FoldClient("https://fold.example.test", "token");

    const error = await client.getProjectHealth("project-id").catch((value) => value);

    expect(error).toBeInstanceOf(FoldApiError);
    expect(error).toMatchObject({ status, code, method: "GET", path: "/projects/project-id/health" });
  });
});
