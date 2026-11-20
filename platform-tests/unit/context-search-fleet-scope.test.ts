/**
 * The fleet-shaped table: what each agent on a real tenant actually searches.
 *
 * `platform-tests/unit/context-search-own-space.test.ts` pins the RULES one at
 * a time on two- and three-Space fixtures. This file pins the OUTCOME on the
 * whole install: twenty Memory Spaces in one Default Project, in the exact
 * proportions the tenant carried when #688 was found (measured 2026-09-03,
 * recorded in the round log at 17:00Z) -- eleven legacy engrams, three
 * canonical primaries, two ownerless shared Spaces, one public support KB, and
 * three owned-but-not-legacy Spaces -- and six agents, one of them sandboxed.
 *
 * That shape is the point. Every unit pin passes on a fixture small enough that
 * the cap never bites and the sort order never matters; the defect needed
 * seventeen sources and a priority-3 legacy engram sorting last to show itself.
 * The tenant's own reading before the fix was
 * `SOURCES TRIMMED: searched 8/17 by priority; skipped fold:agency,
 * fold:sam-general, fold:helena-brand-memory-mem, fold:main-mem-mem, ...` --
 * nine sources dropped, several of them the caller's own memory, and eight of
 * the eight searched belonging to other agents.
 *
 * THE CONTRACT, quoted from docs/technical/subsystems/projects.md:
 *
 *   "Effective memory resolution is deterministic: the caller's own primary
 *    Memory Space, then explicitly global shared Memories, then shared Memories
 *    connected to the current or inherited project, then retained legacy
 *    access."
 *
 *   "Two rules sit above both: automatic fan-out covers genuinely shared Memory
 *    Spaces only, so a Space that records owners in `access.json` reaches its
 *    owners, an agent holding a named grant, a global connection or a public
 *    audience, and nobody else -- project membership is the project's
 *    inventory, not a search grant; and the caller's own Spaces are always
 *    searched, placed first and free of the cap, so neither the trim nor a pin
 *    of other Spaces can be the reason an agent misses its own memory. Another
 *    agent's Space stays reachable by pinning it in `sources`."
 *
 *   "Ownership also beats membership: an agent's primary Memory Space and
 *    canonical Workspace follow that agent."
 *
 * Every expectation below is that text applied to one fixture row, and the
 * table states each agent's set IN FULL rather than asserting a presence and an
 * absence: the recurrence this guards against is a set that grows by one, and a
 * `toContain` pair cannot see that.
 *
 * WHAT IS READ, AND FROM WHERE. Order comes from the order the fan-out builds
 * its Fold clients (`getClientForSource`, the first statement of
 * `searchFoldSource`, called synchronously as each promise is constructed, so
 * it is the dispatch order and not a race). The SET is read a second way, off
 * the wire, from a real local HTTP server behind the real `FoldClient` with one
 * Fold project per source. Two routes to one answer, because a search aimed one
 * level off returns a clean and convincing zero.
 */
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { getProject } from "../../runtime/src/projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../runtime/src/projects/types.js";
import { MAX_SEARCH_SOURCES } from "../../runtime/src/search/context-search-scope.js";
import { handleSearchWithHits } from "../../runtime/src/search/context-search.js";

const QUERY = "where did we record the payment methods";

// ---------------------------------------------------------------------------
// The fixture: one tenant, measured 2026-09-03
// ---------------------------------------------------------------------------

type FleetSpace = {
  slug: string;
  /** `agent` is a canonical primary; `shared` is everything else. */
  kind: "agent" | "shared";
  /** `access_json.owners`. A legacy engram carries its agent here even though
   *  the row is `space_kind: shared` -- that is the whole shape of the defect. */
  owners: string[];
  audience: "internal" | "public";
  /** The `access_json.agents["*"]` row. The legacy engram export wrote a read
   *  row; a public Space carries read and search, which is what lets one reach
   *  a sandboxed agent through the clamp's public fallback. */
  wildcard?: { r: boolean; w: boolean; s: boolean };
  legacy?: boolean;
};

/**
 * Twenty Spaces. Eleven legacy engrams (`shared`, `owners: [<agent>]`, a
 * wildcard read row), three canonical primaries (`agent`), two ownerless shared
 * Spaces, one public support KB, three owned-but-not-legacy Spaces.
 *
 * The seventeen shared rows are direct members of the Default Project: the
 * operator's 2026-09-03 ruling keeps private engrams in the project's
 * inventory, and enforcing scope by ownership is what makes that safe. The
 * three primaries are not connectable at all -- `setProjectMemoryAccess`
 * refuses a `space_kind: agent` row ("agent primary Memory Space cannot be
 * scoped separately") -- they reach their project through their owning agent.
 */
const WILDCARD_READ = { r: true, w: false, s: false } as const;
const WILDCARD_PUBLIC = { r: true, w: false, s: true } as const;

const FLEET_SPACES: FleetSpace[] = [
  // -- the eleven legacy engrams
  { slug: "agency", kind: "shared", owners: ["agency"], audience: "internal", wildcard: WILDCARD_READ, legacy: true },
  { slug: "default", kind: "shared", owners: ["default"], audience: "internal", wildcard: WILDCARD_READ, legacy: true },
  { slug: "engram", kind: "shared", owners: ["main"], audience: "internal", wildcard: WILDCARD_READ, legacy: true },
  {
    slug: "helena-engram",
    kind: "shared",
    owners: ["helena"],
    audience: "internal",
    wildcard: WILDCARD_READ,
    legacy: true,
  },
  {
    slug: "iris-researcher",
    kind: "shared",
    owners: ["iris"],
    audience: "internal",
    wildcard: WILDCARD_READ,
    legacy: true,
  },
  {
    slug: "kiosk-engram",
    kind: "shared",
    owners: ["kiosk"],
    audience: "internal",
    wildcard: WILDCARD_READ,
    legacy: true,
  },
  {
    slug: "legal-engram",
    kind: "shared",
    owners: ["legal"],
    audience: "internal",
    wildcard: WILDCARD_READ,
    legacy: true,
  },
  { slug: "nora-engram", kind: "shared", owners: ["nora"], audience: "internal", wildcard: WILDCARD_READ, legacy: true },
  {
    slug: "rex-sysadmin",
    kind: "shared",
    owners: ["rex"],
    audience: "internal",
    wildcard: WILDCARD_READ,
    legacy: true,
  },
  { slug: "sam-general", kind: "shared", owners: ["sam"], audience: "internal", wildcard: WILDCARD_READ, legacy: true },
  {
    slug: "writer-engram",
    kind: "shared",
    owners: ["writer"],
    audience: "internal",
    wildcard: WILDCARD_READ,
    legacy: true,
  },

  // -- the three canonical primaries
  { slug: "coordinator-mem", kind: "agent", owners: ["coordinator"], audience: "internal" },
  { slug: "general-mem", kind: "agent", owners: ["general"], audience: "internal" },
  { slug: "legal-memory", kind: "agent", owners: ["legal"], audience: "internal" },

  // -- genuinely shared: nobody's own memory
  { slug: "player-one-docs", kind: "shared", owners: [], audience: "internal" },
  { slug: "player-one-internal", kind: "shared", owners: [], audience: "internal" },

  // -- the public support KB, owned by main and offered to everyone
  { slug: "player-one-support-kb", kind: "shared", owners: ["main"], audience: "public", wildcard: WILDCARD_PUBLIC },

  // -- owned, but never exported as a legacy engram: no wildcard row at all
  { slug: "helena-brand-memory", kind: "shared", owners: ["helena"], audience: "internal" },
  { slug: "main-mem", kind: "shared", owners: ["main"], audience: "internal" },
  { slug: "nora-frontend-memory", kind: "shared", owners: ["nora"], audience: "internal" },
];

type FleetAgent = {
  agent: string;
  sandboxed?: boolean;
  /** Why this row exists -- the fixture fact it is the only one to carry. */
  note: string;
  /** The automatic fan-out, EXACTLY, in order. Own Spaces first (slug order),
   *  then the resolver's own order: primary, global, project, legacy. */
  automatic: string[];
  /** Another agent's engram, pinned by name. */
  pin: string;
  pinOutcome: "searched" | "refused";
};

/**
 * The table. Read a row as: this agent, on that install, searching with no
 * `sources` argument, reaches these Spaces and no others.
 *
 * Every row's own Spaces come first, and every row that is not the jail also
 * carries the three genuinely shared Spaces -- `player-one-docs` and `player-one-internal`
 * (no owners) and `player-one-support-kb` (public audience). Nothing else crosses
 * between agents. Before the fix every one of these rows was the same list of
 * eight, chosen from all twenty by slug order.
 */
const FLEET_AGENTS: FleetAgent[] = [
  {
    agent: "main",
    note: "three own Spaces of three different shapes: a legacy engram, an owned non-legacy Space, and the public KB it owns",
    // Own Spaces tie on priority and then sort by id, so the KB's slug places it.
    automatic: ["engram", "main-mem", "player-one-support-kb", "player-one-docs", "player-one-internal"],
    pin: "sam-general",
    pinOutcome: "searched",
  },
  {
    agent: "coordinator",
    note: "the canonical-primary owner: priority 0, and the only row where the doc's first clause is load-bearing",
    automatic: ["coordinator-mem", "player-one-docs", "player-one-internal", "player-one-support-kb"],
    pin: "engram",
    pinOutcome: "searched",
  },
  {
    agent: "helena",
    note: "two own Spaces, one legacy and one not, so the own-first block has an order of its own",
    automatic: ["helena-brand-memory", "helena-engram", "player-one-docs", "player-one-internal", "player-one-support-kb"],
    pin: "sam-general",
    pinOutcome: "searched",
  },
  {
    agent: "nora",
    note: "the same two-shape ownership as helena, and neither agent sees the other",
    automatic: ["nora-engram", "nora-frontend-memory", "player-one-docs", "player-one-internal", "player-one-support-kb"],
    pin: "engram",
    pinOutcome: "searched",
  },
  {
    agent: "sam",
    note: "one legacy engram and nothing else of its own -- the plain case, and the one the cap ate",
    automatic: ["sam-general", "player-one-docs", "player-one-internal", "player-one-support-kb"],
    pin: "helena-brand-memory",
    pinOutcome: "searched",
  },
  {
    agent: "kiosk",
    sandboxed: true,
    note: "the jail: its own Space by the owners overlay, the public KB by the clamp's `*` fallback, and nothing project-scoped",
    automatic: ["kiosk-engram", "player-one-support-kb"],
    pin: "sam-general",
    pinOutcome: "refused",
  },
];

/** Spaces owned by the caller, in the order the fan-out places them (slug). */
function ownSpacesOf(agent: string): string[] {
  return FLEET_SPACES.filter((space) => space.owners.includes(agent))
    .map((space) => space.slug)
    .toSorted();
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let directory: string;
let server: Server;
let baseUrl: string;
/** Fold project id per search the fixture server received, in arrival order. */
let searchedProjects: string[];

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
        metadata: { file_path: `concepts/${project}.md` },
        created_at: new Date().toISOString(),
        line_start: 1,
        line_end: 17,
      },
    ],
  };
}

function seedFleet(): void {
  const now = new Date().toISOString();
  const insert = getDb().prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id
    ) VALUES (?, ?, ?, ?, NULL, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const space of FLEET_SPACES) {
    const systemRoot = join(directory, space.slug);
    mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
    insert.run(
      space.slug,
      join(directory, `${space.slug}-workspace`),
      systemRoot,
      space.audience,
      JSON.stringify({
        audience: space.audience,
        owners: space.owners,
        agents: space.wildcard ? { "*": space.wildcard } : {},
      }),
      space.slug,
      foldProjectIdFor(space.slug),
      space.legacy ? 1 : 0,
      now,
      now,
      space.kind,
      space.kind === "agent" ? (space.owners[0] ?? null) : null,
    );
    upsertSource({
      id: `fold:${space.slug}`,
      type: "fold",
      name: space.slug,
      config: { slug: space.slug, projectId: foldProjectIdFor(space.slug) },
    });
    if (space.kind === "shared") {
      setProjectMemoryAccess({ projectId: DEFAULT_PROJECT_ID, memoryId: space.slug, linkPolicy: "use" });
    }
  }
}

/** The Fold projects this call actually queried, off the wire. */
function searched(): string[] {
  return [...searchedProjects];
}

/** The source ids the fan-out dispatched to, IN ORDER. `searchFoldSource` calls
 *  `getClientForSource` as its first statement, and the promises are built in a
 *  plain `for` loop over the resolved sources, so this is the fan-out's order
 *  rather than whatever order the responses happen to come back in. */
function dispatchOrder(): string[] {
  return contextSourceMocks.getClientForSource.mock.calls.map((call) => (call[0] as { id: string }).id);
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "context-search-fleet-scope-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  searchedProjects = [];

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

  seedFleet();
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

// ---------------------------------------------------------------------------
// The fixture is the tenant's shape, and stays it
// ---------------------------------------------------------------------------

describe("the fleet fixture", () => {
  it("carries the proportions measured on the tenant on 2026-09-03", () => {
    expect(FLEET_SPACES).toHaveLength(20);
    expect(FLEET_SPACES.filter((space) => space.legacy)).toHaveLength(11);
    expect(FLEET_SPACES.filter((space) => space.kind === "agent")).toHaveLength(3);
    expect(FLEET_SPACES.filter((space) => space.owners.length === 0).map((space) => space.slug)).toEqual([
      "player-one-docs",
      "player-one-internal",
    ]);
    expect(FLEET_SPACES.filter((space) => space.audience === "public").map((space) => space.slug)).toEqual([
      "player-one-support-kb",
    ]);
    expect(
      FLEET_SPACES.filter((space) => space.kind === "shared" && space.owners.length > 0 && !space.legacy).map(
        (space) => space.slug,
      ),
    ).toEqual(["player-one-support-kb", "helena-brand-memory", "main-mem", "nora-frontend-memory"]);
    expect(FLEET_AGENTS).toHaveLength(6);
    expect(FLEET_AGENTS.filter((row) => row.sandboxed)).toHaveLength(1);
  });

  it("puts all seventeen shared Spaces in the one Default Project", () => {
    expect(getProject(DEFAULT_PROJECT_ID)?.name).toBe("Default Project");
    expect(FLEET_SPACES.filter((space) => space.kind === "shared")).toHaveLength(17);
    // A primary is not connectable: the store refuses to scope one separately.
    expect(() =>
      setProjectMemoryAccess({ projectId: DEFAULT_PROJECT_ID, memoryId: "coordinator-mem", linkPolicy: "use" }),
    ).toThrow(expect.objectContaining({ code: "memory_space_follows_agent" }));
  });

  it("is large enough that the pre-fix fan-out would have been trimmed", () => {
    // Seventeen shared members against a ceiling of eight: the trim was
    // unavoidable, and it took whatever sorted last. Ownership scoping removes
    // it -- no row below trims at all.
    expect(FLEET_SPACES.filter((space) => space.kind === "shared").length).toBeGreaterThan(MAX_SEARCH_SOURCES);
  });

  // The two below read the TABLE, not the runtime -- the per-agent cases do
  // that. They exist so a future edit that widens one row by hand has to argue
  // with the rule rather than only with an id.
  it("expects no row to carry another agent's owned Space", () => {
    const ownedByAnyone = new Set(
      FLEET_SPACES.filter((space) => space.owners.length > 0 && space.audience !== "public").map((space) => space.slug),
    );
    for (const row of FLEET_AGENTS) {
      const mine = new Set(ownSpacesOf(row.agent));
      expect(row.automatic.filter((slug) => ownedByAnyone.has(slug) && !mine.has(slug))).toEqual([]);
    }
  });

  it("expects every unsandboxed row to carry the three genuinely shared Spaces", () => {
    for (const row of FLEET_AGENTS.filter((candidate) => !candidate.sandboxed)) {
      expect(row.automatic).toEqual(expect.arrayContaining(["player-one-docs", "player-one-internal", "player-one-support-kb"]));
    }
  });
});

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

describe("automatic fan-out, per agent, on the fleet fixture", () => {
  for (const row of FLEET_AGENTS) {
    it(`${row.agent}: ${row.note}`, async () => {
      contextSourceMocks.isAgentJailed.mockImplementation((agentId: string) => agentId === "kiosk");

      const result = await handleSearchWithHits(row.agent, { query: QUERY }, undefined, DEFAULT_PROJECT_ID);

      // The set and its order, from the fan-out.
      expect(dispatchOrder()).toEqual(row.automatic.map((slug) => `fold:${slug}`));
      // The same set again, off the wire: proof the fan-out did what it planned.
      expect(searched().toSorted()).toEqual(row.automatic.map(foldProjectIdFor).toSorted());
      // Own first, always -- the first clause of the documented order.
      const own = ownSpacesOf(row.agent);
      expect(row.automatic.slice(0, own.length)).toEqual(own);
      // And on this shape the cap no longer bites anyone.
      expect(result.text).not.toContain("SOURCES TRIMMED");
    });
  }

});

// ---------------------------------------------------------------------------
// The explicit pin: narrowing, never widening -- and never a second lock
// ---------------------------------------------------------------------------

describe("an explicit pin of another agent's engram", () => {
  for (const row of FLEET_AGENTS) {
    it(`${row.agent} pinning fold:${row.pin} is ${row.pinOutcome}`, async () => {
      contextSourceMocks.isAgentJailed.mockImplementation((agentId: string) => agentId === "kiosk");

      const result = await handleSearchWithHits(
        row.agent,
        { query: QUERY, sources: [`fold:${row.pin}`] },
        undefined,
        DEFAULT_PROJECT_ID,
      );

      if (row.pinOutcome === "refused") {
        // The jail has no read on a project-scoped Space, so the pin is
        // ignored with a note (operator ruling, #868 batch) and the Space is
        // never searched: the call runs on the caller's own sources.
        expect(result.text.split("\n")[0]).toMatch(new RegExp(`^Not searchable from this chat: fold:${row.pin} \\(`));
        expect(searched()).not.toContain(foldProjectIdFor(row.pin));
        return;
      }
      // Allowed by name (operator ruling 2026-09-03), and the caller's own
      // Spaces ride along -- a pin narrows the rest, it never removes them.
      expect(result.text).not.toContain("explicit sources are unavailable");
      expect(searched().toSorted()).toEqual([row.pin, ...ownSpacesOf(row.agent)].map(foldProjectIdFor).toSorted());
      expect(dispatchOrder().slice(0, ownSpacesOf(row.agent).length)).toEqual(
        ownSpacesOf(row.agent).map((slug) => `fold:${slug}`),
      );
    });
  }
});
