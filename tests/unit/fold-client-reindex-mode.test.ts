import { afterEach, describe, expect, it, vi } from "vitest";

import { FoldClient } from "../../easyclaw/src/knowledge/fold-client.js";

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("FoldClient reindex effective mode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("inspects a deduplicated job instead of assuming a force request took effect", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(`${init?.method ?? "GET"} ${pathname}`);
      if (pathname.endsWith("/reindex")) {
        return jsonResponse({
          job_id: "existing-normal-job",
          status: "running",
          message: "Reindex already in progress for project notes (job existing-normal-job)",
        });
      }
      if (pathname.endsWith("/status/jobs/existing-normal-job")) {
        return jsonResponse({
          id: "existing-normal-job",
          job_type: "reindex_repo",
          status: "running",
          metadata: { force: false },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });
    const client = new FoldClient("https://fold.example.test", "test-token");

    const result = await client.reindexProject("registered-project-id", { force: true });

    expect(result).toMatchObject({
      job_id: "existing-normal-job",
      requested_force: true,
      effective_force: false,
      deduplicated: true,
    });
    expect(calls).toEqual([
      "POST /projects/registered-project-id/reindex",
      "GET /status/jobs/existing-normal-job",
    ]);
  });

  it("reports the verified mode for a newly queued force job", async () => {
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith("/reindex")) {
        return jsonResponse({
          job_id: "new-force-job",
          status: "pending",
          message: "Force reindex job queued for project notes",
        });
      }
      return jsonResponse({
        id: "new-force-job",
        job_type: "reindex_repo",
        status: "pending",
        metadata: { force: true },
      });
    });
    const client = new FoldClient("https://fold.example.test", "test-token");

    await expect(client.reindexProject("registered-project-id", { force: true })).resolves.toMatchObject({
      requested_force: true,
      effective_force: true,
      deduplicated: false,
    });
  });

  it("keeps a force job unverified when its metadata omits the mode", async () => {
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith("/reindex")) {
        return jsonResponse({
          job_id: "mode-unknown-job",
          status: "pending",
          message: "Reindex job queued for project notes",
        });
      }
      return jsonResponse({
        id: "mode-unknown-job",
        job_type: "reindex_repo",
        status: "pending",
        metadata: {},
      });
    });
    const client = new FoldClient("https://fold.example.test", "test-token");

    await expect(client.reindexProject("registered-project-id", { force: true })).resolves.toMatchObject({
      requested_force: true,
      effective_force: null,
      deduplicated: false,
    });
  });
});
