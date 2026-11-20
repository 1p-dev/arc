/**
 * An agent's own `context_search` says which of its memory spaces it could
 * not ask (Frank, 2026-11-20: the operator's memory search said so after the
 * first repair, an agent's did not): a space its automatic search reaches but
 * that has no search index here is named, by its title beside its ref, with
 * the step that gives it one, on the raw answer's Skipped line and the hits
 * answer's Not searched line. A space the agent's search would not reach is
 * not named, and nor is anything when the call names its sources. Over the
 * real stores and the real fan-out.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const contextSourceMocks = vi.hoisted(() => ({ getClientForSource: vi.fn() }));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: contextSourceMocks.getClientForSource,
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { createProject } from "player-one/plugin-sdk/projects";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { handleSearchWithHits } from "../../runtime/src/search/context-search.js";

const PUBLIC_HOST = "arc.example.com";
const NO_INDEX = "no search index here, so not searched: attach one on its Memories page (Connect search)";
const FOLD_ONLY = {
  fts5: 0,
  skills: 0,
  flows: 0,
  triggers: 0,
  tools: 0,
  forge_templates: 0,
  agents: 0,
  fold: 3,
};

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-unindexed-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `https://${PUBLIC_HOST}`);
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  contextSourceMocks.getClientForSource.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** One of the instance's own shared spaces with no Fold binding, so no search index here. */
function unindexedSpace(slug: string, title: string, owners: string[] = []): string {
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, title, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
    ) VALUES (?, ?, ?, 'internal', NULL, ?, '[]', ?, NULL, NULL, 0, ?, ?, 'shared', NULL)`)
    .run(
      slug,
      join(directory, slug, "workspace"),
      join(directory, slug, "memory"),
      title,
      JSON.stringify({ audience: "internal", owners, agents: {} }),
      now,
      now,
    );
  return (
    getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as {
      memory_id: string;
    }
  ).memory_id;
}

function arcRef(memoryId: string): string {
  return `arc://${PUBLIC_HOST}/${memoryId}`;
}

/** A project that reaches an unindexed space, with one it does not reach and one another agent owns. */
function seed() {
  const projectId = createProject({ name: "Ops" }).id;
  const ops = unindexedSpace("ops", "Ops runbook");
  setProjectMemoryAccess({ projectId, memoryId: "ops", linkPolicy: "use" });
  const elsewhere = unindexedSpace("elsewhere", "Somewhere else");
  const private_ = unindexedSpace("someone-elses", "Someone else's engram", ["other-agent"]);
  setProjectMemoryAccess({ projectId, memoryId: "someone-elses", linkPolicy: "use" });
  return { projectId, ops, elsewhere, private_ };
}

describe("an agent's context_search names its memory spaces with no search index", () => {
  it("on the raw answer's Skipped line and the hits answer's Not searched line, with the step", async () => {
    const { projectId, ops } = seed();

    const result = await handleSearchWithHits(
      "main",
      { query: "restart order", providers: FOLD_ONLY },
      undefined,
      projectId,
    );

    const named = `Ops runbook (${arcRef(ops)}) (${NO_INDEX}`;
    expect(result.text).toMatch(/^Skipped: .*Ops runbook/m);
    expect(result.text).toContain(named);
    expect(result.notSearched).toContain(named);
  });

  it("names only the spaces its automatic search reaches: not one outside its project, nor another agent's own", async () => {
    const { projectId, elsewhere, private_ } = seed();

    const result = await handleSearchWithHits(
      "main",
      { query: "restart order", providers: FOLD_ONLY },
      undefined,
      projectId,
    );

    expect(result.text).not.toContain(arcRef(elsewhere));
    expect(result.text).not.toContain("Somewhere else");
    expect(result.text).not.toContain(arcRef(private_));
  });

  it("offers memory_system_attach_fold where the instance has a Fold of its own", async () => {
    vi.stubEnv("FOLD_URL", "https://fold.invalid");
    const { projectId } = seed();

    const result = await handleSearchWithHits(
      "main",
      { query: "restart order", providers: FOLD_ONLY },
      undefined,
      projectId,
    );

    expect(result.notSearched).toContain(`${NO_INDEX}, or with memory_system_attach_fold)`);
  });

  // A space with no source was skipped before its access was read, so a row
  // whose access cannot be read (no `agents`) never reached the resolver; it
  // must still not break the search, or any other reader of the snapshot.
  it("leaves out a space whose access cannot be read, and still answers", async () => {
    const { projectId, ops } = seed();
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO memory_systems (slug, workspace_path, system_root, audience, title, categories, access_json,
           is_legacy_engram, created_at, updated_at, space_kind)
         VALUES ('unreadable', ?, ?, 'internal', 'Unreadable', '[]', '{"audience":"internal","owners":[]}', 0, ?, ?, 'shared')`,
      )
      .run(join(directory, "unreadable", "workspace"), join(directory, "unreadable", "memory"), now, now);

    const result = await handleSearchWithHits(
      "main",
      { query: "restart order", providers: FOLD_ONLY },
      undefined,
      projectId,
    );

    expect(result.notSearched).toContain(`Ops runbook (${arcRef(ops)})`);
    expect(result.text).not.toContain("Unreadable");
  });

  it("adds nothing when the call names its sources", async () => {
    const { projectId, ops } = seed();

    const result = await handleSearchWithHits(
      "main",
      { query: "restart order", providers: FOLD_ONLY, sources: ["fold:nowhere"] },
      undefined,
      projectId,
    );

    expect(result.text).not.toContain(arcRef(ops));
    expect(result.text).not.toContain("no search index here");
  });
});
