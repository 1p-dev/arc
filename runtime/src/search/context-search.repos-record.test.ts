/**
 * End-to-end tests for per-session searched-repo recording in `context_search`
 * (T-1212-repo-search-report-line):
 * - A `repos` search, an explicit `sources` search, and an automatic project
 *   search each record their answering repository space on `SessionEntry.searchedRepos`.
 * - A timed-out repository space NEVER appears in `searchedRepos` (even while
 *   another repo that answered in the same call does).
 * - A refused search (>10 repos) and a trimmed repository source (pushed past
 *   the source ceiling) NEVER appear in `searchedRepos`.
 * - Multiple connected branches of one repo disambiguate with `@branch`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  extraAutoSources: [] as Array<{ id: string; slug: string }>,
  reachableIds: new Set<string>(),
  namedOnlyIds: new Set<string>(),
  spaces: [] as Array<Record<string, unknown>>,
  storePath: "",
  sessionKey: "agent:claude:acp:11111111-1111-4111-8111-111111111111",
}));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: async (params: { q: string }) => ({
    hits: [],
    query: params.q,
    processingTimeMs: 1,
  }),
}));
vi.mock("../agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/sync.js")>()),
  searchSkills: async () => [],
}));
vi.mock("../agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/catalog.js")>()),
  searchTools: () => [],
}));
vi.mock("../agents/tools/registry/toolsets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/toolsets.js")>()),
  searchToolsets: () => [],
}));
vi.mock("../flowdown/search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/search.js")>()),
  searchFlows: () => [],
}));
vi.mock("../flowdown/runtime-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/runtime-search.js")>()),
  searchFlowRuntime: async () => [],
}));
vi.mock("../agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/forge/template-search.js")>()),
  searchForgeTemplates: async () => [],
  listForgeTemplatesByCategory: async () => new Map(),
}));
vi.mock("../agents/registry/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/registry/profiles.js")>()),
  getAllAgentProfiles: () => [],
}));
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));
vi.mock("../agents/skills/agent-skill-role.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/agent-skill-role.js")>()),
  resolveAgentSkillRole: () => null,
}));
vi.mock("../agents/prompt-config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/prompt-config/config.js")>()),
  resolveEffectiveHintedSkills: async () => new Set<string>(),
}));
vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  getSessionProjectId: () => undefined,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGetDefault: async () => ({ id: "ws-global", localPath: "/ws/global" }),
  workspaceGet: async () => null,
  getAgentWorkspaceIdSync: () => "ws-agent",
}));
vi.mock("../memory-providers/accounts/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-providers/accounts/store.js")>()),
  memoryAccountPlaces: () => new Map([["fold-community:repos", "automatic"]]),
  readStoredMemoryAccount: (id: string) =>
    id === "fold-community:repos"
      ? { id, provider: "fold-community", url: "https://fold.example.com", name: "repos" }
      : null,
}));

function foldSource(id: string, slug: string) {
  return {
    id,
    type: "fold" as const,
    name: slug,
    description: null,
    config: { slug, projectId: `project-${slug}` },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

const OWN_ID = "fold:own-notes";
const ARC_ID = "manual-fold:repo-arc";
const ARC_DEV_ID = "manual-fold:repo-arc-dev";
const FOLD_ID = "manual-fold:repo-fold";
const AUTO_REPO_ID = "manual-fold:repo-auto";
const TRIMMED_REPO_ID = "manual-fold:repo-trimmed";

const BASE_SOURCES = [
  foldSource(OWN_ID, "own-notes"),
  foldSource(ARC_ID, "repo-arc"),
  foldSource(ARC_DEV_ID, "repo-arc-dev"),
  foldSource(FOLD_ID, "repo-fold"),
  foldSource(AUTO_REPO_ID, "repo-auto"),
  foldSource(TRIMMED_REPO_ID, "repo-trimmed"),
];

function allSources() {
  return [...BASE_SOURCES, ...stubs.extraAutoSources.map((s) => foldSource(s.id, s.slug))];
}

function repoSpace(
  id: string,
  spaceId: string,
  indexSource: string,
  owner: string,
  repo: string,
  branch: string | null,
) {
  return {
    kind: "repository" as const,
    id,
    provider: "fold-community" as const,
    spaceId,
    title: `${owner}/${repo}`,
    account: "fold-community:repos",
    indexSource,
    repository: { owner, repo, branch },
  };
}

const ARC_SPACE = repoSpace("reg-arc", "repo-arc", ARC_ID, "1p-dev", "arc", "main");
const ARC_DEV_SPACE = repoSpace("reg-arc-dev", "repo-arc-dev", ARC_DEV_ID, "1p-dev", "arc", "dev");
const FOLD_SPACE = repoSpace("reg-fold", "repo-fold", FOLD_ID, "1p-dev", "fold", "main");
const AUTO_REPO_SPACE = repoSpace("reg-auto", "repo-auto", AUTO_REPO_ID, "1p-dev", "sidekick", "main");
const TRIMMED_REPO_SPACE = repoSpace("reg-trimmed", "repo-trimmed", TRIMMED_REPO_ID, "1p-dev", "trimmed-repo", "main");

vi.mock("../memory-space-registry/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-space-registry/registry.js")>()),
  listConnectedMemorySpaces: () => stubs.spaces,
  listMemorySpaces: () => stubs.spaces,
}));

vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => allSources(),
  getSource: (id: string) => allSources().find((source) => source.id === id),
  getContextSourceResourceSnapshot: () => ({
    memories: [{ sourceId: OWN_ID, primaryOwner: true, legacyOwnerOverlay: false, searchAccess: true }],
    workspaces: [],
    memoryProvenanceByFoldSlug: new Map(),
  }),
  getClientForSource: stubs.getClientForSource,
}));

vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: () => ({}),
  resolveContextSearchSources: (
    _agentId: string,
    sources: ReadonlyArray<{ id: string }>,
    _projectScope: unknown,
    selection: { kind: string; sourceIds?: string[] },
  ) => {
    const known = (id: string) => sources.some((source) => source.id === id);
    if (selection.kind === "explicit") {
      const asked = selection.sourceIds ?? [];
      return {
        allowedSourceIds: asked.filter((id) => known(id) && stubs.reachableIds.has(id)),
        rejected: asked
          .filter((id) => !known(id) || !stubs.reachableIds.has(id))
          .map((sourceId) => ({
            sourceId,
            reason: known(sourceId) ? ("memory_not_in_project" as const) : ("unknown_source" as const),
            projectRelations: [],
          })),
      };
    }
    const automatic = sources
      .map((source) => source.id)
      .filter((id) => stubs.reachableIds.has(id) && !stubs.namedOnlyIds.has(id));
    const namedOnly = sources
      .map((source) => source.id)
      .filter((id) => stubs.reachableIds.has(id) && stubs.namedOnlyIds.has(id));
    return {
      allowedSourceIds: automatic,
      namedOnlySourceIds: namedOnly,
      rejected: [],
    };
  },
}));

vi.mock("../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: stubs.storePath,
    store: {},
    canonicalKey: sessionKey,
    entry: SessionStore.get(stubs.storePath, sessionKey),
  }),
}));

import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createContextSearchTool, MAX_SEARCH_SOURCES } from "./context-search.js";
import { readSessionSearchedRepos } from "./searched-repos-record.runtime.js";

function hit(id: string) {
  return {
    id,
    title: id,
    content: `Note ${id}.`,
    snippet: "",
    score: 0.9,
    strength: 1,
    combined_score: 0.9,
    metadata: { file_path: `${id}.md` },
    line_start: 1,
    line_end: 5,
  };
}

let tempDir = "";

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "context-search-repos-record-"));
  setSessionsDbPathForTests(path.join(tempDir, "sessions.db"));
  stubs.storePath = path.join(tempDir, "sessions.json");
  await SessionStore.upsert(stubs.storePath, stubs.sessionKey, {
    sessionId: "sess-1",
    updatedAt: 1,
  } as SessionEntry);

  stubs.extraAutoSources = [];
  stubs.spaces = [ARC_SPACE, FOLD_SPACE, AUTO_REPO_SPACE];
  stubs.reachableIds = new Set([OWN_ID, ARC_ID, FOLD_ID, AUTO_REPO_ID]);
  stubs.namedOnlyIds = new Set([ARC_ID, FOLD_ID]);
  stubs.getClientForSource.mockReset();
  stubs.getClientForSource.mockImplementation(async () => ({
    search: async (project: string) => ({ results: [hit(project)] }),
  }));
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("context_search records answered repository spaces on SessionEntry", () => {
  it("records a repo searched via repos:, via explicit sources:, and via automatic sources", async () => {
    const tool = createContextSearchTool("claude", undefined, stubs.sessionKey);

    // 1. Automatic search reaches AUTO_REPO_SPACE (`1p-dev/sidekick`)
    await tool.execute("c1", { query: "boot sequence", raw: true });
    expect(readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath })).toEqual(["1p-dev/sidekick"]);

    // 2. Named via `repos:` reaches ARC_SPACE (`1p-dev/arc`)
    await tool.execute("c2", { query: "manager respond", repos: ["1p-dev/arc"], raw: true });
    expect(readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath })).toEqual([
      "1p-dev/arc",
      "1p-dev/sidekick",
    ]);

    // 3. Explicit `sources:` reaches FOLD_SPACE (`1p-dev/fold`)
    await tool.execute("c3", { query: "fold index", sources: [FOLD_ID], raw: true });
    expect(readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath })).toEqual([
      "1p-dev/arc",
      "1p-dev/fold",
      "1p-dev/sidekick",
    ]);
  });

  it("never records a timed-out repo while still recording repos that answered in the same search", async () => {
    stubs.namedOnlyIds = new Set([ARC_ID, FOLD_ID, AUTO_REPO_ID]);
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        if (project === "project-repo-arc") {
          const err = new Error("deadline exceeded");
          err.name = "TimeoutError";
          throw err;
        }
        return { results: [hit(project)] };
      },
    }));

    const tool = createContextSearchTool("claude", undefined, stubs.sessionKey);
    await tool.execute("c-timeout", {
      query: "session entry",
      repos: ["1p-dev/arc", "1p-dev/fold"],
      raw: true,
    });

    expect(readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath })).toEqual(["1p-dev/fold"]);
  });

  it("never records a refused search (>10 repos) or a trimmed repository source", async () => {
    stubs.namedOnlyIds = new Set([ARC_ID, FOLD_ID, AUTO_REPO_ID]);
    const tool = createContextSearchTool("claude", undefined, stubs.sessionKey);

    // Refused: > MAX_SEARCH_SOURCES repos
    const tooMany = Array.from({ length: MAX_SEARCH_SOURCES + 1 }, (_, i) => `1p-dev/repo-${i}`);
    await tool.execute("c-refused", { query: "anything", repos: tooMany, raw: true });
    expect(readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath })).toEqual([]);

    // Trimmed: 10 named repos fill the source ceiling ahead of automatic TRIMMED_REPO_ID,
    // so TRIMMED_REPO_ID is spliced out and must never be recorded.
    const tenRepoSpaces = Array.from({ length: MAX_SEARCH_SOURCES }, (_, i) => {
      const id = `manual-fold:named-${i}`;
      return repoSpace(`reg-n-${i}`, `named-${i}`, id, "1p-dev", `named-${i}`, "main");
    });
    stubs.extraAutoSources = tenRepoSpaces.map((s) => ({ id: s.indexSource, slug: s.spaceId }));
    stubs.spaces = [...tenRepoSpaces, TRIMMED_REPO_SPACE];
    stubs.reachableIds = new Set([OWN_ID, ...tenRepoSpaces.map((s) => s.indexSource), TRIMMED_REPO_ID]);
    stubs.namedOnlyIds = new Set(tenRepoSpaces.map((s) => s.indexSource));

    await tool.execute("c-trimmed", {
      query: "trim check",
      repos: tenRepoSpaces.map((s) => `${s.repository.owner}/${s.repository.repo}`),
      raw: true,
    });

    const recorded = readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath });
    expect(recorded).not.toContain("1p-dev/trimmed-repo");
    expect(recorded).toContain("1p-dev/named-0");
  });

  it("disambiguates with @branch when multiple connected spaces share the same owner/repo", async () => {
    stubs.spaces = [ARC_SPACE, ARC_DEV_SPACE];
    stubs.reachableIds = new Set([OWN_ID, ARC_ID, ARC_DEV_ID]);
    stubs.namedOnlyIds = new Set([ARC_ID, ARC_DEV_ID]);

    const tool = createContextSearchTool("claude", undefined, stubs.sessionKey);
    await tool.execute("c-branch", {
      query: "branch check",
      repos: ["1p-dev/arc@main"],
      raw: true,
    });

    expect(readSessionSearchedRepos(stubs.sessionKey, { storePath: stubs.storePath })).toEqual(["1p-dev/arc@main"]);
  });
});
