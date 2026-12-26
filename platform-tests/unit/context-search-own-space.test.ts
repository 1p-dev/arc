/**
 * context_search always searches the caller's OWN Memory Space, and automatic
 * fan-out follows ownership rather than project membership.
 *
 * The contract these pins hold to is the documented one
 * (`docs/technical/subsystems/projects.md`): "Effective memory resolution is
 * deterministic: the caller's own primary Memory Space, then explicitly global
 * shared Memories, then shared Memories connected to the current or inherited
 * project, then retained legacy access", and "Ownership also beats membership:
 * an agent's primary Memory Space and canonical Workspace follow that agent".
 *
 * Two defects sat between that text and the code. The searched set was
 * whatever the policy resolved -- an automatic list trimmed at
 * MAX_SEARCH_SOURCES in slug order, or exactly the ids a caller pinned -- so an
 * agent could search eight other Spaces and miss its own. And a legacy engram
 * (`space_kind: shared` with `access_json.owners: ["<agent>"]`, the shape 11 of
 * 20 Spaces carry on the tenant) rode into every project agent's automatic set
 * as an ordinary shared member, so one agent's private memory was searched by
 * all of them.
 *
 * Explicit pins are deliberately NOT tightened: an agent may still search
 * another agent's memory when it asks for it by name (operator ruling,
 * 2026-09-03).
 *
 * Fold runs against a REAL local HTTP server through the REAL FoldClient, one
 * Fold project per source, so "was this source searched" is read off the wire
 * rather than off the formatted text.
 */
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const contextSourceMocks = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  searchTools: vi.fn(),
  searchSkills: vi.fn(),
  searchForgeTemplates: vi.fn(),
  isAgentJailed: vi.fn(),
}));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: contextSourceMocks.getClientForSource,
}));

// One fake, two accessors. The jail arm and the three-answer resolver are the
// same fact read two ways -- `context-sources/service.js` asks the first and
// `search/context-search-providers.js` the second -- so a mock that supplied
// only one would leave half the code under test running against the real
// config, which is how the old `isAgentSandboxed` mock stopped testing
// anything when the function moved.
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: contextSourceMocks.isAgentJailed,
  resolveAgentLocalResourcePrincipal: (agentId: string) =>
    contextSourceMocks.isAgentJailed(agentId) ? "sandboxed" : "local",
}));

vi.mock("../../runtime/src/agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/registry/catalog.js")>()),
  searchTools: contextSourceMocks.searchTools,
}));

vi.mock("../../runtime/src/agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/skills/sync.js")>()),
  searchSkills: contextSourceMocks.searchSkills,
}));

vi.mock("../../runtime/src/agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/forge/template-search.js")>()),
  searchForgeTemplates: contextSourceMocks.searchForgeTemplates,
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

import { upsertSource } from "../../runtime/src/context-sources/service.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { FoldClient } from "../../runtime/src/knowledge/fold-client.js";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { MAX_SEARCH_SOURCES } from "../../runtime/src/search/context-search-scope.js";
import { handleSearchWithHits } from "../../runtime/src/search/context-search.js";
import { createProject } from "player-one/plugin-sdk/projects";

const QUERY = "where did we record the payment methods";

let directory: string;
let server: Server;
let baseUrl: string;
/** Fold project id per search the fixture server received, in arrival order. */
let searchedProjects: string[];
/** The file each Fold project's hit names. One per project by default; a case
 *  can make two projects name the same relative path (#774). */
let hitPathFor: (project: string) => string;

/** A stable Fold project id per slug, so a request traces back to its source. */
function foldProjectIdFor(slug: string): string {
  const tail = slug.replace(/[^a-z0-9]/g, "").padEnd(12, "0").slice(0, 12);
  return `00000000-0000-4000-8000-${tail}`;
}

function oneHit(project: string): { query: string; results: unknown[] } {
  return {
    query: QUERY,
    results: [
      {
        id: `hit-${project}`,
        title: "Payment methods",
        content: `Payment methods recorded in ${project}.`,
        snippet: `Payment methods recorded in ${project}.`,
        score: 0.545,
        strength: 0.9995,
        combined_score: 0.681,
        metadata: { file_path: hitPathFor(project) },
        created_at: new Date().toISOString(),
        line_start: 1,
        line_end: 17,
      },
    ],
  };
}

/**
 * Register one Memory Space and the Fold source behind it.
 *
 * `primaryOwner` writes the canonical shape (`space_kind: agent`).
 * `legacyOwner` writes the legacy engram shape the fleet actually carries:
 * `space_kind: shared`, `access_json.owners` naming its agent, a wildcard read
 * row, and a direct project connection. `projectId` alone is a genuinely
 * shared Space with no owners.
 */
function seedSpace(input: {
  slug: string;
  primaryOwner?: string;
  legacyOwner?: string;
  projectId?: string;
  audience?: "internal" | "public";
  namedGrants?: Record<string, { r: boolean; w: boolean; s: boolean }>;
  /** The folder Fold recorded for the index, where the note its hit names is written; the Space's own when left out. */
  foldRoot?: string;
}): string {
  const foldProjectId = foldProjectIdFor(input.slug);
  const systemRoot = join(directory, input.slug);
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  // A search leaves out a hit whose note is not in the Space's folder, so the note its hit names is written.
  const note = join(input.foldRoot ?? join(systemRoot, "memory"), hitPathFor(foldProjectId));
  mkdirSync(dirname(note), { recursive: true });
  writeFileSync(note, "note\n");
  const owner = input.primaryOwner ?? input.legacyOwner;
  const audience = input.audience ?? "internal";
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id
    ) VALUES (?, ?, ?, ?, NULL, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      input.slug,
      join(directory, `${input.slug}-workspace`),
      systemRoot,
      audience,
      JSON.stringify({
        audience,
        owners: owner ? [owner] : [],
        agents: {
          ...(input.legacyOwner ? { "*": { r: true, w: false, s: false } } : {}),
          ...(input.namedGrants ?? {}),
        },
      }),
      input.slug,
      foldProjectId,
      input.legacyOwner ? 1 : 0,
      now,
      now,
      input.primaryOwner ? "agent" : "shared",
      input.primaryOwner ?? null,
    );
  upsertSource({
    id: `fold:${input.slug}`,
    type: "fold",
    name: input.slug,
    config: { slug: input.slug, projectId: foldProjectId, ...(input.foldRoot ? { rootPath: input.foldRoot } : {}) },
  });
  if (input.projectId && !input.primaryOwner) {
    setProjectMemoryAccess({ projectId: input.projectId, memoryId: input.slug, linkPolicy: "use" });
  }
  return foldProjectId;
}

/** The Fold projects this call actually queried, one per searched source. */
function searched(): string[] {
  return [...searchedProjects];
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "context-search-own-space-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  searchedProjects = [];
  hitPathFor = (project) => `concepts/${project}.md`;

  server = createServer((req, res) => {
    const match = /^\/projects\/([^/]+)\/search$/.exec(req.url ?? "");
    if (!match || req.method !== "POST") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const project = decodeURIComponent(match[1]);
      searchedProjects.push(project);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(oneHit(project)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  contextSourceMocks.getClientForSource
    .mockReset()
    .mockImplementation(async () => new FoldClient(baseUrl, "fixture-token"));
  contextSourceMocks.isAgentJailed.mockReset().mockReturnValue(false);
  contextSourceMocks.searchTools.mockReset().mockReturnValue([]);
  contextSourceMocks.searchSkills.mockReset().mockReturnValue([]);
  contextSourceMocks.searchForgeTemplates.mockReset().mockResolvedValue([]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the caller's own Memory Space is always searched", () => {
  it("searches it on an ordinary automatic call -- the control", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const own = seedSpace({ slug: "rex-mem", primaryOwner: "rex" });
    seedSpace({ slug: "support-kb", projectId });

    const result = await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(own);
    expect(result.text).toContain("fold:rex-mem");
  });

  it("keeps it in the set when the automatic fan-out overflows the source cap", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    // Enough shared members to fill every slot on their own, named so they sort
    // ahead of the owner's Space by every tiebreak the old order used.
    for (let index = 0; index < MAX_SEARCH_SOURCES + 2; index++) {
      seedSpace({ slug: `aaa-shared-${String(index).padStart(2, "0")}`, projectId });
    }
    // The fleet's real shape for an agent's own memory: a legacy engram, which
    // ranked LAST under the old priority (legacy access) and was trimmed away.
    const own = seedSpace({ slug: "zzz-rex-mem", legacyOwner: "rex", projectId });

    const result = await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(own);
    // The trim is still honest about the rest, and never names the own Space.
    expect(result.text).toContain("SOURCES TRIMMED");
    expect(result.text).not.toMatch(/SOURCES TRIMMED[^\n]*fold:zzz-rex-mem/);
    // "searched N/M" counts what was really searched, own Space included.
    expect(result.text).toMatch(new RegExp(`searched ${searched().length}/${MAX_SEARCH_SOURCES + 3}`));
  });

  it("appends it to an explicit pin of other Spaces", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const own = seedSpace({ slug: "rex-mem", primaryOwner: "rex" });
    const kb = seedSpace({ slug: "support-kb", projectId });
    const docs = seedSpace({ slug: "player-one-docs", projectId });

    const result = await handleSearchWithHits(
      "rex",
      { query: QUERY, sources: ["fold:support-kb", "fold:player-one-docs"] },
      undefined,
      projectId,
    );

    // The pin narrows the rest; it never removes the caller's own memory.
    expect(searched().toSorted()).toEqual([own, kb, docs].toSorted());
    expect(result.text).toContain("fold:rex-mem");
  });

  it("counts the own Space as free of the pinned-source ceiling", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const own = seedSpace({ slug: "rex-mem", primaryOwner: "rex" });
    const pinned: string[] = [];
    for (let index = 0; index < MAX_SEARCH_SOURCES; index++) {
      seedSpace({ slug: `shared-${index}`, projectId });
      pinned.push(`fold:shared-${index}`);
    }

    const result = await handleSearchWithHits("rex", { query: QUERY, sources: pinned }, undefined, projectId);

    expect(result.text).not.toContain("too many sources");
    expect(searched()).toHaveLength(MAX_SEARCH_SOURCES + 1);
    expect(searched()).toContain(own);
    expect(result.text).not.toContain("SOURCES TRIMMED");
  });

  it("still refuses a pinned list oversized on the caller's own count", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    seedSpace({ slug: "rex-mem", primaryOwner: "rex" });
    const pinned: string[] = [];
    for (let index = 0; index < MAX_SEARCH_SOURCES + 1; index++) {
      seedSpace({ slug: `shared-${index}`, projectId });
      pinned.push(`fold:shared-${index}`);
    }

    const result = await handleSearchWithHits("rex", { query: QUERY, sources: pinned }, undefined, projectId);

    expect(result.text).toContain("too many sources");
    expect(searched()).toHaveLength(0);
  });

  it("searches a jailed agent's own Space alongside the one Space it pinned", async () => {
    contextSourceMocks.isAgentJailed.mockImplementation((agentId: string) => agentId === "kiosk");
    const projectId = createProject({ name: "Workshop" }).id;
    const own = seedSpace({ slug: "kiosk-mem", primaryOwner: "kiosk" });
    // A jail reaches a shared Space only through an explicit named grant.
    const granted = seedSpace({
      slug: "public-kb",
      projectId,
      namedGrants: { kiosk: { r: true, w: false, s: true } },
    });
    seedSpace({ slug: "internal-kb", projectId });

    const result = await handleSearchWithHits(
      "kiosk",
      { query: QUERY, sources: ["fold:public-kb"] },
      undefined,
      projectId,
    );

    expect(searched().toSorted()).toEqual([own, granted].toSorted());
    expect(result.text).toContain("fold:kiosk-mem");
  });

  it("leaves a caller with no Memory Space of its own unchanged", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const kb = seedSpace({ slug: "support-kb", projectId });

    const result = await handleSearchWithHits(
      "ghost",
      { query: QUERY, sources: ["fold:support-kb"] },
      undefined,
      projectId,
    );

    expect(searched()).toEqual([kb]);
    expect(result.text).not.toContain("not searched");
    expect(result.text).not.toContain("unknown source");
  });
});

describe("automatic search follows ownership, not project membership", () => {
  it("excludes another agent's legacy engram while keeping genuinely shared Spaces", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const rex = seedSpace({ slug: "rex-mem", legacyOwner: "rex", projectId });
    const blake = seedSpace({ slug: "blake-mem", legacyOwner: "blake", projectId });
    const docs = seedSpace({ slug: "player-one-docs", projectId });

    await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(rex);
    expect(searched()).toContain(docs);
    expect(searched()).not.toContain(blake);
  });

  it("excludes another agent's canonical primary Space", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const rex = seedSpace({ slug: "rex-mem", primaryOwner: "rex" });
    const blake = seedSpace({ slug: "blake-mem", primaryOwner: "blake" });
    const docs = seedSpace({ slug: "player-one-docs", projectId });

    await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(rex);
    expect(searched()).toContain(docs);
    expect(searched()).not.toContain(blake);
  });

  it("still reaches the owner of that legacy engram", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const blake = seedSpace({ slug: "blake-mem", legacyOwner: "blake", projectId });
    seedSpace({ slug: "player-one-docs", projectId });

    await handleSearchWithHits("blake", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(blake);
  });

  it("keeps an owned Space automatic for an agent holding a named grant on it", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const blake = seedSpace({
      slug: "blake-mem",
      legacyOwner: "blake",
      projectId,
      namedGrants: { rex: { r: true, w: false, s: true } },
    });

    await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(blake);
  });

  it("keeps a public-audience Space automatic for everyone in the project", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    const kb = seedSpace({ slug: "faq-kb", legacyOwner: "blake", projectId, audience: "public" });

    await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toContain(kb);
  });

  it("still lets an agent pin another agent's engram by name", async () => {
    // Operator ruling: agents must be able to search another's memory when they
    // ask for it. Automatic fan-out narrows; an explicit pin does not.
    const projectId = createProject({ name: "Workshop" }).id;
    seedSpace({ slug: "rex-mem", legacyOwner: "rex", projectId });
    const blake = seedSpace({ slug: "blake-mem", legacyOwner: "blake", projectId });

    const result = await handleSearchWithHits(
      "rex",
      { query: QUERY, sources: ["fold:blake-mem"] },
      undefined,
      projectId,
    );

    expect(searched()).toContain(blake);
    expect(result.text).not.toContain("explicit sources are unavailable");
  });
});

describe("two Spaces' files that share a relative path (#774)", () => {
  /**
   * The rows the text files under the heading for `tag`. A heading is a line
   * that is only `[<tag>...]`; the Space provenance lines above the results
   * also open with the tag, and carry the title after it.
   */
  function rowsUnder(text: string, tag: string): string {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line.startsWith(`[${tag}`) && line.endsWith("]"));
    if (start < 0) {
      return "";
    }
    const end = lines.findIndex((line, index) => index > start && line.startsWith("["));
    return lines.slice(start, end < 0 ? undefined : end).join("\n");
  }

  it("shows each Space's memory.md as its own row, under its own Space", async () => {
    hitPathFor = () => "memory.md";
    const projectId = createProject({ name: "Workshop" }).id;
    const own = seedSpace({ slug: "rex-mem", primaryOwner: "rex" });
    const shared = seedSpace({ slug: "team-kb", projectId });

    const result = await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toEqual(expect.arrayContaining([own, shared]));
    const foldHits = result.hits.filter((hit) => hit.provider.startsWith("fold:"));
    expect(foldHits.map((hit) => [hit.provider, hit.path, hit.snippet])).toEqual(
      expect.arrayContaining([
        ["fold:rex-mem", "memory.md:1-17", `Payment methods recorded in ${own}.`],
        ["fold:team-kb", "memory.md:1-17", `Payment methods recorded in ${shared}.`],
      ]),
    );
    expect(foldHits).toHaveLength(2);
    // And in the text the agent reads, each row sits under its own source.
    expect(rowsUnder(result.text, "fold:rex-mem")).toContain(`Payment methods recorded in ${own}.`);
    expect(rowsUnder(result.text, "fold:rex-mem")).not.toContain(shared);
    expect(rowsUnder(result.text, "fold:team-kb")).toContain(`Payment methods recorded in ${shared}.`);
    expect(rowsUnder(result.text, "fold:team-kb")).not.toContain(own);
  });
});

describe("a Space whose index covers more than its own folder", () => {
  it("keeps a workspace file's hit, and still leaves out a note gone from a Space with its own index", async () => {
    const projectId = createProject({ name: "Workshop" }).id;
    // An older Space can share its agent's workspace index: Fold then answers with the workspace's paths.
    hitPathFor = (project) => (project === foldProjectIdFor("rex-mem") ? "ROLE.md" : "concepts/gone.md");
    const own = seedSpace({ slug: "rex-mem", legacyOwner: "rex", projectId, foldRoot: directory });
    const kbFolder = join(directory, "team-kb", "memory");
    const kb = seedSpace({ slug: "team-kb", projectId, foldRoot: kbFolder });
    rmSync(join(kbFolder, "concepts", "gone.md"));

    const result = await handleSearchWithHits("rex", { query: QUERY }, undefined, projectId);

    expect(searched()).toEqual(expect.arrayContaining([own, kb]));
    const foldHits = result.hits.filter((hit) => hit.provider.startsWith("fold:"));
    expect(foldHits.map((hit) => [hit.provider, hit.path])).toEqual([["fold:rex-mem", "ROLE.md:1-17"]]);
  });
});
