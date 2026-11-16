/**
 * `context_search` with "Search chats by meaning" on
 * (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md).
 *
 * Through the tool, raw and ranked, with the index client, the catalogues and
 * the ranker stubbed at their seams and the strand's own merge, filters and
 * rendering running for real:
 *
 *  - a paraphrase finds a chat its words miss, marked as matched by meaning;
 *  - a keywords-only call, or the switch off, sends no vector and changes nothing;
 *  - a meaning hit passes the same filters as a keyword hit: a project-scoped
 *    search never returns another project's chat, and a public chat stays out
 *    unless asked for, even when the index answers with one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyedCandidate } from "./context-search-rankers.js";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn(),
  meaning: vi.fn(),
  projectSessions: undefined as Set<string> | undefined,
  keyed: [] as KeyedCandidate[][],
  jailed: new Set<string>(["support"]),
}));

vi.mock("./chat-meaning/query.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-meaning/query.js")>()),
  chatMeaningQueryVector: stubs.meaning,
}));
vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
  isAgentJailed: (agentId: string | null | undefined) => stubs.jailed.has(String(agentId)),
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
  searchFlowRuntime: () => [],
}));
vi.mock("../agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/forge/template-search.js")>()),
  searchForgeTemplates: () => [],
}));
vi.mock("../agents/registry/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/registry/profiles.js")>()),
  getAllAgentProfiles: () => [],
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
  getSessionProjectId: () => (stubs.projectSessions ? "project-1" : undefined),
}));
vi.mock("../projects/skills-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/skills-store.js")>()),
  listProjectSkills: async () => [],
  readProjectSkillsConfig: async () => null,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGetDefault: async () => null,
  getAgentWorkspaceIdSync: () => "ws-agent",
}));
vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => [],
  getSource: () => undefined,
  getContextSourceResourceSnapshot: () => ({ memories: [], workspaces: [], memoryProvenanceByFoldSlug: new Map() }),
}));
vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: () => ({}),
  buildProjectContextSearchScope: (projectId: string) => ({
    projectId,
    agents: new Set(["main", "support"]),
    workspaces: new Set<string>(),
    jobs: new Set<string>(),
    sessions: stubs.projectSessions ?? new Set<string>(),
    flows: new Set<string>(),
    memories: new Set<string>(),
    directFoldSourceIds: [],
    projectSourceBindings: [],
    memoryRelations: new Map(),
    memoryPolicies: new Map(),
    workspaceRelations: new Map(),
    workspaceConnections: new Map(),
    ownedWorkspaceIds: new Set<string>(),
    memoryInheritedDepths: new Map(),
    workspaceInheritedDepths: new Map(),
  }),
  resolveContextSearchSources: () => ({ allowedSourceIds: [], rejected: [] }),
}));
vi.mock("./context-search-ranker.runtime.js", () => ({
  createRankedSearchDeps: () => ({
    chooseRanker: () => ({ kind: "judgement", provider: "test", model: "test-ranker", step: "fast" }),
    runRanker: async (_choice: unknown, _brief: string, keyed: KeyedCandidate[]) => {
      stubs.keyed.push(keyed);
      return {
        ok: true,
        scores: new Map(keyed.map(({ key }) => [key, 0.9])),
        model: "test-ranker",
        latencyMs: 1,
      };
    },
    attachedToolNames: async () => null,
    workspaces: async () => new Map(),
    memorySpaceRoots: () => [],
    explanations: () => new Set<string>(),
    log: () => {},
  }),
}));

import { createContextSearchTool } from "./context-search.js";

const TRIP_CHAT = "agent:main:aa:6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10";
const KEYWORD_CHAT = "agent:main:aa:0d6f2a11-3b4c-4d5e-8f90-112233445566";
const OTHER_PROJECT_CHAT = "agent:main:aa:9e8d7c6b-5a49-4382-a1b0-cafebabe0001";
const PUBLIC_CHAT = "agent:support:telegram:default:direct:4477";

const KEYWORD_HITS = [
  {
    id: "msg:k1",
    type: "session_message",
    session_key: KEYWORD_CHAT,
    session_title: "Holiday budget",
    agent_id: "main",
    entry_id: "k-1",
    message_role: "user",
    message_speaker: "operator",
    score: -3,
    body: "the holiday budget is set",
    _formatted: { body: "the <mark>holiday</mark> budget is set" },
  },
];

/** What the indexer finds by meaning: no word of the question is in them, so nothing is highlighted. */
const MEANING_HITS = [
  {
    id: "report:trip",
    type: "compaction_report",
    session_key: TRIP_CHAT,
    session_title: "Lisbon",
    agent_id: "main",
    entry_id: "cmp-trip",
    vector_score: 0.81,
    body: "We booked flights to Lisbon for the second week of May and a flat in Alfama.",
    _formatted: { body: "We booked flights to Lisbon for the second week of May and a flat in Alfama." },
  },
  {
    id: "session:other",
    type: "session",
    session_key: OTHER_PROJECT_CHAT,
    session_title: "Porto weekend",
    title: "Porto weekend",
    agent_id: "main",
    vector_score: 0.79,
    body: "Porto weekend",
    _formatted: { body: "Porto weekend" },
  },
  {
    id: "report:public",
    type: "compaction_report",
    session_key: PUBLIC_CHAT,
    session_title: "Visitor",
    agent_id: "support",
    entry_id: "cmp-pub",
    public_chat: 1,
    vector_score: 0.8,
    body: "The visitor asked about a trip to Lisbon.",
    _formatted: { body: "The visitor asked about a trip to Lisbon." },
  },
];

async function search(params: Record<string, unknown>): Promise<string> {
  const tool = createContextSearchTool("main", undefined, "agent:main:aa:caller");
  const out: unknown = await tool.execute("call", { attach: [], ...params });
  return typeof out === "string" ? out : JSON.stringify(out);
}

const QUESTION = "where did we plan the vacation";
const RAW = { query: QUESTION, keywords: "holiday", raw: true };
const RANKED = { brief: "Find where the vacation was planned.", query: QUESTION, keywords: "holiday" };

beforeEach(() => {
  stubs.querySearchIndex.mockReset();
  stubs.querySearchIndex.mockImplementation(async (params: { vector?: unknown }) => ({
    hits: KEYWORD_HITS,
    ...(params.vector ? { vectorHits: MEANING_HITS } : {}),
    query: "holiday",
    processingTimeMs: 1,
  }));
  stubs.meaning.mockReset();
  stubs.meaning.mockImplementation(async () => ({
    ok: true,
    model: "openai/text-embedding-3-small",
    values: [0.1, 0.2],
  }));
  stubs.projectSessions = undefined;
  stubs.keyed = [];
});

const sentVector = () =>
  (stubs.querySearchIndex.mock.calls[0]?.[0] as { vector?: { model: string; values: number[] } } | undefined)?.vector;

describe("a paraphrase finds a chat its words miss", () => {
  it("raw: the summary is listed and marked as matched by meaning", async () => {
    const out = await search(RAW);
    expect(stubs.meaning).toHaveBeenCalledWith(QUESTION, expect.anything());
    expect(sentVector()).toMatchObject({ model: "openai/text-embedding-3-small", values: [0.1, 0.2] });
    expect(out).toContain("We booked flights to Lisbon");
    expect(out).toMatch(/compaction summary \| aroundEntry=cmp-trip .*\| matched by meaning/);
    // The keyword hit is there as before, unmarked.
    expect(out).toMatch(/operator \| aroundEntry=k-1[^\n]*\n/);
    expect(out).not.toMatch(/aroundEntry=k-1[^\n]*matched by meaning/);
  });

  it("ranked: the ranker reads it as a summary matched by meaning, and the agent gets it", async () => {
    const out = await search(RANKED);
    const ranked = stubs.keyed[0].map(({ candidate }) => candidate);
    const trip = ranked.find((candidate) => candidate.id.includes("6f1c2b9e"));
    expect(trip?.text).toContain("(summary, matched by meaning)");
    expect(out).toContain("6f1c2b9e");
    // A chat only its title tied to the question, and every meaning candidate, waits in the full-text bucket.
    const porto = ranked.find((candidate) => candidate.id.includes("9e8d7c6b"));
    expect(porto?.text).toContain("the chat's title, matched by meaning");
    expect([trip?.bucket, porto?.bucket]).toEqual(["full text", "full text"]);
  });
});

describe("meaning is asked for only when it can help", () => {
  it("a keywords-only call sends no vector", async () => {
    await search({ keywords: "holiday", raw: true });
    expect(stubs.meaning).not.toHaveBeenCalled();
    expect(sentVector()).toBeUndefined();
  });

  it("with the switch off, the search is the keyword search it always was", async () => {
    stubs.meaning.mockImplementation(async () => ({ ok: false, why: "off" }));
    const out = await search(RAW);
    expect(sentVector()).toBeUndefined();
    expect(out).not.toContain("matched by meaning");
    expect(out).not.toContain("Lisbon");
  });
});

describe("a meaning hit passes the filters a keyword hit passes", () => {
  it("outside a project: a public chat stays out unless asked for", async () => {
    const out = await search(RAW);
    expect(out).not.toContain("visitor asked about a trip");
    expect(out).not.toContain("support");
  });

  it("in a project: another project's chat is never returned, even when the index answers with it", async () => {
    stubs.projectSessions = new Set([TRIP_CHAT, KEYWORD_CHAT]);
    const out = await search(RAW);
    const sent = stubs.querySearchIndex.mock.calls[0][0] as { membership: { sessions: string[] }; vector?: unknown };
    expect(sent.membership.sessions.toSorted()).toEqual([KEYWORD_CHAT, TRIP_CHAT].toSorted());
    expect(sent.vector).toBeDefined();
    expect(out).toContain("We booked flights to Lisbon");
    expect(out).not.toContain("Porto weekend");
    expect(out).not.toContain("9e8d7c6b");
  });
});
