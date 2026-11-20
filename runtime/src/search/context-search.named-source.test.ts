/**
 * A source a `context_search` call names takes the result places first, and
 * goes by the name its rows carry. Roll 60 on mai: a fold space connected
 * from a paying account was named in `sources`, matched, and was then cut by
 * the six-row Fold cap in favour of the caller's own Memory Spaces, which the
 * call had not named, even with `limit: 60`. And its card said
 * `fold:docs-vgeipx2t` while the search only took `manual-fold:<uuid>`.
 *
 * Every backend is stubbed at its lowest seam, as in the raw pin
 * (`context-search.raw-pin.test.ts`), so the plan, the run, the interleave,
 * the Fold caps and the answer's lines all run for real; in ranked mode, the
 * candidates, the budget, the judge's merge, the walk that opens notes and
 * the rendering do too, with the judge's scores and the notes' text in hand.
 * Roll 62: the default ranked search opened a business-brain note (0.94)
 * ahead of the named fold space's three (0.90, 0.90, 0.87).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({ getClientForSource: vi.fn() }));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: async (params: { q: string }) => ({ hits: [], query: params.q, processingTimeMs: 1 }),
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
// The fold space's account is set to "only when you pick it".
vi.mock("../memory-providers/accounts/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-providers/accounts/store.js")>()),
  memoryAccountPlaces: () => new Map([["fold-community:docs", "when-picked"]]),
  // Its account's address, which its memory space ref names (Frank, 2026-11-20).
  readStoredMemoryAccount: (id: string) =>
    id === "fold-community:docs"
      ? { id, provider: "fold-community", url: "https://fold.example.com", name: "docs" }
      : null,
}));

function foldSource(id: string, slug: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "fold",
    name: slug,
    description: null,
    config: { slug, projectId: `project-${slug}`, ...extra },
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

const DOCS_ID = "manual-fold:1c2cb132-9bf7-4573-90d9-e1dd33702d7b";
const SOURCES = [
  // The caller's own Memory Spaces: always searched, never named here.
  foldSource("fold:own-notes", "own-notes"),
  foldSource("fold:own-journal", "own-journal"),
  // A memory connected from an account, kept under a source id of its own.
  foldSource(DOCS_ID, "docs-vgeipx2t"),
];

// The one registry of memory spaces holds it, with that source as its index record.
const DOCS_SPACE = {
  kind: "connected",
  id: "registry-docs",
  provider: "fold-community",
  spaceId: "docs-vgeipx2t",
  title: "docs",
  account: "fold-community:docs",
  indexSource: DOCS_ID,
} as const;
/** What every output shows the fold space by: its memory space ref. */
const DOCS_REF = "fold-community://fold.example.com/docs-vgeipx2t";

vi.mock("../memory-space-registry/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-space-registry/registry.js")>()),
  listConnectedMemorySpaces: () => [DOCS_SPACE],
  listMemorySpaces: () => [DOCS_SPACE],
}));

function ownBinding(sourceId: string) {
  return { sourceId, primaryOwner: true, legacyOwnerOverlay: false, searchAccess: true };
}

vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => SOURCES,
  getSource: (id: string) => SOURCES.find((source) => source.id === id),
  getContextSourceResourceSnapshot: () => ({
    memories: [ownBinding("fold:own-notes"), ownBinding("fold:own-journal")],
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
    const asked = selection.kind === "explicit" ? (selection.sourceIds ?? []) : sources.map((source) => source.id);
    return {
      allowedSourceIds: asked.filter(known),
      rejected: asked
        .filter((id) => !known(id))
        .map((sourceId) => ({ sourceId, reason: "unknown_source", projectRelations: [] })),
    };
  },
}));

import type { HelperChoice } from "../agents/routing/helper-model.js";
import { handleHydratedSearch, type HydratedSearchDeps } from "./context-search-hydrated.js";
import { createContextSearchTool } from "./context-search.js";
import { readHydrateOptions } from "./hydrate/options.js";
import { EMPTY_ALREADY_HAVE } from "./hydrate/plan.js";

function foldHit(id: string, score: number, file: string) {
  return {
    id,
    title: id,
    content: `About ${id}.`,
    snippet: "",
    score,
    strength: 1,
    combined_score: score,
    metadata: { file_path: file },
    line_start: 1,
    line_end: 10,
    created_at: "2026-11-10T08:00:00.000Z",
  };
}

/** Each own Space finds four strong rows; the fold space two weaker ones. */
function foldAnswer(project: string) {
  if (project === "project-own-notes") {
    return [1, 2, 3, 4].map((n) => foldHit(`notes-${n}`, 0.9 - n / 100, `notes/${n}.md`));
  }
  if (project === "project-own-journal") {
    return [1, 2, 3, 4].map((n) => foldHit(`journal-${n}`, 0.85 - n / 100, `journal/${n}.md`));
  }
  if (project === "project-docs-vgeipx2t") {
    return [foldHit("docs-sleep", 0.41, "spaces/sleep.md"), foldHit("docs-wake", 0.38, "spaces/wake.md")];
  }
  return [];
}

const tool = createContextSearchTool("main", "/ws/agent", "agent:main:aa:named-source");

async function run(params: Record<string, unknown>): Promise<string> {
  return (await tool.execute("call-1", { query: "how a space sleeps", ...params, raw: true })) as unknown as string;
}

beforeEach(() => {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  stubs.getClientForSource.mockReset().mockImplementation(async () => ({
    search: async (project: string) => ({ results: foldAnswer(project) }),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a source a search names takes the result places first", () => {
  for (const name of ["fold:docs-vgeipx2t", DOCS_ID, DOCS_REF]) {
    it(`keeps every row of the named fold space, named as ${name}`, async () => {
      for (const limit of [undefined, 60]) {
        const out = await run({ sources: [name], ...(limit ? { limit } : {}) });
        expect(out).toContain("spaces/sleep.md");
        expect(out).toContain("spaces/wake.md");
        expect(out).not.toMatch(/Not shown \([^)]*\):[^\n]*(docs-vgeipx2t|manual-fold)/);
        expect(out).not.toContain("Not searchable from this chat");
        // The caller's own memory is still searched, and fills the four Fold
        // places the named rows leave, best first.
        expect(out).toContain("notes/1.md");
        // ...and the one it cut is said to be cut by the Fold row cap, which
        // `limit` does not raise (roll 62: "Raise `limit`" did nothing).
        expect(out).toContain("Not shown (Fold row cap): fold:own-journal --");
        expect(out).not.toContain("Not shown (result cap)");
      }
    });
  }

  it("puts the named rows ahead of the rest when the limit is small", async () => {
    const out = await run({ sources: ["fold:docs-vgeipx2t"], limit: 2 });
    expect(out).toContain("spaces/sleep.md");
    expect(out).toContain("spaces/wake.md");
    expect(out).not.toContain("notes/1.md");
    expect(out).toContain("Not shown (result cap): fold:own-notes, fold:own-journal");
  });

  it("caps the Fold rows nobody named as before", async () => {
    const out = await run({});
    // Six Fold rows at most, the best scores, and the unpicked space not searched.
    expect((out.match(/(notes|journal)\/\d\.md/g) ?? []).length).toBe(6);
    expect(out).not.toContain("spaces/sleep.md");
  });
});

describe("the name a search shows a source by", () => {
  it("lists an unpicked memory by its ref, which `sources` takes, and never by an older name beside it", async () => {
    const out = await run({});
    expect(out).toContain(`${DOCS_REF} (only when you pick it: name it in \`sources\` to search it)`);
    expect(out).not.toContain(DOCS_ID);
    expect(out).not.toContain("fold:docs-vgeipx2t");
  });

  it("shows a named memory's rows under its ref", async () => {
    const out = await run({ sources: [DOCS_REF] });
    expect(out).toContain(`[${DOCS_REF}]`);
    expect(out).not.toContain("[fold:docs-vgeipx2t]");
  });

  it("still refuses a name no source answers to, with the sources this chat can search by name", async () => {
    const out = await run({ sources: ["fold:nothing-here"] });
    expect(out.split("\n")[0]).toBe(
      `Not searchable from this chat: fold:nothing-here (unknown source). Searchable here: fold:own-notes, fold:own-journal, ${DOCS_REF}.`,
    );
  });
});

describe("the default ranked search, which opens notes", () => {
  /** The judge's probability by the file a candidate names. */
  const JUDGED: Record<string, number> = {
    "notes/1.md": 0.94,
    "spaces/sleep.md": 0.9,
    "spaces/wake.md": 0.87,
    "journal/1.md": 0.8,
  };
  const judgedOf = (id: string) => Object.entries(JUDGED).find(([file]) => id.includes(file))?.[1] ?? 0.2;
  const choice: HelperChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
  const deps: HydratedSearchDeps = {
    chooseRanker: () => choice,
    runRanker: async () => ({ ok: false, reason: "not used", latencyMs: 0 }),
    attachedToolNames: async () => new Set(),
    workspaces: async () => new Map(),
    memorySpaceRoots: () => [],
    explanations: () => new Set(),
    log: () => {},
    judgeGroup: async (_group, _brief, keyed) => ({
      ok: true,
      scores: new Map(keyed.map(({ key, candidate }) => [key, judgedOf(candidate.id)])),
      model: "jev-1.13.0",
      latencyMs: 1,
    }),
    alreadyHave: async () => EMPTY_ALREADY_HAVE,
    recordHydrated: async () => {},
    loadSkill: async () => null,
    readSpan: async (candidate) => ({
      text: `The text of ${candidate.id}.`,
      digest: candidate.id,
      reference: candidate.id,
    }),
    attachTools: async () => ({ attached: [], refused: [] }),
    attachableTools: async () => null,
  };

  async function ranked(params: Record<string, unknown>): Promise<string> {
    const full = { query: "how a space sleeps", brief: "how a fold space sleeps and wakes", ...params };
    const result = await handleHydratedSearch(
      { agentId: "main", workspaceDir: "/ws/agent" },
      full,
      full.brief,
      readHydrateOptions(full),
      deps,
    );
    return result.content[0].text;
  }

  /** The files of the notes opened in the result, in the order shown. */
  const opened = (out: string) =>
    [...out.matchAll(/^## .*?((?:notes|journal|spaces)\/\w+\.md)/gm)].map((match) => match[1]);

  it("opens the named fold space's notes before a better-scored note from a source it did not name", async () => {
    const out = await ranked({ sources: ["fold:docs-vgeipx2t"] });
    expect(opened(out).slice(0, 2)).toEqual(["spaces/sleep.md", "spaces/wake.md"]);
    expect(opened(out)).toContain("notes/1.md");
    // The Searched line names it by its ref.
    expect(out).toContain(`${DOCS_REF} 2`);
  });

  it("opens by score alone when the call names nothing", async () => {
    const out = await ranked({});
    expect(opened(out)[0]).toBe("notes/1.md");
  });
});
