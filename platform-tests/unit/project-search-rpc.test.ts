import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const querySearchIndex = vi.hoisted(() => vi.fn());
vi.mock("../../runtime/src/search/search-indexer.js", () => ({
  querySearchIndex,
  getSearchIndexerStatus: vi.fn(),
  triggerSearchIndexerFullReindex: vi.fn(),
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { searchEventsHandlers } from "../../runtime/src/gateway/server-methods/search-events.js";
import { sessionIndexSetProjectId } from "../../runtime/src/chat-catalog/session-index.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-project-search-rpc-"));
  setDbPathForTests(join(directory, "test.db"));
  querySearchIndex.mockReset();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function searchHandler(): (request: any) => Promise<void> {
  // A core handler now, not a plugin registration: the table IS the surface.
  return searchEventsHandlers["search.query"] as (request: any) => Promise<void>;
}

describe("project-scoped search.query RPC", () => {
  it("over-fetches, filters all memberships, preserves global skills, and trims to the requested limit", async () => {
    const project = createProject({ name: "Search scope" });
    linkEntity("agent", "agent-1", project.id);
    linkEntity("workspace", "workspace-1", project.id);
    linkEntity("job", "job-1", project.id);
    sessionIndexSetProjectId("agent:main:aa:search", project.id);
    const hits = [
      { type: "job", job_id: "job-1", title: "job" },
      { type: "workspace_file", workspace_id: "workspace-1", title: "workspace" },
      { type: "agent", agent_id: "agent-1", title: "agent" },
      { type: "session_message", session_key: "agent:main:aa:search", title: "session" },
      { type: "skill", source_id: "global", title: "skill" },
      { type: "job", job_id: "other", title: "leak" },
    ];
    querySearchIndex.mockResolvedValue({ hits, total: hits.length, limit: 6, offset: 0 });
    let response: { ok: boolean; payload: any } | undefined;

    await searchHandler()({
      params: { q: "needle", projectId: project.id, limit: 2, offset: 3, sort: "recent" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });

    // Membership goes to the indexer so ranking and limiting happen inside the
    // authorised set; without it, in-Project hits ranked below the fetch cutoff are
    // lost before the filter below ever sees them (issue #258).
    expect(querySearchIndex).toHaveBeenCalledWith(
      {
        q: "needle",
        type: undefined,
        filter: undefined,
        limit: 6,
        offset: 3,
        sort: "recent",
        membership: {
          // Built-in agents ride along with the linked one; assert the link, not the
          // platform's default roster, which is free to change.
          agents: expect.arrayContaining(["agent-1"]),
          workspaces: ["workspace-1"],
          jobs: ["job-1"],
          sessions: ["agent:main:aa:search"],
        },
      },
      { admitWithinMs: 4_000 },
    );
    expect(response).toEqual({
      ok: true,
      payload: { hits: hits.slice(0, 2), total: hits.length, estimatedTotalHits: 2, limit: 2, offset: 0 },
    });
  });

  it("leaves unscoped results unchanged and clamps scoped limits to the service maximum", async () => {
    const raw = { hits: [{ type: "unknown" }], total: 1, limit: 999, offset: 0 };
    querySearchIndex.mockResolvedValue(raw);
    let response: { ok: boolean; payload: any } | undefined;
    const handler = searchHandler();

    await handler({
      params: { q: "all", limit: 999 },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({ ok: true, payload: raw });
    expect(querySearchIndex).toHaveBeenLastCalledWith(
      { q: "all", type: undefined, filter: undefined, limit: 999, offset: undefined, sort: undefined },
      { admitWithinMs: 4_000 },
    );

    const project = createProject({ name: "Clamp" });
    await handler({
      params: { q: "all", projectId: project.id, limit: 999 },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(querySearchIndex).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 200 }),
      { admitWithinMs: 4_000 },
    );
    expect(response?.payload.limit).toBe(200);
  });

  it("returns the stable search_query_failed envelope", async () => {
    querySearchIndex.mockRejectedValue(new Error("index offline"));
    let response: { ok: boolean; payload: any } | undefined;
    await searchHandler()({
      params: { q: "needle" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({
      ok: false,
      payload: { error: "search_query_failed", message: "index offline" },
    });
  });
});
