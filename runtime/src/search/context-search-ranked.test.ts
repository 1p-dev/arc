/**
 * Ranked context_search through the tool (planning/context-search-ranking):
 * which calls are ranked, raw, management or errors; the ranked fan-out caps;
 * and the whole pipeline from stubbed providers to the list the agent reads and
 * the drop log, with the ranker runtime replaced by fakes. The rendered list
 * below is the committed row format lane B's guidance matches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelperChoice } from "../agents/routing/helper-model.js";
import { TimeoutError } from "../infra/timeout.js";
import type { FanOutRan } from "./context-search-fanout.js";
import type { KeyedCandidate, RankedSearchLog } from "./context-search-rankers.js";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn(),
  searchSkills: vi.fn(),
  searchTools: vi.fn(),
  searchToolsets: vi.fn(),
  searchFlows: vi.fn(),
  searchFlowRuntime: vi.fn(),
  searchForgeTemplates: vi.fn(),
  getAllAgentProfiles: vi.fn(),
  getClientForSource: vi.fn(),
  deps: undefined as unknown,
  runtimeContexts: [] as unknown[],
}));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));
vi.mock("../agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/sync.js")>()),
  searchSkills: stubs.searchSkills,
}));
vi.mock("../agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/catalog.js")>()),
  searchTools: stubs.searchTools,
}));
vi.mock("../agents/tools/registry/toolsets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/toolsets.js")>()),
  searchToolsets: stubs.searchToolsets,
}));
vi.mock("../flowdown/search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/search.js")>()),
  searchFlows: stubs.searchFlows,
}));
vi.mock("../flowdown/runtime-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/runtime-search.js")>()),
  searchFlowRuntime: stubs.searchFlowRuntime,
}));
vi.mock("../agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/forge/template-search.js")>()),
  searchForgeTemplates: stubs.searchForgeTemplates,
}));
vi.mock("../agents/registry/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/registry/profiles.js")>()),
  getAllAgentProfiles: stubs.getAllAgentProfiles,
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
// The full-text skill rows below name skills this caller loads. Which rows a
// caller may see is context-search-skill-loadable.test.ts's question.
vi.mock("../agents/skills/resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/resolution.js")>()),
  resolveSkillWithContext: async (name: string) => ({
    dir: `/skills/${name}`,
    skillFile: `/skills/${name}/SKILL.md`,
    content: "",
    source: "global",
  }),
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGetDefault: async () => ({ id: "ws-global", localPath: "/ws/global" }),
  getAgentWorkspaceIdSync: () => "ws-agent",
}));
vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => SOURCES,
  getSource: (id: string) => SOURCES.find((source) => source.id === id),
  getContextSourceResourceSnapshot: () => ({
    memories: [],
    workspaces: [],
    memoryProvenanceByFoldSlug: new Map([
      [
        "team-notes",
        {
          slug: "team-notes",
          title: "Team notes",
          summary: null,
          audience: "shared",
          owners: ["someone-else"],
          foldProject: "team-notes",
          indexedRoot: "/data/memory/team-notes",
        },
      ],
    ]),
  }),
  getClientForSource: stubs.getClientForSource,
}));
vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: () => ({ ownedWorkspaceIds: new Set(["ws-1"]) }),
  // fold:engram is registered but this chat cannot reach it: the engram
  // agent's own Workspace, linked to no project.
  resolveContextSearchSources: (
    _agentId: string,
    sources: ReadonlyArray<{ id: string }>,
    _projectScope: unknown,
    selection: { kind: string; sourceIds?: string[] },
  ) =>
    selection.kind === "explicit"
      ? {
          allowedSourceIds: (selection.sourceIds ?? []).filter(
            (id) => id !== "fold:engram" && sources.some((source) => source.id === id),
          ),
          rejected: (selection.sourceIds ?? [])
            .filter((id) => id === "fold:engram")
            .map((sourceId) => ({
              sourceId,
              reason: "workspace_not_in_project",
              projectRelations: [],
            })),
        }
      : {
          allowedSourceIds: sources.map((source) => source.id).filter((id) => id !== "fold:engram"),
          rejected: [],
        },
}));
vi.mock("./context-search-sources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-sources.js")>()),
  handleSources: () => "SOURCES LISTING",
  handleSync: () => "SYNCED",
  handleSetDefaults: (_agentId: string, _projectId: string | undefined, ids: string[]) => `SET ${ids.join(",")}`,
  handleAddDefaults: (_agentId: string, _projectId: string | undefined, ids: string[]) => `ADD ${ids.join(",")}`,
  handleRemoveDefaults: (_agentId: string, _projectId: string | undefined, ids: string[]) => `REMOVE ${ids.join(",")}`,
}));
vi.mock("./context-search-ranker.runtime.js", () => ({
  createRankedSearchDeps: (ctx: unknown) => {
    stubs.runtimeContexts.push(ctx);
    return stubs.deps;
  },
}));

import { resetExplanationsForTests, takeExplanations } from "./context-search-explained.js";
import {
  classifyContextSearchCall,
  ignoredParametersNote,
  NO_RANKER_REASON,
  RANKED_CALL_SHAPE,
  RAW_BRIEF_NOTE,
  RAW_CALL_SHAPE,
  rankedFanOutProfile,
  searchedNote,
  searchedNoteOf,
  type RankedSearchDeps,
  type RankerRun,
} from "./context-search-ranked.js";
import { buildJudgeRequest, LIMIT_ZERO_LINE, MAX_SHOWN } from "./context-search-rankers.js";
import { resultCap } from "./context-search-shared.js";
import { createContextSearchTool } from "./context-search.js";

function foldSource(id: string, slug: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "fold" as const,
    name: slug,
    description: null,
    config: { slug, projectId: `project-${slug}`, ...extra },
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

const SOURCES = [
  foldSource("fold:player-one-docs", "player-one-docs", { rootPath: "/data/workspaces/docs" }),
  // Fold's own clone of a GitHub project: no copy on this host.
  foldSource("fold:player-one", "player-one", {
    provider: "github",
    rootPath: "/data/repos/player-one/player-one-player-one",
    remoteOwner: "player-one",
    remoteRepo: "player-one",
    remoteBranch: "main",
  }),
  foldSource("fold:team-notes", "team-notes"),
  foldSource("fold:broken", "broken"),
  foldSource("fold:engram", "engram"),
];

const CHAT = "agent:main:aa:6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10";
const TITLE_ONLY_CHAT = "agent:main:aa:0a0a0a0a-1111-2222-3333-444444444444";

function foldHit(overrides: Record<string, unknown>) {
  return {
    id: "hit",
    title: "Untitled",
    content: "",
    snippet: "",
    score: 0.5,
    strength: 1,
    combined_score: 0.5,
    metadata: {},
    created_at: "2026-09-10T08:00:00.000Z",
    ...overrides,
  };
}

function foldAnswer(project: string) {
  if (project === "project-engram") {
    return [foldHit({ id: "e-1", title: "Engram secret", content: "engram secret", combined_score: 0.9 })];
  }
  if (project === "project-broken") {
    throw new Error("Fold API POST /projects/project-broken/search failed (500)");
  }
  if (project === "project-player-one") {
    return [
      foldHit({
        title: "Remote catalogue",
        content: "The model catalogue is hosted remotely as signed JSON.",
        combined_score: 0.9,
        metadata: { file_path: "planning/models/remote.md" },
        line_start: 1,
        line_end: 112,
      }),
    ];
  }
  if (project === "project-team-notes") {
    return [
      foldHit({
        title: "Telegram decision",
        content: "One bot per tenant; tokens live in the vault.",
        combined_score: 0.74,
        metadata: { file_path: "decisions/telegram.md" },
        line_start: 1,
        line_end: 30,
      }),
    ];
  }
  return [
    foldHit({
      title: "Telegram channel start-up",
      content: "Telegram channel start-up and message handling, including voice notes.",
      combined_score: 0.81,
      metadata: { file_path: "runtime/extensions/telegram/src/channel.ts" },
      line_start: 292,
      line_end: 677,
      related_sections: [foldHit({ title: "Voice note download", line_start: 700, line_end: 760 })],
    }),
    foldHit({
      title: "Telegram notes",
      content: "Team notes on the Telegram bot.",
      combined_score: 0.7,
      metadata: { file_path: "notes/telegram.md" },
      line_start: 1,
      line_end: 12,
    }),
    foldHit({
      title: "telegram-connect skill",
      content: "How to connect Telegram.",
      combined_score: 0.6,
      metadata: { file_path: "skills/telegram-connect/SKILL.md" },
      line_start: 1,
      line_end: 80,
    }),
  ];
}

function ftsHits(): Array<Record<string, unknown>> {
  return [
    {
      type: "job",
      source_id: "job-17",
      title: "Telegram onboarding",
      _formatted: {
        body: "Walk the operator through BotFather and test a <mark>voice</mark> note.",
      },
      tags: ["job", "active"],
    },
    {
      type: "workspace_file",
      workspace_id: "ws-1",
      workspace_path: "notes/telegram.md",
      title: "telegram.md",
      _formatted: {
        body: "notes/telegram.md\nTeam space\nteam-space\n\nThe bot answers <mark>voice</mark> notes within a minute.",
      },
    },
    {
      type: "workspace_file",
      workspace_id: "ws-1",
      workspace_path: "archive/telegram-old.md",
      title: "telegram-old.md",
      _formatted: { body: "archive/<mark>telegram</mark>-old.md\nTeam space\nteam-space" },
    },
    {
      type: "session",
      session_key: TITLE_ONLY_CHAT,
      session_title: "Telegram ideas",
      title: "Telegram ideas",
      _formatted: { session_title: "<mark>Telegram</mark> ideas" },
    },
    {
      type: "session_message",
      session_key: CHAT,
      session_title: "Telegram setup",
      agent_id: "main",
      message_role: "user",
      message_speaker: "operator",
      entry_id: "a-3",
      entry_ts: 1785060000,
      body: "can we setup telegram so voice notes get transcribed",
      _formatted: {
        body: "can we setup <mark>telegram</mark> so <mark>voice</mark> notes get transcribed",
      },
    },
    {
      type: "skill",
      skill_key: "telegram-connect",
      _formatted: { body: "Connect a <mark>Telegram</mark> bot." },
    },
    {
      type: "agent",
      source_id: "support-bot",
      title: "Telegram Support",
      _formatted: { body: "Answers customer questions on <mark>Telegram</mark>." },
    },
  ];
}

beforeEach(() => {
  // Bare metal's shape: Fold sees workspaces where the runtime does.
  vi.stubEnv("WORKSPACE_BASE_PATH", "/data/workspaces");
  vi.stubEnv("FOLD_WORKSPACE_PREFIX", "");
  stubs.runtimeContexts = [];
  stubs.getClientForSource.mockReset().mockImplementation(async () => ({
    search: async (project: string) => ({ results: foldAnswer(project) }),
  }));
  stubs.querySearchIndex.mockReset().mockImplementation(async (params: { q: string }) => ({
    hits: ftsHits(),
    query: params.q,
    processingTimeMs: 1,
  }));
  stubs.searchSkills.mockReset().mockResolvedValue([
    {
      name: "telegram-connect",
      description: "Connect a Telegram bot so the agent can send and receive messages. Load when setting up Telegram.",
      tags: [],
      tier: "deferred",
      path: "/skills/telegram-connect/SKILL.md",
    },
    {
      name: "voice-notes",
      description: "Transcribe inbound voice notes.",
      tags: [],
      tier: "deferred",
      path: "/s/v/SKILL.md",
    },
  ]);
  stubs.searchTools.mockReset().mockReturnValue([
    {
      name: "telegram_send",
      source: "plugin",
      description: "Send a message through the Telegram bot.",
    },
    { name: "transcribe", source: "player-one", description: "Turn an audio file into text." },
  ]);
  stubs.searchToolsets.mockReset().mockReturnValue([
    {
      id: "channels",
      tools: ["telegram_send", "telegram_edit", "whatsapp_send"],
      description: "Messaging channel tools.",
    },
  ]);
  stubs.searchFlows.mockReset().mockReturnValue([]);
  stubs.searchFlowRuntime.mockReset().mockResolvedValue([]);
  stubs.searchForgeTemplates.mockReset().mockResolvedValue([
    {
      template: {
        id: "support-desk",
        name: "Sam",
        title: "Support Desk",
        category: "Support",
        domain: "support",
        description: "Answers customer messages across channels.",
        skills: { forceLoaded: [], hinted: [] },
      },
      score: 1.8,
    },
    {
      // Under raw mode's floor (FORGE_TEMPLATES_MIN_SCORE): never a ranking slot.
      template: {
        id: "china-marketing-specialist",
        name: "Mei",
        title: "China Marketing Specialist",
        category: "Marketing",
        domain: "marketing",
        description: "Runs marketing on Chinese platforms.",
        skills: { forceLoaded: [], hinted: [] },
      },
      score: 0.31,
    },
  ]);
  stubs.getAllAgentProfiles.mockReset().mockReturnValue([
    {
      agentId: "support-bot",
      name: "Telegram Support",
      domain: "support",
      role: "worker",
      capabilities: [],
      strengths: "Answers customer questions that arrive on Telegram.",
      antiPatterns: [],
    },
    {
      agentId: "travel",
      name: "Travel Agent",
      domain: "travel",
      role: "worker",
      capabilities: [],
      strengths: "Plans trips.",
      antiPatterns: [],
      searchKeywords: ["telegram"],
    },
    {
      // Matches only on a capability, under the provider's primary-field gate
      // (shared by raw and ranked mode): never a candidate.
      agentId: "ops-relay",
      name: "Ops Relay",
      domain: "operations",
      role: "worker",
      capabilities: ["telegram relay"],
      strengths: "Keeps servers running.",
      antiPatterns: [],
    },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** What the fake ranker answers per candidate identifier. */
const SCORES: Record<string, number> = {
  "telegram-connect": 0.94,
  "/data/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677": 0.77,
  "chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10@a-3": 0.72,
  telegram_send: 0.71,
  "fold:player-one planning/models/remote.md:1-112": 0.93,
  "/data/memory/team-notes/decisions/telegram.md:1-30": 0.66,
  transcribe: 0.6,
  "job:job-17": 0.55,
  "voice-notes": 0.52,
  travel: 0.05,
};

type Recorded = {
  choice?: HelperChoice;
  brief?: string;
  keyed?: readonly KeyedCandidate[];
  logs: RankedSearchLog[];
};

function fakeDeps(overrides: Partial<RankedSearchDeps> = {}): {
  deps: RankedSearchDeps;
  recorded: Recorded;
} {
  const recorded: Recorded = { logs: [] };
  const deps: RankedSearchDeps = {
    chooseRanker: () => ({
      kind: "judgement",
      provider: "typesafe",
      model: "jev-1.13.0",
      step: "judgement",
    }),
    runRanker: async (choice, brief, keyed): Promise<RankerRun> => {
      recorded.choice = choice;
      recorded.brief = brief;
      recorded.keyed = keyed;
      return {
        ok: true,
        scores: new Map(keyed.map(({ key, candidate }) => [key, SCORES[candidate.id] ?? 0.1])),
        model: "jev-1.13.0",
        latencyMs: 612,
        inputTokens: 8000,
        outputTokens: 40,
      };
    },
    attachedToolNames: async () => new Set(["transcribe"]),
    workspaces: async (ids) =>
      new Map(
        ids
          .filter((id) => id === "ws-1")
          .map((id) => [id, { root: "/data/workspaces/docs", header: ["Team space", "team-space"] }]),
      ),
    memorySpaceRoots: () => [],
    // A call with no memory of the session: everything explained.
    explanations: (keys) => new Set(keys),
    log: (entry) => recorded.logs.push(entry),
    ...overrides,
  };
  stubs.deps = deps;
  return { deps, recorded };
}

const BRIEF =
  "Setting up Telegram so voice notes are transcribed. Need the skill or tool to connect the bot, past chats or decisions about it, and the channel code.";

const tool = createContextSearchTool("main", "/ws/agent", "agent:main:aa:ranked", {
  agentDir: "/agents/main",
  modelProvider: "anthropic",
});

/** These tests pin the pointer-only ranked result, which a hydrated search
 *  (the default since 2026-11-07) gives for `attach: []`. */
async function search(params: Record<string, unknown>): Promise<string> {
  return (await tool.execute("call-1", { attach: [], ...params })) as unknown as string;
}

describe("which kind of call it is", () => {
  it("brief with query or keywords is ranked", () => {
    expect(classifyContextSearchCall({ brief: " find the telegram skill ", keywords: "telegram" })).toEqual({
      mode: "ranked",
      brief: "find the telegram skill",
    });
    expect(
      classifyContextSearchCall({
        brief: "b",
        query: "q",
        query2: "q2",
        keywords: "k",
        after: "2026-01-01",
        before: "2026-02-01",
        sources: ["fold:x"],
        providers: { fold: 0 },
        raw: false,
      }),
    ).toEqual({ mode: "ranked", brief: "b" });
  });

  it("raw: true is today's search whatever else is sent, brief included", () => {
    expect(classifyContextSearchCall({ query: "q", raw: true })).toEqual({ mode: "raw" });
    expect(classifyContextSearchCall({ brief: "b", keywords: "k", limit: 3, verbose: true, raw: true })).toEqual({
      mode: "raw",
    });
  });

  it("the old shape is an error that shows both correct shapes", () => {
    expect(classifyContextSearchCall({ query: "telegram voice", keywords: "telegram" })).toEqual({
      mode: "error",
      message: [
        "context_search: error | a search needs a `brief` (ranked, the default) or `raw: true` (unranked).",
        RANKED_CALL_SHAPE,
        RAW_CALL_SHAPE,
      ].join("\n"),
    });
    expect(RANKED_CALL_SHAPE).toContain("context_search({ brief:");
    expect(RAW_CALL_SHAPE).toContain("raw: true })");
  });

  it("a ranked call ignores any other parameter and says so, rather than failing (operator ruling)", () => {
    expect(classifyContextSearchCall({ brief: "b", keywords: "k", timeout: 5000 })).toEqual({
      mode: "ranked",
      brief: "b",
      ignored: ["timeout"],
    });
    expect(classifyContextSearchCall({ brief: "b", query: "q", verbose: false, types: ["job"] })).toMatchObject({
      ignored: ["verbose", "types"],
    });
    // A name raw mode does not take either is ignored without the advice.
    expect(classifyContextSearchCall({ brief: "b", query: "q", detail: true, bogus: 1 })).toMatchObject({
      ignored: ["detail", "bogus"],
    });
  });

  it("takes `limit` as a ranked parameter, so it is never named as ignored (2026-09-29)", () => {
    expect(classifyContextSearchCall({ brief: "b", keywords: "k", limit: 5 })).toEqual({
      mode: "ranked",
      brief: "b",
    });
    expect(classifyContextSearchCall({ brief: "b", query: "q", limit: 2, bogus: 1 })).toMatchObject({
      ignored: ["bogus"],
    });
  });

  it("runs the ranked search without an ignored parameter, the note first", async () => {
    fakeDeps();
    const out = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
      timeout: 3000,
    });
    expect(out.split("\n")[0]).toBe("`timeout` is raw-only; this ranked search ran without it.");
    expect(out.split("\n")[1]).toBe("Ranked by jev-1.13.0: 9 of 14 shown.");
  });

  it("words the note as information, never as an error or a refusal", () => {
    // The note used to read "Ranked mode ignores `limit` (raw only).", which
    // an agent on mai took for a failed call; the search it heads ran normally.
    expect(ignoredParametersNote([])).toBeUndefined();
    expect(ignoredParametersNote(["types"])).toBe("`types` is raw-only; this ranked search ran without it.");
    expect(ignoredParametersNote(["timeout", "types"])).toBe(
      "`timeout` and `types` are raw-only; this ranked search ran without them.",
    );
    expect(ignoredParametersNote(["verbose", "detail", "relaxed"])).toBe(
      "`verbose`, `detail` and `relaxed` are raw-only; this ranked search ran without them.",
    );
    expect(ignoredParametersNote(["bogus"])).toBe(
      "`bogus` is not a search parameter; this ranked search ran without it.",
    );
    expect(ignoredParametersNote(["path", "lines"])).toBe(
      "`path` and `lines` are not search parameters; this ranked search ran without them.",
    );
    expect(ignoredParametersNote(["types", "bogus"])).toBe(
      "`types` is raw-only and `bogus` is not a search parameter; this ranked search ran without them.",
    );
    for (const note of [ignoredParametersNote(["timeout"]), ignoredParametersNote(["types", "bogus"])]) {
      expect(note).not.toMatch(/ignores|error|refused|failed|invalid/i);
    }
  });

  it("a brief alone has nothing to search with", () => {
    expect(classifyContextSearchCall({ brief: "find the telegram skill" })).toEqual({
      mode: "error",
      message: [
        "context_search: error | a ranked search needs `query` or `keywords` to search with; `brief` only ranks what they find.",
        RANKED_CALL_SHAPE,
      ].join("\n"),
    });
    expect(classifyContextSearchCall({ brief: 42, query: "q" }).mode).toBe("error");
  });

  it("a call with nothing to search with lists the sources, as a bare call always did", () => {
    expect(classifyContextSearchCall({})).toEqual({ mode: "sources" });
    expect(classifyContextSearchCall({ raw: true })).toEqual({ mode: "sources" });
    expect(classifyContextSearchCall({ query2: "only an angle" })).toEqual({ mode: "sources" });
  });
});

describe("the tool definition", () => {
  const properties = tool.parameters.properties as Record<string, { description?: string; enum?: string[] }>;

  it("says the read action is for via read rows (#868)", () => {
    expect(properties.action.description).toContain("read opens a via read row's file");
  });

  it("says to load a named skill or tool rather than search for it, and to open a row that answers rather than search again", async () => {
    // A turn on mai searched six times for one question, twice for a skill its
    // own preferences note named.
    // Reworded on 2026-11-07 with the hydrated search, whose result is the
    // context itself: the rules stay, in fewer words.
    // Reworded again on 2026-11-08 (Frank: say what it is for, carefully keep the rules).
    const load = "If you can already name a skill or tool, load it directly with skills_load or tools_load.";
    const once = "Work from the result and search again for a different subject.";
    expect(tool.description).toContain(load);
    expect(tool.description).toContain(once);
    const { readFileSync } = await import("node:fs");
    // The loop's sentence moved word for word from the base prompt (nano-loop)
    // to the searchable `context-search-basics` skill on 2026-11-07, when the
    // hydrated search's description took over teaching the call.
    const read = (rel: string) => readFileSync(new URL(`../../assets/${rel}/SKILL.md`, import.meta.url), "utf8");
    const nanoLoop = read("skill-data/nano-loop");
    const basics = read("skills/context-search-basics");
    expect(nanoLoop).not.toContain("If you know a skill's or tool's name");
    expect(basics).toContain(
      "If you know a skill's or tool's name, load it with `skills_load` or `tools_load`; never search for it. When a row answers the question, open it; search again only for a different subject or when nothing relevant was shown.",
    );
  });

  it("tells a brief to state facts, lead with the kind needed most, say what to leave out, and carry no contact details", () => {
    const brief = properties.brief.description!;
    expect(brief).toContain("facts");
    expect(brief).toContain("not guesses");
    expect(brief).toContain("most important first");
    expect(brief).toContain("leave out");
    expect(brief).toContain("No contact details");
  });

  it("marks each raw-only parameter as raw only, and `limit` as taken by both (2026-09-29)", () => {
    for (const name of ["timeout", "types", "verbose", "detail", "relaxed"]) {
      expect(properties[name]?.description, name).toMatch(/ \(raw only\)\.$/);
    }
    expect(properties.limit.description).toBe(
      "Result cap. Ranked: the rows shown, never more than 10. Raw: top-level results, a chat counting as one.",
    );
    // One number, two places: the list's own cap and the sentence the model reads.
    expect(properties.limit.description).toContain(`never more than ${MAX_SHOWN}`);
    expect(properties.limit.description).not.toContain("raw only");
    // Each parameter now says it is raw-only; `raw` no longer repeats the list.
    expect(properties.raw.description).not.toContain("limit");
  });

  it("says raw is a second step, never a hedge run beside a ranked search (2026-09-29)", () => {
    // On mai an agent ran a ranked and a raw search in parallel for one
    // question and read the two as one answer.
    expect(tool.description).toContain("Do not run `raw: true` alongside a ranked search.");
  });

  it("offers the read action with its three parameters, and a ranked search ignores them", () => {
    expect(properties.action.enum).toContain("read");
    for (const name of ["source", "path", "lines"]) {
      expect(properties[name]?.description, name).toMatch(/^read: /);
    }
    expect(classifyContextSearchCall({ brief: "b", query: "q", path: "a.md" })).toMatchObject({
      mode: "ranked",
      ignored: ["path"],
    });
  });
});

describe("raw: true with a brief", () => {
  it("says the brief is ignored, and changes nothing else", async () => {
    vi.spyOn(performance, "now").mockReturnValue(1000);
    fakeDeps();
    const withBrief = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      raw: true,
    });
    const without = await search({ query: "set up telegram voice notes", raw: true });
    expect(withBrief).toBe(`${RAW_BRIEF_NOTE}\n${without}`);
    expect(RAW_BRIEF_NOTE).toBe("raw: true ignores the brief; drop raw to rank against it.");
    expect(without.startsWith("context_search: ")).toBe(true);
  });
});

describe("the ranked fan-out", () => {
  it("searches every source, agents and Forge templates included, each up to its own cap", () => {
    const profile = rankedFanOutProfile();
    expect(profile.limits).toEqual({
      fts5: 15,
      skills: 10,
      tools: 10,
      flows: 5,
      triggers: 5,
      fold: 15,
      forge_templates: 5,
      agents: 5,
    });
    expect(profile.skillsCeiling).toBe(10);
    expect(profile.foldCeilings).toEqual({ rawFetch: 15, hardCeiling: 15 });
    expect(profile.verbose).toBe(false);
    expect(profile.relaxed).toBe(false);
  });

  it("takes providers as switches and caps, never above a source's own cap", () => {
    expect(
      rankedFanOutProfile({
        fold: 0,
        skills: 3,
        tools: 99,
        agents: Number.NaN,
        fts5: 2.7,
        forge_templates: 20,
      }).limits,
    ).toMatchObject({
      fold: 0,
      skills: 3,
      tools: 10,
      agents: 5,
      fts5: 2,
      forge_templates: 5,
    });
  });

  it("raises only the skills limit and ceiling when a caller passes a higher skillsCap, still honouring a lower provider cap", () => {
    const wider = rankedFanOutProfile(undefined, 30);
    expect(wider.limits.skills).toBe(30);
    expect(wider.skillsCeiling).toBe(30);
    expect(wider.limits.tools).toBe(10);
    expect(rankedFanOutProfile({ skills: 5 }, 30).limits.skills).toBe(5);
    expect(rankedFanOutProfile({ skills: 0 }, 30).limits.skills).toBe(0);
  });
});

describe("management actions are untouched by search validation", () => {
  it("run as before, whatever search parameters ride along", async () => {
    fakeDeps();
    expect(await search({ action: "sources", brief: "b", limit: 3 })).toBe("SOURCES LISTING");
    expect(await search({ action: "sync", query: "old shape" })).toBe("SYNCED");
    expect(await search({ action: "set_defaults", sourceIds: ["fold:a"] })).toBe("SET fold:a");
    expect(await search({ action: "add_defaults", sourceIds: ["fold:b"], verbose: true })).toBe("ADD fold:b");
    expect(await search({ action: "remove_defaults", sourceIds: ["fold:c"] })).toBe("REMOVE fold:c");
    expect(await search({})).toBe("SOURCES LISTING");
  });

  it("treats explicit action:'search' identically to omitting action", async () => {
    fakeDeps();
    const omitted = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
    });
    fakeDeps();
    const explicit = await search({
      action: "search",
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
    });
    expect(explicit).toBe(omitted);
    expect(explicit).not.toContain("not a search parameter");
  });

  it("the old shape through the tool is the error, and nothing is searched", async () => {
    fakeDeps();
    const out = await search({ query: "telegram voice", keywords: "telegram" });
    expect(out.startsWith("context_search: error | a search needs a `brief`")).toBe(true);
    expect(stubs.querySearchIndex).not.toHaveBeenCalled();
  });
});

describe("a ranked search", () => {
  it("renders one list, best first, with the identifier the next call takes", async () => {
    const { recorded } = fakeDeps();
    const out = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
    });
    expect(out).toBe(
      [
        "Ranked by jev-1.13.0: 9 of 14 shown.",
        "Each number is the ranker's estimate that you need the item for your brief.",
        "Work down the list and stop when you have what you need.",
        "Labels are shortened; open an item for its full text.",
        "",
        // The query says "voice notes": it names the skill of that name (#868),
        // and a named item comes first.
        "0.52  skill, exact name       voice-notes                   Transcribe inbound voice notes.",
        "0.94  skill                   telegram-connect              Connect a Telegram bot so the agent can send and receive messages.",
        "0.93  file, via read          fold:player-one planning/models/remote.md:1-112  player-one/player-one@main · planning/models/remote.md:1-112: The model catalogue is hosted remotely as signed JSON.",
        "0.77  file                    /data/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677  Telegram channel start-up",
        '0.72  chat                    chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10@a-3  [agent main · operator] "Telegram setup" (26 Jul 2026): "can we setup telegram so voice notes get transcribed"',
        "0.71  tool, needs tools_load  telegram_send                 Send a message through the Telegram bot.",
        "0.66  memory                  /data/memory/team-notes/decisions/telegram.md:1-30  Telegram decision [memory space team-notes, shared]",
        "0.60  tool                    transcribe                    Turn an audio file into text.",
        "0.55  job                     job:job-17                    Telegram onboarding [active]",
        "",
        // Every source searched, with the rows shown from it (operator ruling);
        // the one that failed is on the next line and nowhere else.
        // telegram-connect came from full text, the catalogue and Fold at once.
        "Searched: fold:player-one-docs 2, fold:player-one 1, fold:team-notes 1, full-text 3, catalogues 4.",
        "",
        "Not searched: [fold:broken] error: Fold API POST /projects/project-broken/search failed (500)",
        "",
        "Unranked full list: the same call with raw: true.",
      ].join("\n"),
    );

    // Raw mode's "Fold hits are index summaries" line stays out of ranked
    // output: the rows are pointers the agent opens anyway.
    expect(out).not.toContain("index summaries");

    // The ranker saw the brief and nothing else. Each thing once: the skill
    // found by the catalogue, the index and as its SKILL.md in Fold is the
    // catalogue's row; the file Fold and the index both hold is Fold's row
    // (#b); the agent the registry and the index both found is the
    // registry's. A job carries its matched text, not its title alone (#a).
    // Round-robin across sources, each in its own order.
    expect(recorded.brief).toBe(BRIEF);
    expect(recorded.keyed!.map(({ key, candidate }) => `${key} ${candidate.kind} ${candidate.id}`)).toEqual([
      "c01 file /data/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677",
      "c02 job job:job-17",
      "c03 tool telegram_send",
      "c04 skill telegram-connect",
      "c05 template support-desk",
      "c06 file fold:player-one planning/models/remote.md:1-112",
      "c07 chat chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10@a-3",
      "c08 toolset channels",
      "c09 skill voice-notes",
      "c10 agent support-bot",
      "c11 memory /data/memory/team-notes/decisions/telegram.md:1-30",
      "c12 tool transcribe",
      "c13 agent travel",
      "c14 file /data/workspaces/docs/notes/telegram.md:1-12",
    ]);
    expect(recorded.keyed!.find(({ candidate }) => candidate.kind === "job")?.candidate.text).toBe(
      "Telegram onboarding [active]: Walk the operator through BotFather and test a voice note.",
    );
    expect(
      recorded.keyed!.find(({ candidate }) => candidate.id === "/data/workspaces/docs/notes/telegram.md:1-12")
        ?.candidate.sources,
    ).toEqual(["fts5", "fold:player-one-docs"]);

    // Ranked caps reached the providers: 15 per source, Forge and agents on.
    expect(stubs.searchSkills.mock.calls[0]?.[1]).toBe(10);
    expect(stubs.searchTools.mock.calls[0]?.[1]).toBe(10);
    expect(stubs.searchForgeTemplates.mock.calls[0]?.[1]).toBe(5);
    // Forge matching stays strict: raw mode's primary-field gate, never relaxed.
    expect(stubs.searchForgeTemplates.mock.calls[0]?.[2]).toEqual({ relaxed: false });
    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).toMatchObject({ limit: 60 });

    // The runtime got the turn's context for the ranker's model and the
    // attached-tools check.
    expect(stubs.runtimeContexts).toEqual([
      {
        agentId: "main",
        workspaceDir: "/ws/agent",
        sessionKey: "agent:main:aa:ranked",
        agentDir: "/agents/main",
        modelProvider: "anthropic",
      },
    ]);

    // One drop-log line: every candidate by kind, id, source, probability
    // and shown flag, the unjudgeable ones named, and no candidate text.
    expect(recorded.logs).toEqual([
      {
        outcome: "ranked",
        ranker: "judgement",
        step: "judgement",
        provider: "typesafe",
        model: "jev-1.13.0",
        thresholds: {
          upper: 0.7,
          lower: 0.5,
          floor: 0.2,
          floorRows: 3,
        },
        latencyMs: 612,
        inputTokens: 8000,
        outputTokens: 40,
        candidates: [
          {
            kind: "skill",
            id: "voice-notes",
            source: "skills",
            probability: 0.52,
            shown: true,
            exact: true,
          },
          {
            kind: "skill",
            id: "telegram-connect",
            source: "skills",
            probability: 0.94,
            shown: true,
          },
          {
            kind: "file",
            id: "fold:player-one planning/models/remote.md:1-112",
            source: "fold:player-one",
            probability: 0.93,
            shown: true,
          },
          {
            kind: "file",
            id: "/data/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677",
            source: "fold:player-one-docs",
            probability: 0.77,
            shown: true,
          },
          {
            kind: "chat",
            id: "chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10@a-3",
            source: "fts5",
            probability: 0.72,
            shown: true,
          },
          {
            kind: "tool",
            id: "telegram_send",
            source: "tools",
            probability: 0.71,
            shown: true,
          },
          {
            kind: "memory",
            id: "/data/memory/team-notes/decisions/telegram.md:1-30",
            source: "fold:team-notes",
            probability: 0.66,
            shown: true,
          },
          {
            kind: "tool",
            id: "transcribe",
            source: "tools",
            probability: 0.6,
            shown: true,
          },
          {
            kind: "job",
            id: "job:job-17",
            source: "fts5",
            probability: 0.55,
            shown: true,
          },
          {
            kind: "template",
            id: "support-desk",
            source: "forge_templates",
            probability: 0.1,
            shown: false,
          },
          {
            kind: "toolset",
            id: "channels",
            source: "tools",
            probability: 0.1,
            shown: false,
          },
          {
            kind: "agent",
            id: "support-bot",
            source: "agents",
            probability: 0.1,
            shown: false,
          },
          {
            kind: "file",
            id: "/data/workspaces/docs/notes/telegram.md:1-12",
            source: "fold:player-one-docs",
            probability: 0.1,
            shown: false,
          },
          {
            kind: "agent",
            id: "travel",
            source: "agents",
            probability: 0.05,
            shown: false,
          },
          {
            kind: "file",
            id: "ws:ws-1 archive/telegram-old.md",
            source: "fts5",
            shown: false,
            dropped: "unjudgeable",
          },
          {
            kind: "chat",
            id: "chat:main/aa/0a0a0a0a-1111-2222-3333-444444444444",
            source: "fts5",
            shown: false,
            dropped: "unjudgeable",
          },
        ],
      },
    ]);
  });

  it("maps a Fold root under the workspace prefix to the host path, and leaves a repository to the read action", async () => {
    vi.stubEnv("FOLD_WORKSPACE_PREFIX", "/data/workspaces");
    vi.stubEnv("WORKSPACE_BASE_PATH", "/home/node/.1p/workspaces");
    const { recorded } = fakeDeps({
      workspaces: async (ids) =>
        new Map(
          ids
            .filter((id) => id === "ws-1")
            .map((id) => [id, { root: "/home/node/.1p/workspaces/docs", header: ["Team space"] }]),
        ),
    });
    const out = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
    });
    const ids = recorded.keyed!.map(({ candidate }) => candidate.id);
    expect(ids).toContain("/home/node/.1p/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677");
    // The full-text copy of the same file merged into Fold's row on the host path.
    expect(ids).toContain("/home/node/.1p/workspaces/docs/notes/telegram.md:1-12");
    expect(ids.filter((id) => id.includes("notes/telegram.md"))).toHaveLength(1);
    expect(ids).toContain("fold:player-one planning/models/remote.md:1-112");
    expect(ids.some((id) => id.includes("/data/workspaces/") || id.includes("/data/repos/"))).toBe(false);
    expect(out).toContain("file, via read          fold:player-one planning/models/remote.md:1-112");
  });

  it("says ranking failed and returns nothing ranked when the ranker fails (decision 13)", async () => {
    const { recorded } = fakeDeps({
      runRanker: async () => ({
        ok: false,
        reason: "the ranker did not answer within 3 s",
        latencyMs: 3001,
      }),
    });
    const out = await search({ brief: BRIEF, query: "set up telegram voice notes" });
    expect(out).toBe(
      [
        "context_search: ranking failed (the ranker did not answer within 3 s). Nothing ranked.",
        "To search without ranking: the same call with raw: true.",
      ].join("\n"),
    );
    expect(recorded.logs).toHaveLength(1);
    expect(recorded.logs[0]).toMatchObject({
      outcome: "failed",
      reason: "the ranker did not answer within 3 s",
      ranker: "judgement",
      latencyMs: 3001,
    });
    expect(recorded.logs[0].candidates.every((c) => c.shown === false && c.probability === undefined)).toBe(true);
  });

  it("says so when no ranker is available", async () => {
    const { recorded } = fakeDeps({ chooseRanker: () => null });
    expect(await search({ brief: BRIEF, keywords: "telegram" })).toBe(
      [
        `context_search: ranking failed (${NO_RANKER_REASON}). Nothing ranked.`,
        "To search without ranking: the same call with raw: true.",
      ].join("\n"),
    );
    expect(recorded.logs[0]).toMatchObject({ outcome: "failed", reason: NO_RANKER_REASON });
  });

  it("names why when the deps know more than that nothing is connected", async () => {
    const reason =
      "the account this agent runs on (player-one-fixture-l7-trial) has terms that don't allow background use, so search ranking has no model. Add a routing rule for search ranking to choose one";
    const { recorded } = fakeDeps({ chooseRanker: () => null, noRankerReason: () => reason });
    expect(await search({ brief: BRIEF, keywords: "telegram" })).toBe(
      [
        `context_search: ranking failed (${reason}). Nothing ranked.`,
        "To search without ranking: the same call with raw: true.",
      ].join("\n"),
    );
    expect(recorded.logs[0]).toMatchObject({ outcome: "failed", reason });
  });

  it("still says Nothing ranked with a plain-words cause when every ranker fails on credits (D-594d31b8a648)", async () => {
    fakeDeps({
      runRanker: async () => ({
        ok: false,
        reason: "the decision model's account is out of credits",
        latencyMs: 310,
      }),
    });
    const out = await search({ brief: BRIEF, query: "set up telegram voice notes" });
    expect(out).toBe(
      [
        "context_search: ranking failed (the decision model's account is out of credits). Nothing ranked.",
        "To search without ranking: the same call with raw: true.",
      ].join("\n"),
    );
    expect(out).not.toContain("telegram-connect");
  });

  it("honours a chat-ranker failover empty JSON answer without misreading it as unanswered", async () => {
    const { recorded } = fakeDeps({
      runRanker: async () => ({
        ok: true,
        kind: "chat",
        step: "fast",
        provider: "anthropic",
        model: "claude-haiku",
        scores: new Map(),
        latencyMs: 900,
      }),
    });
    const out = await search({ brief: BRIEF, query: "unrelated topic" });
    expect(out).toContain("Ranked by claude-haiku: 0 of ");
    expect(out).toContain("None of them scored high enough to show.");
    expect(out).not.toContain("ranking failed");
    expect(recorded.logs[0]).toMatchObject({
      outcome: "ranked",
      ranker: "chat",
      step: "fast",
      provider: "anthropic",
      model: "claude-haiku",
    });
  });

  it("chat ranker: shows what it listed, and logs what it left out as below 0.3", async () => {
    const { recorded } = fakeDeps({
      chooseRanker: () => ({
        kind: "chat",
        provider: "anthropic",
        model: "claude-haiku",
        step: "fast",
      }),
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(
          keyed.filter(({ candidate }) => candidate.id === "telegram-connect").map(({ key }) => [key, 0.95]),
        ),
        model: "claude-haiku",
        latencyMs: 4800,
      }),
    });
    const out = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
    });
    // The query names the voice-notes skill (#868), which the sparse answer
    // left out: shown all the same, as under the floor.
    expect(out.split("\n").filter((line) => /^(\d\.\d\d|<0\.3) {2}/.test(line))).toEqual([
      "<0.3  skill, exact name  voice-notes                   Transcribe inbound voice notes.",
      "0.95  skill              telegram-connect              Connect a Telegram bot so the agent can send and receive messages.",
    ]);
    expect(out).toContain("Ranked by claude-haiku: 2 of 14 shown.");
    const log = recorded.logs[0];
    expect(log).toMatchObject({ outcome: "ranked", ranker: "chat", step: "fast" });
    expect(log.candidates.filter((c) => c.below === 0.3)).toHaveLength(13);
    expect(log.candidates.filter((c) => c.probability === null)).toHaveLength(13);
    expect(log.candidates.some((c) => c.dropped === "unanswered")).toBe(false);
  });

  it("chat ranker: the empty answer means nothing is needed, and is not a failure", async () => {
    const { recorded } = fakeDeps({
      chooseRanker: () => ({
        kind: "chat",
        provider: "anthropic",
        model: "claude-haiku",
        step: "fast",
      }),
      runRanker: async () => ({
        ok: true,
        scores: new Map(),
        model: "claude-haiku",
        latencyMs: 2100,
      }),
    });
    expect(await search({ brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } })).toBe(
      [
        "Ranked by claude-haiku: 0 of 11 shown.",
        "None of them scored high enough to show.",
        "",
        "Searched: full-text 0 kept (5 candidates), catalogues 0 kept (8 candidates).",
        "",
        "Unranked full list: the same call with raw: true.",
      ].join("\n"),
    );
    expect(recorded.logs[0]).toMatchObject({ outcome: "ranked", ranker: "chat" });
  });

  it("reads full-text files without the indexer's header, and drops a Memory Space's scaffold (#841)", async () => {
    const memorySpaceRoots = vi.fn(() => ["/data/workspaces/docs/brain"]);
    const { recorded } = fakeDeps({ memorySpaceRoots });
    stubs.querySearchIndex.mockImplementation(async (params: { q: string }) => ({
      hits: [
        ...ftsHits(),
        {
          type: "workspace_file",
          workspace_id: "ws-1",
          workspace_path: "brain/SUMMARY.md",
          title: "SUMMARY.md",
          _formatted: {
            body: "brain/SUMMARY.md\nTeam space\nteam-space\n\nThe <mark>telegram</mark> summary.",
          },
        },
        {
          type: "workspace_file",
          workspace_id: "ws-1",
          workspace_path: "brain/pricing.md",
          title: "pricing.md",
          // Opens inside the header: the workspace's lines come from the runtime.
          _formatted: {
            body: "...space\nteam-<mark>space</mark>\n\nThe <mark>telegram</mark> price list.",
          },
        },
      ],
      query: params.q,
      processingTimeMs: 1,
    }));
    await search({ brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } });
    const sent = recorded.keyed!.map(({ candidate }) => candidate);
    expect(sent.find((c) => c.id === "/data/workspaces/docs/brain/pricing.md")).toMatchObject({
      label: "The telegram price list.",
      text: "brain/pricing.md: The telegram price list.",
    });
    expect(sent.some((c) => c.id.endsWith("SUMMARY.md"))).toBe(false);
    expect(recorded.logs[0]?.candidates).toContainEqual({
      kind: "file",
      id: "/data/workspaces/docs/brain/SUMMARY.md",
      source: "fts5",
      shown: false,
      dropped: "unjudgeable",
    });
    expect(memorySpaceRoots).toHaveBeenCalledTimes(1);
  });

  it("shows the planted file a lookup asks for, though the ranker scored it under the threshold (#855)", async () => {
    // The shakedown: Jev put the planted file first at 0.37 and the rest at
    // 0.25 and below, and the 0.5 threshold hid it.
    const phrase = "quartz meadow ferries drift softly";
    const planted = "/data/workspaces/docs/testing/phrase.md";
    stubs.querySearchIndex.mockImplementation(async (params: { q: string }) => ({
      hits: [
        ...ftsHits(),
        {
          type: "workspace_file",
          workspace_id: "ws-1",
          workspace_path: "testing/phrase.md",
          title: "phrase.md",
          _formatted: {
            body: "testing/phrase.md\nTeam space\nteam-space\n\nThe planted line: <mark>quartz</mark> <mark>meadow</mark> <mark>ferries</mark> <mark>drift</mark> <mark>softly</mark>.",
          },
        },
      ],
      query: params.q,
      processingTimeMs: 1,
    }));
    const { recorded } = fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(
          keyed.map(({ key, candidate }, index) => [
            key,
            candidate.id === planted ? 0.37 : Math.max(0.25 - index / 100, 0),
          ]),
        ),
        model: "jev-1.13.0",
        latencyMs: 600,
      }),
    });
    const out = await search({
      brief: `Find the Testing workspace file containing the exact phrase "${phrase}" and return that file`,
      query: phrase,
    });
    const rows = out.split("\n").filter((line) => /^\d\.\d\d {2}/.test(line));
    expect(rows).toEqual([
      `0.37  file, exact phrase  ${planted}  The planted line: quartz meadow ferries drift softly.`,
    ]);
    expect(recorded.logs[0]?.candidates).toContainEqual({
      kind: "file",
      id: planted,
      source: "fts5",
      probability: 0.37,
      shown: true,
      exact: true,
    });
  });

  it("chat ranker: shows an exact match its sparse answer left out, as under its floor (#855)", async () => {
    const phrase = "quartz meadow ferries drift softly";
    const planted = "/data/workspaces/docs/testing/phrase.md";
    stubs.querySearchIndex.mockImplementation(async (params: { q: string }) => ({
      hits: [
        ...ftsHits(),
        {
          type: "workspace_file",
          workspace_id: "ws-1",
          workspace_path: "testing/phrase.md",
          title: "phrase.md",
          _formatted: {
            body: "testing/phrase.md\nTeam space\nteam-space\n\nThe planted line: <mark>quartz</mark> <mark>meadow</mark> <mark>ferries</mark> <mark>drift</mark> <mark>softly</mark>.",
          },
        },
      ],
      query: params.q,
      processingTimeMs: 1,
    }));
    const { recorded } = fakeDeps({
      chooseRanker: () => ({
        kind: "chat",
        provider: "anthropic",
        model: "claude-haiku",
        step: "fast",
      }),
      // Sparse: one candidate listed, the planted file left out.
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(
          keyed.filter(({ candidate }) => candidate.id === "telegram-connect").map(({ key }) => [key, 0.8]),
        ),
        model: "claude-haiku",
        latencyMs: 3000,
      }),
    });
    const out = await search({
      brief: `Find the Testing workspace file containing the exact phrase "${phrase}" and return that file`,
      query: phrase,
    });
    expect(out.split("\n").filter((line) => /^(\d\.\d\d|<0\.3) {2}/.test(line))).toEqual([
      "0.80  skill               telegram-connect              Connect a Telegram bot so the agent can send and receive messages.",
      `<0.3  file, exact phrase  ${planted}  The planted line: quartz meadow ferries drift softly.`,
    ]);
    expect(recorded.logs[0]?.candidates).toContainEqual({
      kind: "file",
      id: planted,
      source: "fts5",
      probability: null,
      below: 0.3,
      shown: true,
      exact: true,
    });
  });

  it("shows the best three under the threshold, and says so, when nothing clears it (#855)", async () => {
    let sentIds: string[] = [];
    fakeDeps({
      runRanker: async (_choice, _brief, keyed) => {
        sentIds = keyed.map(({ candidate }) => candidate.id);
        return {
          ok: true,
          scores: new Map(keyed.map(({ key }, index) => [key, [0.45, 0.4, 0.3, 0.25][index] ?? 0.1])),
          model: "jev-1.13.0",
          latencyMs: 600,
        };
      },
    });
    const out = await search({ brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } });
    expect(out).toContain("Ranked by jev-1.13.0: 3 of 11 shown.");
    expect(out).toContain("None of them cleared the ranker's threshold of 0.5; these are the best below it.");
    expect(
      out
        .split("\n")
        .filter((line) => /^\d\.\d\d {2}/.test(line))
        .map((line) => line.slice(0, 4)),
    ).toEqual(["0.45", "0.40", "0.30"]);
    // The best of them heads the list.
    expect(out).toContain(sentIds[0]);
  });

  it("still shows nothing when every score is under the floor of 0.2 (#855)", async () => {
    fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(keyed.map(({ key }) => [key, 0.19])),
        model: "jev-1.13.0",
        latencyMs: 600,
      }),
    });
    expect(await search({ brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } })).toBe(
      [
        "Ranked by jev-1.13.0: 0 of 11 shown.",
        "None of them scored high enough to show.",
        "",
        "Searched: full-text 0 kept (5 candidates), catalogues 0 kept (8 candidates).",
        "",
        "Unranked full list: the same call with raw: true.",
      ].join("\n"),
    );
  });

  it("shows a skill the brief names, though the ranker scored it under the threshold (#868)", async () => {
    // The chat that prompted it: the agent searched twice for its
    // writing-style skill, retrieval found it, and Jev scored it 0.29.
    const skill = (name: string, description: string) => ({
      name,
      description,
      tags: [],
      tier: "deferred",
      path: `/skills/${name}/SKILL.md`,
    });
    stubs.searchSkills.mockResolvedValue([
      skill("writing-style", "Write clearly and directly for the operator."),
      skill("british-writing-style", "British English spelling and punctuation."),
      skill("american-writing-style", "American English spelling and punctuation."),
    ]);
    const scores: Record<string, number> = {
      "writing-style": 0.29,
      "british-writing-style": 0.25,
      "american-writing-style": 0.41,
    };
    const { recorded } = fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(keyed.map(({ key, candidate }) => [key, scores[candidate.id] ?? 0.1])),
        model: "jev-1.13.0",
        latencyMs: 600,
      }),
    });
    const out = await search({
      brief:
        "Find the writing-style skill used for clear, direct explanations to Frank. Need it before composing a substantial answer.",
      keywords: "writing style voice",
      providers: { fold: 0 },
    });
    expect(out.split("\n").filter((line) => /^\d\.\d\d {2}/.test(line))).toEqual([
      "0.29  skill, exact name  writing-style                 Write clearly and directly for the operator.",
    ]);
    expect(recorded.logs[0]?.candidates).toContainEqual({
      kind: "skill",
      id: "writing-style",
      source: "skills",
      probability: 0.29,
      shown: true,
      exact: true,
    });
  });

  it("marks the skill keywords name, first, and forces no note that only says the same two words (#868)", async () => {
    // Live: keywords "writing-style" marked 9 of 10 rows exact phrase, and the
    // named skill came ninth.
    stubs.searchSkills.mockResolvedValue([
      {
        name: "writing-style",
        description: "Write clearly and directly for the operator.",
        tags: [],
        tier: "deferred",
        path: "/skills/writing-style/SKILL.md",
      },
    ]);
    stubs.querySearchIndex.mockImplementation(async (params: { q: string }) => ({
      hits: [
        ...ftsHits(),
        {
          type: "workspace_file",
          workspace_id: "ws-1",
          workspace_path: "notes/style.md",
          title: "style.md",
          _formatted: {
            body: "notes/style.md\nTeam space\n\nOur <mark>writing</mark> <mark>style</mark> is plain.",
          },
        },
      ],
      query: params.q,
      processingTimeMs: 1,
    }));
    fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(
          keyed.map(({ key, candidate }) => [
            key,
            candidate.id === "writing-style" ? 0.45 : candidate.id.endsWith("style.md") ? 0.3 : 0.1,
          ]),
        ),
        model: "jev-1.13.0",
        latencyMs: 600,
      }),
    });
    const out = await search({
      brief: "Find the writing style skill.",
      keywords: "writing-style",
      providers: { fold: 0 },
    });
    expect(out.split("\n").filter((line) => /^\d\.\d\d {2}/.test(line))).toEqual([
      "0.45  skill, exact name  writing-style                 Write clearly and directly for the operator.",
    ]);
    expect(out).not.toContain("exact phrase");
  });

  it("does not force a skill the brief names when keywords and query do not (#868)", async () => {
    // The brief is free prose: a common two-word skill name there would force
    // rows in as noise. The ranker still reads it.
    stubs.searchSkills.mockResolvedValue([
      {
        name: "writing-style",
        description: "Write clearly and directly for the operator.",
        tags: [],
        tier: "deferred",
        path: "/skills/writing-style/SKILL.md",
      },
    ]);
    const { recorded } = fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(keyed.map(({ key, candidate }) => [key, candidate.id === "writing-style" ? 0.15 : 0.1])),
        model: "jev-1.13.0",
        latencyMs: 600,
      }),
    });
    const out = await search({
      brief: "Find the writing-style skill used for clear, direct explanations to Frank.",
      keywords: "clear direct voice",
      providers: { fold: 0 },
    });
    expect(out).toContain("None of them scored high enough to show.");
    expect(out).not.toContain("exact name");
    expect(recorded.logs[0]?.candidates.find((c) => c.id === "writing-style")).not.toHaveProperty("exact");
  });

  describe("the Searched line (operator ruling)", () => {
    it("names every source searched, one that showed nothing included, and never one that was not", async () => {
      fakeDeps({
        runRanker: async (_choice, _brief, keyed) => ({
          ok: true,
          scores: new Map(
            keyed.map(({ key, candidate }) => [
              key,
              candidate.source === "fold:team-notes" ? 0.1 : (SCORES[candidate.id] ?? 0.1),
            ]),
          ),
          model: "jev-1.13.0",
          latencyMs: 612,
        }),
      });
      const out = await search({
        brief: BRIEF,
        query: "set up telegram voice notes",
        keywords: "telegram voice",
      });
      const searched = out.split("\n").find((line) => line.startsWith("Searched:"));
      expect(searched).toBe(
        "Searched: fold:player-one-docs 2, fold:player-one 1, fold:team-notes 0 kept (1 candidate), full-text 3, catalogues 4.",
      );
      expect(searched).not.toContain("fold:broken");
      expect(out).toContain("Not searched: [fold:broken] error:");
    });

    it("is on every result, however many times the session has searched", async () => {
      fakeDeps({ explanations: () => new Set() });
      const out = await search({
        brief: BRIEF,
        keywords: "telegram voice",
        providers: { fold: 0 },
      });
      expect(out.split("\n").some((line) => line.startsWith("Searched: full-text "))).toBe(true);
    });

    it("lists only the Fold sources with hits past eight, distinguishing dropped candidates from empty sources", () => {
      const fold = Array.from({ length: 11 }, (_, index) => ({
        id: `fold:s${index}`,
        shown: index === 2 ? 3 : index === 7 ? 1 : 0,
        candidates: index === 0 ? 4 : index === 1 ? 2 : 0,
      }));
      expect(searchedNote({ fold, fullText: 2, catalogues: 0, cataloguesCandidates: 0 })).toBe(
        "Searched: fold:s2 3, fold:s7 1, and 2 with 0 kept (6 candidates), 7 with 0 candidates, full-text 2, catalogues 0 candidates.",
      );
      expect(searchedNote({ fold: fold.slice(0, 3), catalogues: 1 })).toBe(
        "Searched: fold:s0 0 kept (4 candidates), fold:s1 0 kept (2 candidates), fold:s2 3, catalogues 1.",
      );
      expect(searchedNote({ fold: [] })).toBeNull();
    });

    it("names the one project full text read chats in, and is unchanged when it was not limited to one", () => {
      const fold = [{ id: "fold:docs", shown: 1 }];
      expect(searchedNote({ fold, fullText: 0, chatsProject: "Default Project", catalogues: 2 })).toBe(
        "Searched: fold:docs 1, full-text 0 candidates (chats: Default Project only), catalogues 2.",
      );
      expect(
        searchedNote({
          fold,
          fullText: 0,
          fullTextCandidates: 3,
          chatsProject: "Default Project",
          catalogues: 2,
        }),
      ).toBe("Searched: fold:docs 1, full-text 0 kept (3 candidates; chats: Default Project only), catalogues 2.");
      expect(searchedNote({ fold, fullText: 0, catalogues: 2 })).toBe(
        "Searched: fold:docs 1, full-text 0 candidates, catalogues 2.",
      );
      // Full text did not run, so there is no chat scope to name.
      expect(searchedNote({ fold, chatsProject: "Default Project", catalogues: 2 })).toBe(
        "Searched: fold:docs 1, catalogues 2.",
      );
    });

    it("names the chat scope only when full text answered", () => {
      const fan = (extra: Partial<FanOutRan>) =>
        ({
          strandRan: new Set(["fts5", "skills"]),
          rejectedLabels: [],
          foldSources: [],
          sourceRefs: new Map(),
          ...extra,
        }) as unknown as FanOutRan;
      expect(searchedNoteOf(fan({ chatsProject: "Generation One" }), [])).toBe(
        "Searched: full-text 0 candidates (chats: Generation One only), catalogues 0 candidates.",
      );
      // Full text failed: it is on the Not searched line, with no scope here.
      expect(searchedNoteOf(fan({ chatsProject: "Generation One", rejectedLabels: ["fts5"] }), [])).toBe(
        "Searched: catalogues 0 candidates.",
      );
      expect(searchedNoteOf(fan({}), [])).toBe("Searched: full-text 0 candidates, catalogues 0 candidates.");
    });
  });

  it("names the sources a keywords-only search skipped on one line, with the reason once", async () => {
    fakeDeps();
    const out = await search({ brief: BRIEF, keywords: "telegram voice" });
    const note = out.split("\n").find((line) => line.startsWith("Not searched:"));
    expect(note).toBe(
      "Not searched: fold:player-one-docs, fold:player-one, fold:team-notes, fold:broken (no natural-language query -- semantic sources need `query`)",
    );
  });

  describe("said once per session (operator ruling)", () => {
    const EXPLANATION = [
      "Each number is the ranker's estimate that you need the item for your brief.",
      "Work down the list and stop when you have what you need.",
      "Labels are shortened; open an item for its full text.",
    ];
    const FALLBACK = "Unranked full list: the same call with raw: true.";
    let compactions = 0;
    const session = () => fakeDeps({ explanations: (keys) => takeExplanations("chat-1", () => compactions, keys) });
    const call = { brief: BRIEF, query: "set up telegram voice notes", keywords: "telegram voice" };

    beforeEach(() => {
      compactions = 0;
      resetExplanationsForTests();
    });

    it("explains the first result in full and gives the next one line and the list", async () => {
      session();
      const first = await search(call);
      expect(first.split("\n")[0]).toBe("Ranked by jev-1.13.0: 9 of 14 shown.");
      for (const line of [...EXPLANATION, FALLBACK]) {
        expect(first).toContain(line);
      }
      const second = await search(call);
      expect(second.split("\n")[0]).toBe("Ranked by jev-1.13.0: 9 of 14 shown.");
      for (const line of [...EXPLANATION, FALLBACK]) {
        expect(second).not.toContain(line);
      }
      // What belongs to this result stays on every result.
      expect(second).toContain("Not searched: [fold:broken] error:");
      expect(second.split("\n").filter((line) => /^\d\.\d\d {2}/.test(line))).toHaveLength(9);
    });

    it("explains in full again after the session is compacted", async () => {
      session();
      await search(call);
      compactions = 1;
      const after = await search(call);
      for (const line of [...EXPLANATION, FALLBACK]) {
        expect(after).toContain(line);
      }
    });

    it("keeps the line that says the rows fell below the threshold", async () => {
      fakeDeps({
        explanations: (keys) => takeExplanations("chat-1", () => compactions, keys),
        runRanker: async (_choice, _brief, keyed) => ({
          ok: true,
          scores: new Map(keyed.map(({ key }, index) => [key, [0.45, 0.4, 0.3][index] ?? 0.1])),
          model: "jev-1.13.0",
          latencyMs: 600,
        }),
      });
      const plain = { brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } };
      await search(plain);
      const second = await search(plain);
      expect(second).toContain("None of them cleared the ranker's threshold of 0.5; these are the best below it.");
      expect(second).not.toContain(EXPLANATION[0]);
    });

    it("names each ignored parameter once", async () => {
      session();
      expect((await search({ ...call, timeout: 3000 })).split("\n")[0]).toBe(
        "`timeout` is raw-only; this ranked search ran without it.",
      );
      expect((await search({ ...call, timeout: 3000 })).split("\n")[0]).toBe("Ranked by jev-1.13.0: 9 of 14 shown.");
      expect((await search({ ...call, timeout: 3000, types: ["job"] })).split("\n")[0]).toBe(
        "`types` is raw-only; this ranked search ran without it.",
      );
    });
  });

  it("logs the chain entries that failed and the entry that answered (#841)", async () => {
    const attempts = [
      {
        provider: "ollama",
        model: "minimax-m3",
        level: "off",
        reason: "the ranker answered with nothing",
      },
    ];
    const { recorded } = fakeDeps({
      chooseRanker: () => ({
        kind: "chat",
        provider: "ollama",
        model: "minimax-m3",
        level: "off",
        step: "fast",
        next: [{ provider: "ollama", model: "glm-5.3", level: "low" }],
      }),
      runRanker: async () => ({
        ok: true,
        scores: new Map(),
        provider: "ollama",
        model: "glm-5.3",
        level: "low",
        latencyMs: 5200,
        attempts,
      }),
    });
    const out = await search({ brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } });
    expect(out).toContain("Ranked by glm-5.3: 0 of 11 shown.");
    expect(recorded.logs[0]).toMatchObject({
      outcome: "ranked",
      ranker: "chat",
      step: "fast",
      provider: "ollama",
      model: "glm-5.3",
      level: "low",
      attempts,
    });
    expect(recorded.logs[0]).not.toHaveProperty("next");
  });

  it("logs every entry tried when the chain fails (#841)", async () => {
    const attempts = [
      {
        provider: "ollama",
        model: "minimax-m3",
        level: "off",
        reason: "the ranker answered with nothing",
      },
    ];
    const { recorded } = fakeDeps({
      chooseRanker: () => ({
        kind: "chat",
        provider: "ollama",
        model: "minimax-m3",
        level: "off",
        step: "fast",
      }),
      runRanker: async () => ({
        ok: false,
        reason: "the ranker answered with nothing",
        latencyMs: 8000,
        attempts,
      }),
    });
    await search({ brief: BRIEF, keywords: "telegram voice", providers: { fold: 0 } });
    expect(recorded.logs[0]).toMatchObject({ outcome: "failed", level: "off", attempts });
  });

  it("treats an answer made only of invented keys as a failure", async () => {
    const { recorded } = fakeDeps({
      runRanker: async () => ({
        ok: true,
        scores: new Map([["c99", 0.9]]),
        model: "cheap-model",
        latencyMs: 900,
      }),
    });
    expect(await search({ brief: BRIEF, keywords: "telegram" })).toBe(
      [
        "context_search: ranking failed (the ranker's answer named none of the candidates). Nothing ranked.",
        "To search without ranking: the same call with raw: true.",
      ].join("\n"),
    );
    expect(recorded.logs[0]).toMatchObject({ outcome: "failed", invented: ["c99"] });
  });

  it("says there was nothing to rank, and does not call a ranker", async () => {
    const { recorded } = fakeDeps();
    stubs.querySearchIndex.mockResolvedValue({ hits: [], query: "x", processingTimeMs: 1 });
    stubs.searchSkills.mockResolvedValue([]);
    stubs.searchTools.mockReturnValue([]);
    stubs.searchToolsets.mockReturnValue([]);
    stubs.searchForgeTemplates.mockResolvedValue([]);
    stubs.getAllAgentProfiles.mockReturnValue([]);
    const out = await search({ brief: BRIEF, keywords: "zzz", providers: { fold: 0 } });
    expect(out).toBe(
      [
        "context_search: no candidates found, so nothing was ranked.",
        "",
        "Searched: full-text 0 candidates, catalogues 0 candidates.",
        "",
        "Unranked full list: the same call with raw: true.",
      ].join("\n"),
    );
    expect(recorded.keyed).toBeUndefined();
    expect(recorded.logs).toEqual([{ outcome: "empty", candidates: [] }]);
  });

  describe("a pinned source this chat cannot search (operator ruling)", () => {
    const NOTE =
      "Not searchable from this chat: fold:engram (backing Workspace is outside the current project). Searchable here: fold:player-one-docs, fold:player-one, fold:team-notes, fold:broken.";
    const foldProjectsAsked = () =>
      stubs.getClientForSource.mock.calls.map(
        (call) => (call[0] as { config: { projectId: string } }).config.projectId,
      );

    it("is ignored with a note, and the search runs on the chat's own sources", async () => {
      const { recorded } = fakeDeps();
      const out = await search({
        brief: BRIEF,
        query: "set up telegram voice notes",
        sources: ["fold:engram"],
      });
      expect(out.split("\n")[0]).toBe(NOTE);
      expect(out.split("\n")[1]).toMatch(/^Ranked by jev-1\.13\.0: \d+ of \d+ shown\.$/);
      expect(recorded.keyed!.map(({ candidate }) => candidate.source)).toContain("fold:team-notes");
      // Never widened: the unreachable source is never asked, and nothing of it shows.
      expect(foldProjectsAsked()).not.toContain("project-engram");
      expect(out).not.toContain("ngram secret");
    });

    it("leaves the reachable ones of a mixed list to be searched", async () => {
      const { recorded } = fakeDeps();
      const out = await search({
        brief: BRIEF,
        query: "set up telegram voice notes",
        sources: ["fold:engram", "fold:team-notes"],
      });
      expect(out.split("\n")[0]).toBe(NOTE);
      expect(foldProjectsAsked()).toEqual(["project-team-notes"]);
      const foldSources = new Set(
        recorded.keyed!.map(({ candidate }) => candidate.source).filter((source) => source.startsWith("fold:")),
      );
      expect([...foldSources]).toEqual(["fold:team-notes"]);
    });

    it("shares one line with the ignored-parameter note", async () => {
      fakeDeps();
      const out = await search({
        brief: BRIEF,
        query: "set up telegram voice notes",
        sources: ["fold:engram"],
        types: ["job"],
      });
      expect(out.split("\n")[0]).toBe(`\`types\` is raw-only; this ranked search ran without it. ${NOTE}`);
    });
  });

  it("refuses a pinned source list over the limit as raw mode does", async () => {
    fakeDeps();
    expect(
      await search({
        brief: BRIEF,
        query: "q",
        sources: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"],
      }),
    ).toBe("context_search: error | too many sources: 11 pinned, max 10 -- split into two searches or trim the list");
  });

  it("marks no tool when the attached set cannot be told", async () => {
    fakeDeps({ attachedToolNames: async () => null });
    const out = await search({
      brief: BRIEF,
      query: "set up telegram voice notes",
      keywords: "telegram voice",
    });
    expect(out).toContain("0.71  tool               telegram_send ");
    expect(out).not.toContain("needs tools_load");
  });
});

describe("`limit` in a ranked search (2026-09-29)", () => {
  const call = { brief: BRIEF, query: "set up telegram voice notes", keywords: "telegram voice" };
  const rowIds = (out: string) =>
    out
      .split("\n")
      .filter((line) => /^\d\.\d\d {2}/.test(line))
      .map((line) => line.split(/\s{2,}/)[2]);

  it("reads a limit the way raw mode does: a whole number, never below 0, and no cap unless it is a number", () => {
    expect(resultCap(3)).toBe(3);
    expect(resultCap(2.7)).toBe(2);
    expect(resultCap(0)).toBe(0);
    expect(resultCap(-2)).toBe(0);
    expect(resultCap(Number.NaN)).toBeUndefined();
    expect(resultCap(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(resultCap("3")).toBeUndefined();
    expect(resultCap(undefined)).toBeUndefined();
  });

  it("caps the rows shown after ranking, best first, and names nothing as ignored", async () => {
    const { recorded } = fakeDeps();
    const full = await search(call);
    const capped = await search({ ...call, limit: 3 });
    expect(capped.split("\n")[0]).toBe("Ranked by jev-1.13.0: 3 of 14 shown.");
    expect(rowIds(capped)).toEqual(rowIds(full).slice(0, 3));
    expect(rowIds(capped)).toEqual([
      "voice-notes",
      "telegram-connect",
      "fold:player-one planning/models/remote.md:1-112",
    ]);
    expect(capped).not.toContain("raw-only");
    // The ranker still read every candidate: the cap comes after ranking.
    expect(recorded.keyed).toHaveLength(14);
    // The drop log records three shown, and the rows the cap held back as not shown.
    const logged = recorded.logs.at(-1)?.candidates ?? [];
    expect(
      logged
        .filter((candidate) => candidate.shown)
        .map((candidate) => candidate.id)
        .toSorted(),
    ).toEqual(rowIds(capped).toSorted());
    expect(logged.filter((candidate) => !candidate.shown).map((candidate) => candidate.id)).toContain("job:job-17");
  });

  it("never widens the fan-out or the ten-row list: a limit over what clears is the same search", async () => {
    fakeDeps();
    // What the last search asked the skills catalogue and the full-text index for.
    const asked = () => ({
      skills: stubs.searchSkills.mock.calls.at(-1)?.[1],
      index: (stubs.querySearchIndex.mock.calls.at(-1)?.[0] as { limit?: number } | undefined)?.limit,
    });
    const full = await search(call);
    expect(asked()).toEqual({ skills: 10, index: 60 });
    const wide = await search({ ...call, limit: 50 });
    expect(wide).toBe(full);
    expect(wide.split("\n")[0]).toBe("Ranked by jev-1.13.0: 9 of 14 shown.");
    expect(asked()).toEqual({ skills: 10, index: 60 });
    await search({ ...call, limit: 3 });
    expect(asked()).toEqual({ skills: 10, index: 60 });
    expect(await search({ ...call, limit: MAX_SHOWN })).toBe(full);
  });

  it("shows no row for a limit under 1, as raw mode does, and says the limit is why", async () => {
    fakeDeps();
    for (const limit of [0, -2, 0.5]) {
      const out = await search({ ...call, limit });
      const lines = out.split("\n");
      expect(lines[0], String(limit)).toBe("Ranked by jev-1.13.0: 0 of 14 shown.");
      expect(lines[1], String(limit)).toBe(LIMIT_ZERO_LINE);
      expect(out).not.toContain("None of them scored high enough to show.");
      expect(rowIds(out)).toEqual([]);
    }
    expect(rowIds(await search({ ...call, limit: 2.7 }))).toHaveLength(2);
  });

  it("caps the best rows below the threshold too, and still says they are below it", async () => {
    fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(keyed.map(({ key }, index) => [key, [0.45, 0.4, 0.3, 0.25][index] ?? 0.1])),
        model: "jev-1.13.0",
        latencyMs: 600,
      }),
    });
    const out = await search({
      brief: BRIEF,
      keywords: "telegram voice",
      providers: { fold: 0 },
      limit: 2,
    });
    expect(out).toContain("Ranked by jev-1.13.0: 2 of 11 shown.");
    expect(out).toContain("None of them cleared the ranker's threshold of 0.5; these are the best below it.");
    expect(
      out
        .split("\n")
        .filter((line) => /^\d\.\d\d {2}/.test(line))
        .map((line) => line.slice(0, 4)),
    ).toEqual(["0.45", "0.40"]);
  });
});

describe("when a source times out during a ranked search (T-1c5286818262)", () => {
  const call = { brief: BRIEF, query: "set up telegram voice notes", keywords: "telegram voice" };

  it("drops only a timed-out Fold source and still ranks and returns the other sources' rows", async () => {
    const { recorded } = fakeDeps();
    const gateTimeout = Object.assign(new Error('timed out (3000ms after admission by gate "fold")'), {
      name: "GateTimeoutError",
    });
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        if (project === "project-team-notes") {
          throw gateTimeout;
        }
        return { results: foldAnswer(project) };
      },
    }));

    const out = await search(call);

    expect(out.split("\n")[0]).toBe("Ranked by jev-1.13.0: 8 of 13 shown.");
    expect(out).toContain("0.94  skill                   telegram-connect");
    expect(out).toContain("0.93  file, via read          fold:player-one planning/models/remote.md:1-112");
    expect(out).toContain(
      "0.77  file                    /data/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677",
    );
    expect(out).not.toContain("/data/memory/team-notes/decisions/telegram.md");
    expect(out).toContain("Searched: fold:player-one-docs 2, fold:player-one 1, full-text 3, catalogues 4.");
    expect(out).toMatch(/Not searched: .*\[fold:team-notes\] timed out \(\d+ms\)/);
    expect(recorded.keyed?.some(({ candidate }) => candidate.id.includes("team-notes"))).toBe(false);
    expect(recorded.keyed).toHaveLength(13);
  });

  it("drops only a timed-out in-process source and still ranks and returns Fold and catalogue rows", async () => {
    const { recorded } = fakeDeps();
    stubs.querySearchIndex.mockRejectedValue(new TimeoutError("search fts5", 1500));

    const out = await search(call);

    expect(out.split("\n")[0]).toBe("Ranked by jev-1.13.0: 7 of 12 shown.");
    expect(out).toContain("0.94  skill                   telegram-connect");
    expect(out).toContain("0.93  file, via read          fold:player-one planning/models/remote.md:1-112");
    expect(out).toContain("0.66  memory                  /data/memory/team-notes/decisions/telegram.md:1-30");
    expect(out).not.toContain("job:job-17");
    expect(out).toContain("Searched: fold:player-one-docs 2, fold:player-one 1, fold:team-notes 1, catalogues 4.");
    expect(out).not.toContain("full-text");
    expect(out).toMatch(/Not searched: .*\[fts5\] timed out \(\d+ms\)/);
    expect(recorded.keyed?.some(({ candidate }) => candidate.kind === "job")).toBe(false);
    expect(recorded.keyed).toHaveLength(12);
  });
});

describe("named source rows survive ranking and footer distinguishes 0 kept from 0 candidates (T-1209)", () => {
  const CALL1_QUERY =
    "deny-by-default tests EndpointDataSource OrdersCoopApiFactory signed happy path Mongo round trip";
  const CALL1_BRIEF =
    "Find Acme.Orders.Coop's tests (factory, signed request helpers, Mongo fixture) as the pattern for Service.Template's baseline tests. Short excerpts.";
  const rowIds = (out: string) =>
    out
      .split("\n")
      .filter((line) => /^\d\.\d\d {2}/.test(line))
      .map((line) => line.split(/\s{2,}/)[2]);

  function fiveNamedFoldHits() {
    return [
      foldHit({
        title: "Building and running Acme.Orders.Coop",
        content:
          "OrdersCoopApiFactory starts the service in process on a Testcontainers mongo:8; sign test requests with SignedRequests.Signed(key).",
        combined_score: 0.84,
        metadata: { file_path: "dev-skills/orders-coop-build-and-run/SKILL.md" },
        line_start: 1,
        line_end: 58,
      }),
      foldHit({
        title: "OrdersCoopApiFactory",
        content: "WebApplicationFactory fixture backed by MongoDB container for Acme.Orders.Coop integration tests.",
        combined_score: 0.83,
        metadata: { file_path: "tests/Acme.Orders.Coop.Tests/OrdersCoopApiFactory.cs" },
        line_start: 1,
        line_end: 36,
      }),
      foldHit({
        title: "AuthTests",
        content: "Deny-by-default EndpointDataSource coverage and signed happy path checks.",
        combined_score: 0.82,
        metadata: { file_path: "tests/Acme.Orders.Coop.Tests/AuthTests.cs" },
        line_start: 1,
        line_end: 51,
      }),
      foldHit({
        title: "SignedRequests",
        content: "Ed25519 request signing helper for test clients.",
        combined_score: 0.81,
        metadata: { file_path: "tests/Acme.Orders.Coop.Tests/SignedRequests.cs" },
        line_start: 1,
        line_end: 18,
      }),
      foldHit({
        title: "SubscriberRepositoryTests",
        content: "Mongo round-trip tests for subscriber persistence.",
        combined_score: 0.81,
        metadata: { file_path: "tests/Acme.Orders.Coop.Tests/SubscriberRepositoryTests.cs" },
        line_start: 1,
        line_end: 40,
      }),
    ];
  }

  it("replays Call 1: named source rows scoring 0.2-0.49 survive ahead of unrelated tool and chat rows >= 0.5", async () => {
    stubs.searchTools.mockReturnValue([
      {
        name: "sandbox_search_get_file",
        description: "Read a file from a memory system or shared workspace you have been granted access to.",
        tier: "deferred",
      },
    ]);
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => ({
        results: project === "project-player-one" ? fiveNamedFoldHits() : [],
      }),
    }));
    const scoreByPath: Record<string, number> = {
      "dev-skills/orders-coop-build-and-run/SKILL.md": 0.41,
      "tests/Acme.Orders.Coop.Tests/OrdersCoopApiFactory.cs": 0.39,
      "tests/Acme.Orders.Coop.Tests/AuthTests.cs": 0.35,
      "tests/Acme.Orders.Coop.Tests/SignedRequests.cs": 0.28,
      "tests/Acme.Orders.Coop.Tests/SubscriberRepositoryTests.cs": 0.15,
    };
    let capturedKeyed: readonly KeyedCandidate[] = [];
    fakeDeps({
      runRanker: async (_choice, _brief, keyed) => {
        capturedKeyed = keyed;
        return {
          ok: true,
          scores: new Map(
            keyed.map(({ key, candidate }) => {
              if (candidate.id === "sandbox_search_get_file") {
                return [key, 0.8];
              }
              if (candidate.kind === "chat") {
                return [key, 0.65];
              }
              const matched = Object.entries(scoreByPath).find(([file]) => candidate.id.includes(file));
              return [key, matched ? matched[1] : 0.1];
            }),
          ),
          model: "jev-1.13.0",
          latencyMs: 420,
        };
      },
    });

    const out = await search({
      query: CALL1_QUERY,
      brief: CALL1_BRIEF,
      sources: ["fold:player-one"],
      attach: [],
      budget: 8000,
    });

    // Judge request carries the anti-search-tool guard for tools and named-source framing + repo name for Fold rows.
    const judgeReq = buildJudgeRequest(CALL1_BRIEF, capturedKeyed);
    const toolEntry = capturedKeyed.find(({ candidate }) => candidate.id === "sandbox_search_get_file");
    const foldEntry = capturedKeyed.find(({ candidate }) =>
      candidate.id.includes("orders-coop-build-and-run/SKILL.md"),
    );
    expect(toolEntry).toBeDefined();
    expect(foldEntry).toBeDefined();
    expect(judgeReq.questions[toolEntry!.key]?.instructions).toContain(
      "This search is already finding things for the agent, so a skill or tool for searching, indexing or loading helps only when the task itself is about searching or indexing.",
    );
    expect(judgeReq.questions[foldEntry!.key]?.instructions).toContain(
      "Search found this file in a source the caller explicitly named:",
    );
    expect(foldEntry!.candidate.text).toContain("[player-one/player-one@main]");

    // Rescued named-source rows appear first ahead of the unrelated tool and chat rows.
    expect(out).toContain(
      "No row from the named source cleared the ranker's threshold of 0.5; its best below it are shown first.",
    );
    const ids = rowIds(out);
    expect(ids.slice(0, 3)).toEqual([
      "fold:player-one dev-skills/orders-coop-build-and-run/SKILL.md:1-58",
      "fold:player-one tests/Acme.Orders.Coop.Tests/OrdersCoopApiFactory.cs:1-36",
      "fold:player-one tests/Acme.Orders.Coop.Tests/AuthTests.cs:1-51",
    ]);
    expect(ids).toContain("sandbox_search_get_file");
    const searched = out.split("\n").find((line) => line.startsWith("Searched:"));
    expect(searched).toContain("fold:player-one 3");
  });

  it("footer distinguishes '0 kept (5 candidates)' from '0 candidates' when a named source is dropped below floor", async () => {
    stubs.searchTools.mockReturnValue([
      {
        name: "sandbox_search_get_file",
        description: "Read a file from a memory system or shared workspace you have been granted access to.",
        tier: "deferred",
      },
    ]);
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => ({
        results: project === "project-player-one" ? fiveNamedFoldHits() : [],
      }),
    }));
    fakeDeps({
      runRanker: async (_choice, _brief, keyed) => ({
        ok: true,
        scores: new Map(
          keyed.map(({ key, candidate }) => [key, candidate.id === "sandbox_search_get_file" ? 0.8 : 0.1]),
        ),
        model: "jev-1.13.0",
        latencyMs: 300,
      }),
    });

    const dropped = await search({
      query: CALL1_QUERY,
      brief: CALL1_BRIEF,
      sources: ["fold:player-one"],
      attach: [],
    });
    const droppedLine = dropped.split("\n").find((line) => line.startsWith("Searched:"));
    expect(droppedLine).toContain("fold:player-one 0 kept (5 candidates)");

    // When the named source truly returns zero hits, the footer says 0 candidates.
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async () => ({ results: [] }),
    }));
    const empty = await search({
      query: CALL1_QUERY,
      brief: CALL1_BRIEF,
      sources: ["fold:player-one"],
      attach: [],
    });
    const emptyLine = empty.split("\n").find((line) => line.startsWith("Searched:"));
    expect(emptyLine).toContain("fold:player-one 0 candidates");
  });
});
