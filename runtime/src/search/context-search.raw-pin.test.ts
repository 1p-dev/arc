/**
 * `context_search` with `raw: true` returns today's output, byte for byte
 * (operator decision 6, 2026-09-24, private-repo/1p/plans/context-search-ranking/).
 *
 * This file landed BEFORE ranked mode, against the unranked tool, and the
 * expected strings below are what that tool printed for these inputs. Ranked
 * mode then came in beside it; this file must pass unchanged, which is how
 * "raw is today's behaviour" stays a fact rather than an intention. A failure
 * here is never fixed by editing an expected string unless the raw output was
 * meant to change, and that is an operator decision. Two such changes so far:
 * #827 (operator ruling "fix 827"): full-text job, task and workspace file
 * rows show the matched text, and the Roots block prints host paths or the
 * read action instead of Fold's container paths; and audit item A3 (approved
 * 2026-10-20, "surely search should mark which user / agent did things?"):
 * a chat's heading names its agent and each row names who said it, where it
 * named the bare role.
 *
 * Every backend is stubbed at its lowest seam (the index client, the skill and
 * tool catalogues, the flow searches, the Forge gallery, the agent registry,
 * the Fold client), so the providers' own rendering runs for real. The inputs
 * cover each provider, full-text sessions and messages, Fold hits with
 * sections, two queries, Forge's verbose listing and its zero-hit fallback, the
 * time filter's skips, the result cap and the error strands.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn(),
  searchSkills: vi.fn(),
  searchTools: vi.fn(),
  searchToolsets: vi.fn(),
  searchFlows: vi.fn(),
  searchFlowRuntime: vi.fn(),
  searchForgeTemplates: vi.fn(),
  listForgeTemplatesByCategory: vi.fn(),
  getAllAgentProfiles: vi.fn(),
  listSources: vi.fn(),
  getClientForSource: vi.fn(),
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
  listForgeTemplatesByCategory: stubs.listForgeTemplatesByCategory,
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
  // The lines the search indexer writes above ws-1's files (#827).
  workspaceGet: async (id: string) =>
    id === "ws-1" ? { id, name: "Team space", slug: "team-space", localPath: "/home/node/.1p/workspaces/docs" } : null,
  getAgentWorkspaceIdSync: () => "ws-agent",
}));
vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: stubs.listSources,
  getSource: (id: string) => (stubs.listSources() as Array<{ id: string }>).find((source) => source.id === id),
  getContextSourceResourceSnapshot: () => ({
    memories: [],
    workspaces: [],
    memoryProvenanceByFoldSlug: new Map([
      [
        "team-notes",
        {
          slug: "team-notes",
          title: "Team notes",
          summary: "Shared decisions of the support team",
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
  resolveContextSearchSources: (
    _agentId: string,
    sources: ReadonlyArray<{ id: string }>,
    _projectScope: unknown,
    selection: { kind: string; sourceIds?: string[] },
  ) => ({
    // fold:engram is registered but this chat cannot reach it.
    allowedSourceIds:
      selection.kind === "explicit"
        ? (selection.sourceIds ?? []).filter((id) => id !== "fold:engram" && sources.some((source) => source.id === id))
        : sources.map((source) => source.id).filter((id) => id !== "fold:engram"),
    rejected:
      selection.kind === "explicit"
        ? (selection.sourceIds ?? [])
            .filter((id) => id === "fold:engram")
            .map((sourceId) => ({ sourceId, reason: "workspace_not_in_project", projectRelations: [] }))
        : [],
  }),
}));

import { createContextSearchTool } from "./context-search.js";

const CHAT_A = "agent:main:aa:6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10";
const CHAT_B = "agent:main:aa:9b3e7d21-44c8-4e0a-8f1b-2a7c5d9e3f42";

function foldSource(id: string, slug: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "fold",
    name: slug,
    description: null,
    config: { slug, projectId: `project-${slug}`, ...extra },
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

const SOURCES = [
  foldSource("fold:player-one-docs", "player-one-docs", { rootPath: "/data/workspaces/docs" }),
  foldSource("fold:team-notes", "team-notes"),
  foldSource("fold:broken", "broken"),
  foldSource("fold:empty", "empty"),
  foldSource("fold:engram", "engram"),
];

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

function foldAnswer(project: string, query: string) {
  if (project === "project-broken") {
    throw new Error("Fold API POST /projects/project-broken/search failed (500)");
  }
  if (project === "project-empty") {
    return [];
  }
  if (project === "project-team-notes") {
    return [
      foldHit({
        id: "tn-1",
        title: "Telegram decision",
        content: "We chose one bot per tenant; tokens live in the vault.",
        combined_score: 0.74,
        metadata: { file_path: "decisions/telegram.md" },
        line_start: 1,
        line_end: 30,
      }),
    ];
  }
  if (query.includes("channel file")) {
    return [
      foldHit({
        id: "d-9",
        title: "Channel files",
        content: "Inbound channel files are stored under inbox/ and named by message id.",
        combined_score: 0.69,
        metadata: { file_path: "runtime/src/channels/files.ts" },
        line_start: 10,
        line_end: 80,
      }),
      foldHit({
        id: "d-1",
        title: "Telegram channel start-up",
        content: "Telegram channel start-up and message handling, including voice notes.",
        combined_score: 0.66,
        metadata: { file_path: "runtime/extensions/telegram/src/channel.ts" },
        line_start: 292,
        line_end: 677,
      }),
    ];
  }
  return [
    foldHit({
      id: "d-1",
      title: "Telegram channel start-up",
      content: "Telegram channel start-up and message handling, including voice notes.",
      combined_score: 0.81,
      metadata: { file_path: "runtime/extensions/telegram/src/channel.ts" },
      line_start: 292,
      line_end: 677,
      related_sections: [
        foldHit({
          title: "Voice note download",
          snippet: "Downloads the voice file and hands it to transcription.",
          combined_score: 0.72,
          line_start: 700,
          line_end: 760,
        }),
        foldHit({ title: "Bot token check", combined_score: 0.61, line_start: 120, line_end: 150 }),
        foldHit({ title: "Retry loop", combined_score: 0.58, line_start: 800, line_end: 840 }),
      ],
    }),
    foldHit({
      id: "d-2",
      title: "Telegram setup guide",
      content: "Paste the bot token from BotFather into Admin > Channels.",
      combined_score: 0.77,
      metadata: { file_path: "docs/channels/telegram.md" },
      line_start: 1,
      line_end: 40,
    }),
    foldHit({
      id: "d-3",
      title: "Voice transcription memory",
      content: "Voice notes are transcribed with the connected speech model.",
      combined_score: 0.52,
      metadata: {},
    }),
  ];
}

function ftsHits(q: string): Array<Record<string, unknown>> {
  if (q.includes("channel file")) {
    return [
      {
        type: "skill",
        skill_key: "channel-files",
        title: "channel-files",
        body: "How channel attachments are stored and read.",
        _formatted: { body: "How <mark>channel</mark> attachments are stored and read." },
      },
      {
        type: "session_message",
        session_key: CHAT_B,
        session_title: "Attachment storage",
        agent_id: "main",
        message_role: "assistant",
        entry_id: "b-7",
        seq: 7,
        entry_ts: 1726000000,
        turn_no: 4,
        body: "Channel files land in the inbox folder.",
        _formatted: { body: "<mark>Channel</mark> <mark>files</mark> land in the inbox folder." },
      },
    ];
  }
  if (q === "telegram") {
    return [
      {
        type: "job",
        source_id: "job-17",
        job_id: "job-17",
        title: "Telegram onboarding",
        body: "Walk the operator through BotFather.",
        _formatted: { body: "Walk the operator through BotFather for <mark>telegram</mark>." },
        tags: ["job", "done"],
      },
    ];
  }
  return [
    {
      type: "job",
      source_id: "job-17",
      job_id: "job-17",
      title: "Telegram onboarding",
      body: "Walk the operator through BotFather and test a voice note.",
      _formatted: { body: "Walk the operator through BotFather and test a <mark>voice</mark> note." },
      tags: ["job", "active"],
      updated_at: "2026-09-20T10:00:00.000Z",
    },
    {
      type: "task",
      source_id: "task-4",
      job_id: "job-17",
      agent_id: "worker-1",
      title: "Transcribe the test voice note",
      body: "Run the voice note through transcription and post the text.",
      _formatted: { body: "Run the <mark>voice</mark> note through transcription and post the text." },
      tags: ["task", "claimed", "worker-1"],
    },
    {
      type: "workspace_file",
      workspace_id: "ws-1",
      workspace_path: "notes/telegram.md",
      title: "telegram.md",
      // The indexer's document: path, workspace name and slug, a blank line,
      // then the file's text (#827 reads past the header).
      body: "notes/telegram.md\nTeam space\nteam-space\n\nThe bot answers voice notes within a minute.",
      _formatted: {
        body: "notes/<mark>telegram</mark>.md\nTeam space\nteam-space\n\nThe bot answers <mark>voice</mark> notes within a minute.",
      },
    },
    {
      type: "session",
      session_key: CHAT_A,
      session_title: "Telegram setup",
      agent_id: "main",
      title: "Telegram setup",
      _formatted: { session_title: "<mark>Telegram</mark> setup" },
    },
    {
      type: "session_message",
      session_key: CHAT_A,
      session_title: "Telegram setup",
      agent_id: "main",
      message_role: "user",
      // Index v5 keeps who wrote each row (review of A3, S4).
      message_speaker: "operator",
      entry_id: "a-3",
      seq: 3,
      entry_ts: 1725000000,
      turn_no: 2,
      lineage: "lin-a",
      body: "can we setup telegram so voice notes get transcribed",
      _formatted: { body: "can we setup <mark>telegram</mark> so <mark>voice</mark> notes get transcribed" },
    },
    {
      type: "session_message",
      session_key: CHAT_A,
      session_title: "Telegram setup",
      agent_id: "main",
      message_role: "toolResult",
      entry_id: "a-4",
      seq: 4,
      body: '{"ok":true}',
    },
    {
      type: "session_message",
      session_key: CHAT_A,
      session_title: "Telegram setup",
      agent_id: "main",
      message_role: "assistant",
      entry_id: "a-5",
      seq: 5,
      entry_ts: 1725000060,
      turn_no: 2,
      lineage: "lin-a",
      body: "Paste the bot token from BotFather and I will connect it.",
      _formatted: { body: "Paste the bot token from BotFather and I will connect <mark>telegram</mark>." },
    },
    {
      type: "compaction_report",
      session_key: CHAT_B,
      entry_id: "cmp-1",
      title: "Compaction",
      body: "Earlier: the operator connected Telegram and asked for voice transcription.",
      _formatted: {
        body: "Earlier: the operator connected <mark>Telegram</mark> and asked for <mark>voice</mark> transcription.",
      },
    },
    {
      type: "agent",
      source_id: "support-bot",
      title: "Telegram Support",
      body: "Answers customer questions that arrive on Telegram.",
      _formatted: { body: "Answers customer questions that arrive on <mark>Telegram</mark>." },
    },
    {
      type: "skill",
      skill_key: "telegram-connect",
      title: "telegram-connect",
      body: "Connect a Telegram bot so the agent can send and receive messages.",
      _formatted: { body: "Connect a <mark>Telegram</mark> bot so the agent can send and receive messages." },
    },
  ];
}

const SKILLS = [
  {
    name: "telegram-connect",
    description:
      "Connect a Telegram bot so the agent can send and receive messages.   Load when the operator asks to set up Telegram,\n paste a BotFather token, or debug a silent bot.",
    tags: [],
    tier: "deferred" as const,
    path: "/skills/telegram-connect/SKILL.md",
  },
  {
    name: "voice-notes",
    description: "Transcribe inbound voice notes and reply in text.",
    tags: [],
    tier: "deferred" as const,
    path: "/projects/proj-1/skills/voice-notes/SKILL.md",
    isProjectLocal: true,
    projectLibrary: "skills" as const,
    projectId: "proj-1",
  },
];

const PROFILES = [
  {
    agentId: "support-bot",
    name: "Telegram Support",
    domain: "support",
    role: "worker",
    capabilities: ["answer customers"],
    strengths: "Answers customer questions that arrive on Telegram, including voice notes.",
    antiPatterns: [],
  },
  {
    agentId: "coordinator",
    name: "Coordinator",
    domain: "telegram",
    role: "coordinator",
    capabilities: [],
    strengths: "Routes telegram work",
    antiPatterns: [],
  },
  {
    agentId: "travel",
    name: "Travel Agent",
    domain: "travel",
    role: "worker",
    capabilities: [],
    strengths: "Plans trips and books travel.",
    antiPatterns: [],
    searchKeywords: ["voice"],
  },
];

function template(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: "Sam",
    title: "Support Desk",
    category: "Support",
    domain: "support",
    description: "Answers customer messages across channels. Escalates what it cannot solve.",
    strengths: "Calm, fast first replies.",
    capabilities: ["Triage inbound messages", "Draft replies"],
    antiPatterns: ["Refunds"],
    searchKeywords: ["helpdesk"],
    skills: { forceLoaded: ["telegram-connect"], hinted: ["voice-notes", "inbox-triage", "faq"] },
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  // A container's shape: Fold mounts the workspaces under its own prefix, so
  // a root there prints as the host path (#827).
  vi.stubEnv("FOLD_WORKSPACE_PREFIX", "/data/workspaces");
  vi.stubEnv("WORKSPACE_BASE_PATH", "/home/node/.1p/workspaces");
  stubs.listSources.mockReset().mockReturnValue(SOURCES);
  stubs.getClientForSource.mockReset().mockImplementation(async (source: { config: { projectId: string } }) => ({
    search: async (project: string, params: { query: string }) => ({
      results: foldAnswer(project, params.query),
    }),
    _project: source.config.projectId,
  }));
  stubs.querySearchIndex.mockReset().mockImplementation(async (params: { q: string }) => ({
    hits: ftsHits(params.q),
    query: params.q,
    processingTimeMs: 1,
  }));
  stubs.searchSkills.mockReset().mockImplementation(async (query: string, limit: number) =>
    query.includes("channel file")
      ? [
          {
            name: "channel-files",
            description: "How channel attachments are stored.",
            tags: [],
            tier: "deferred",
            path: "/skills/channel-files/SKILL.md",
          },
        ]
      : SKILLS.slice(0, limit),
  );
  stubs.searchTools.mockReset().mockImplementation((query: string, limit: number) =>
    [
      {
        name: "telegram_send",
        source: "plugin",
        description:
          "Send a message, photo or voice note through the connected Telegram bot. Use the chat id from the inbound message; the bot must already be connected. Long messages are split at 4096 characters, which is Telegram's own limit.",
      },
      { name: "transcribe", source: "player-one", description: "Turn an audio file into text." },
    ].slice(0, query.includes("channel file") ? 1 : limit),
  );
  stubs.searchToolsets.mockReset().mockImplementation((query: string) =>
    query.includes("channel file")
      ? []
      : [
          {
            id: "channels",
            tools: ["telegram_send", "telegram_edit", "whatsapp_send"],
            description: "Messaging channel tools: send, edit and react on Telegram and WhatsApp.",
          },
        ],
  );
  stubs.searchFlows.mockReset().mockReturnValue([
    {
      name: "voice-inbox",
      description: "Transcribe inbound voice notes and file them.",
      trigger: "",
      stepNames: ["fetch", "transcribe", "file"],
      path: "/ws/agent/flows/voice-inbox/FLOW.md",
      isAgentLocal: true,
      entryPointSummary: "(chatId, limit?)",
      workspaceId: "ws-agent",
    },
    {
      name: "digest",
      description: "",
      trigger: "",
      stepNames: ["collect", "summarise"],
      path: "/ws/global/flows/digest/FLOW.md",
      isAgentLocal: false,
      entryPointSummary: "",
      workspaceId: "ws-global",
    },
  ]);
  stubs.searchFlowRuntime.mockReset().mockImplementation(async (query: string) => {
    if (query.includes("channel file")) {
      throw new Error("flow runtime store is locked");
    }
    return [
      {
        kind: "provider",
        id: "p-1",
        name: "telegram-inbound",
        workspaceId: "*",
        providerKind: "channel-message",
        state: "active",
        description: "Inbound Telegram messages, including voice notes.",
        lastError: null,
        score: 2.5,
      },
      {
        kind: "trigger",
        id: "t-1",
        flowName: "voice-inbox",
        workspaceId: "ws-agent",
        triggerType: "event",
        state: "active",
        fireCount: 3,
        lastError: "timeout talking to the Telegram API while fetching the voice file",
        binding: "telegram.voice",
        score: 1.2,
      },
    ];
  });
  stubs.searchForgeTemplates.mockReset().mockImplementation(async (query: string) => {
    if (query.includes("zzz")) {
      return [];
    }
    return [
      { template: template("support-desk"), score: 1.8 },
      {
        template: template("blog-writer", {
          name: "Bea",
          title: "Blog Writer",
          category: "Marketing",
          domain: "content",
          description: "Writes long-form blog posts from a brief.",
        }),
        score: 0.95,
      },
      { template: template("weak-match", { title: "Weak Match" }), score: 0.4 },
    ];
  });
  stubs.listForgeTemplatesByCategory.mockReset().mockResolvedValue(
    new Map([
      ["Support", [template("support-desk"), template("faq-bot", { name: undefined, title: "FAQ Bot" })]],
      ["Marketing", [template("blog-writer", { name: "Bea", title: "Blog Writer" })]],
    ]),
  );
  stubs.getAllAgentProfiles.mockReset().mockReturnValue(PROFILES);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const tool = createContextSearchTool("main", "/ws/agent", "agent:main:aa:raw-pin");

async function run(params: Record<string, unknown>): Promise<string> {
  const out = await tool.execute("call-1", { ...params, raw: true });
  return out as unknown as string;
}

const CASES: Record<string, Record<string, unknown>> = {
  everySource: {
    query: "set up telegram voice notes",
    keywords: "telegram voice",
    providers: { forge_templates: 3 },
  },
  twoQueries: {
    query: "set up telegram voice notes",
    query2: "skill for channel file handling",
  },
  forgeVerbose: {
    keywords: "blog writer",
    providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 },
    verbose: true,
    relaxed: true,
  },
  forgeVerboseNoMatch: {
    keywords: "zzz",
    providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0, agents: 0 },
    verbose: true,
    relaxed: true,
  },
  keywordsWithDateFilter: {
    keywords: "telegram",
    after: "2026-09-01",
  },
  resultCapAndDetail: {
    query: "set up telegram voice notes",
    keywords: "telegram voice",
    limit: 4,
    detail: true,
  },
  sessionsWithDetail: {
    keywords: "telegram voice",
    providers: { skills: 0, tools: 0, flows: 0, triggers: 0, agents: 0, fold: 0, fts5: 8 },
    detail: true,
  },
  pinnedSource: {
    query: "set up telegram voice notes",
    sources: ["fold:team-notes"],
    providers: { fts5: 0, skills: 0, tools: 0, flows: 0, triggers: 0, agents: 0 },
  },
  tooManySources: {
    query: "anything",
    sources: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"],
  },
};

/** What the unranked tool printed for each case on the base commit (0fffbd31e),
 *  and since 2026-09-29 the one line a set with chat hits carries
 *  (`CHAT_SNIPPET_LABEL`), the twin of the Fold line. */
const EXPECTED: Record<string, string> = {
  everySource: [
    'context_search: "set up telegram voice notes" + kw:"telegram voice" | 0ms | 22 results | 2 session chats, 3 matching messages | 1 error(s)',
    "",
    "Memory sources: [fold:team-notes memory-space:team-notes] Team notes (shared) — Shared decisions of the support team",
    "",
    "Skill matches are candidates. Load only those whose descriptions fit this task.",
    "",
    "Fold hits are index summaries of each span, not the text: read path:lines before quoting a number, date, URL, quote or name.",
    "",
    "Chat hits are truncated snippets of the matching messages, not the chat: open it with oc_sessions_history before quoting it or saying that is all that happened.",
    "",
    "[fts5:job]",
    "- job:job-17",
    "  Telegram onboarding: …operator through BotFather and test a voice note.",
    "",
    "[skills]",
    "- telegram-connect",
    "  Connect a Telegram bot so the agent can send and receive messages. Load when the operator asks to set up Telegram, paste a BotFather token, or debug a silent bot.",
    "",
    "- voice-notes [project/skills; project proj-1]",
    "  Transcribe inbound voice notes and reply in text.",
    "",
    "[tools]",
    "- telegram_send",
    "  Send a message, photo or voice note through the connected Telegram bot. Use the chat id from the inbound message; the bot must already be connected. Long messages are split at 4096 characters, whic...",
    "",
    "- transcribe",
    "  Turn an audio file into text.",
    "",
    "[flows]",
    "- voice-inbox ▶(chatId, limit?) [agent|ws:ws-agent] -> /ws/agent/flows/voice-inbox/FLOW.md",
    "  Transcribe inbound voice notes and file them.",
    "",
    "- digest [global|ws:ws-global] -> /ws/global/flows/digest/FLOW.md",
    "  (flow with 2 steps; run via Flowdown v2 compile/accept/run)",
    "",
    "[triggers]",
    "- 2.50 | provider:telegram-inbound [channel-message|active|ws:*]",
    "  Inbound Telegram messages, including voice notes.",
    "",
    "- 1.20 | trigger:voice-inbox [active|ws:ws-agent] fired:3 ⚠ timeout talking to the Telegram API while fetching the vo...",
    "  event -> telegram.voice",
    "",
    "[forge_templates]",
    "- 1.80 | Sam, Support Desk (support)",
    '  support -- Answers customer messages across channels. | {"id":"support-desk","category":"Support","topSkills":["telegram-connect","voice-notes","inbox-triage"]}',
    "",
    "- 0.95 | Bea, Blog Writer (marketing)",
    '  content -- Writes long-form blog posts from a brief. | {"id":"blog-writer","category":"Marketing","topSkills":["telegram-connect","voice-notes","inbox-triage"]}',
    "",
    "[agents]",
    "- 12.00 | Telegram Support [support] (support-bot)",
    "  Answers customer questions that arrive on Telegram, including voice notes.",
    "",
    "- 3.00 | Travel Agent [travel] (travel)",
    "  Plans trips and books travel.",
    "",
    "[fold:player-one-docs]",
    "- 0.81 | runtime/extensions/telegram/src/channel.ts:292-677",
    "  Telegram channel start-up and message handling, including voice notes.",
    "  ↳ also in this file (+1 more):",
    "    :700-760 0.72 — Downloads the voice file and hands it to transcription.",
    "    :120-150 0.61",
    "",
    "- 0.77 | docs/channels/telegram.md:1-40",
    "  Paste the bot token from BotFather into Admin > Channels.",
    "",
    "- 0.52 | Voice transcription memory",
    "  Voice notes are transcribed with the connected speech model.",
    "",
    "[fold:team-notes memory-space:team-notes]",
    "- 0.74 | decisions/telegram.md:1-30",
    "  We chose one bot per tenant; tokens live in the vault.",
    "",
    "[fts5:task]",
    "- task:task-4 (job:job-17)",
    "  Transcribe the test voice note: Run the voice note through transcription and post the text. (agent: worker-1)",
    "",
    "[fts5:workspace_file]",
    "- ws:ws-1 notes/telegram.md",
    "  The bot answers voice notes within a minute.",
    "",
    "[toolsets]",
    "  A toolset attaches every tool it holds for the rest of the chat: load one when the work ahead needs most of them, otherwise load the one tool by name.",
    "- channels",
    "  3 tools -- Messaging channel tools: send, edit and react on Telegram and WhatsApp.",
    "",
    "[fts5:sessions]",
    "- Telegram setup (agent main)",
    "  chat: chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10",
    "    - chat title | no entry marker (session-level result)",
    "      Telegram setup",
    "    - operator | aroundEntry=a-3 seq=3 entryTs=1725000000 turnNo=2",
    "      can we setup telegram so voice notes get transcribed",
    "",
    "- Compaction (agent main)",
    "  chat: chat:main/aa/9b3e7d21-44c8-4e0a-8f1b-2a7c5d9e3f42",
    "    - compaction summary | aroundEntry=cmp-1",
    "      Earlier: the operator connected Telegram and asked for voice transcription.",
    "",
    "[fold:broken] error: Fold API POST /projects/project-broken/search failed (500)",
    "",
    "No matches: fold:empty (fold project project-empty)",
    "",
    "Roots (Fold file paths above are relative):",
    "  [fold:player-one-docs] /home/node/.1p/workspaces/docs",
    "  [fold:team-notes memory-space:team-notes] /data/memory/team-notes",
  ].join("\n"),
  twoQueries: [
    'context_search: "set up telegram voice notes" | "skill for channel file handling" | 0ms | 2 queries | 20 results | 1 session chat, 1 matching message | 3 error(s)',
    "",
    "Memory sources: [fold:team-notes memory-space:team-notes] Team notes (shared) — Shared decisions of the support team",
    "",
    "--- Aggregated results (20) ---",
    "",
    "Skill matches are candidates. Load only those whose descriptions fit this task.",
    "",
    "Fold hits are index summaries of each span, not the text: read path:lines before quoting a number, date, URL, quote or name.",
    "",
    "Chat hits are truncated snippets of the matching messages, not the chat: open it with oc_sessions_history before quoting it or saying that is all that happened.",
    "",
    "[fts5:job]",
    "- job:job-17",
    "  Telegram onboarding: …operator through BotFather and test a voice note.",
    "",
    "[fts5:skill]",
    "- skill:channel-files",
    "  How channel attachments are stored and read.",
    "",
    "[skills]",
    "- telegram-connect",
    "  Connect a Telegram bot so the agent can send and receive messages. Load when the operator asks to set up Telegram, paste a BotFather token, or debug a silent bot.",
    "",
    "- channel-files",
    "  How channel attachments are stored.",
    "",
    "- voice-notes [project/skills; project proj-1]",
    "  Transcribe inbound voice notes and reply in text.",
    "",
    "[tools]",
    "- q1 q2 | telegram_send",
    "  Send a message, photo or voice note through the connected Telegram bot. Use the chat id from the inbound message; the bot must already be connected. Long messages are split at 4096 characters, whic...",
    "",
    "[flows]",
    "- q1 q2 | voice-inbox ▶(chatId, limit?) [agent|ws:ws-agent] -> /ws/agent/flows/voice-inbox/FLOW.md",
    "  Transcribe inbound voice notes and file them.",
    "",
    "- q1 q2 | digest [global|ws:ws-global] -> /ws/global/flows/digest/FLOW.md",
    "  (flow with 2 steps; run via Flowdown v2 compile/accept/run)",
    "",
    "[triggers]",
    "- q1:2.50 | provider:telegram-inbound [channel-message|active|ws:*]",
    "  Inbound Telegram messages, including voice notes.",
    "",
    "[fold:player-one-docs]",
    "- q1:0.81 q2:0.66 | runtime/extensions/telegram/src/channel.ts:292-677",
    "  Telegram channel start-up and message handling, including voice notes.",
    "  ↳ also in this file (+1 more):",
    "    :700-760 0.72 — Downloads the voice file and hands it to transcription.",
    "    :120-150 0.61",
    "",
    "- q1:0.77 | docs/channels/telegram.md:1-40",
    "  Paste the bot token from BotFather into Admin > Channels.",
    "",
    "- q2:0.69 | runtime/src/channels/files.ts:10-80",
    "  Inbound channel files are stored under inbox/ and named by message id.",
    "",
    "- q1:0.52 | Voice transcription memory",
    "  Voice notes are transcribed with the connected speech model.",
    "",
    "[fold:team-notes memory-space:team-notes]",
    "- q1:0.74 q2:0.74 | decisions/telegram.md:1-30",
    "  We chose one bot per tenant; tokens live in the vault.",
    "",
    "[agents]",
    "- q1:9.90 | Telegram Support [support] (support-bot)",
    "  Answers customer questions that arrive on Telegram, including voice notes.",
    "",
    "- q1:1.20 | Travel Agent [travel] (travel)",
    "  Plans trips and books travel.",
    "",
    "[fts5:sessions]",
    "- Attachment storage (agent main)",
    "  chat: chat:main/aa/9b3e7d21-44c8-4e0a-8f1b-2a7c5d9e3f42",
    "    - agent main | aroundEntry=b-7 seq=7 entryTs=1726000000 turnNo=4",
    "      Channel files land in the inbox folder.",
    "",
    "[fts5:task]",
    "- task:task-4 (job:job-17)",
    "  Transcribe the test voice note: Run the voice note through transcription and post the text. (agent: worker-1)",
    "",
    "[toolsets]",
    "  A toolset attaches every tool it holds for the rest of the chat: load one when the work ahead needs most of them, otherwise load the one tool by name.",
    "- channels",
    "  3 tools -- Messaging channel tools: send, edit and react on Telegram and WhatsApp.",
    "",
    "[fts5:workspace_file]",
    "- ws:ws-1 notes/telegram.md",
    "  The bot answers voice notes within a minute.",
    "",
    "[query 1] [fold:broken] error: Fold API POST /projects/project-broken/search failed (500)",
    "",
    "[query 2] [triggers] error: flow runtime store is locked",
    "",
    "[query 2] [fold:broken] error: Fold API POST /projects/project-broken/search failed (500)",
    "",
    "No matches: fold:empty (fold project project-empty)",
    "",
    "Roots (Fold file paths above are relative):",
    "  [fold:player-one-docs] /home/node/.1p/workspaces/docs",
    "  [fold:team-notes memory-space:team-notes] /data/memory/team-notes",
  ].join("\n"),
  forgeVerbose: [
    'context_search: kw:"blog writer" | 0ms | 2 results',
    "",
    "[forge_templates]",
    "- 1.80 | Sam, Support Desk (support)",
    "  ### `support-desk` -- Sam, Support Desk",
    "",
    "  **Domain:** support",
    "",
    "  Answers customer messages across channels. Escalates what it cannot solve.",
    "",
    "  **Strengths:** Calm, fast first replies.",
    "",
    "  **Capabilities:**",
    "  - Triage inbound messages",
    "  - Draft replies",
    "",
    "  **Will not:** Refunds",
    "",
    "  **Search aliases:** helpdesk",
    "",
    "  **Skills:**",
    "  - Core: `telegram-connect`",
    "  - Available: `voice-notes`; `inbox-triage`; `faq`",
    "",
    "- 0.95 | Bea, Blog Writer (marketing)",
    "  ### `blog-writer` -- Bea, Blog Writer",
    "",
    "  **Domain:** content",
    "",
    "  Writes long-form blog posts from a brief.",
    "",
    "  **Strengths:** Calm, fast first replies.",
    "",
    "  **Capabilities:**",
    "  - Triage inbound messages",
    "  - Draft replies",
    "",
    "  **Will not:** Refunds",
    "",
    "  **Search aliases:** helpdesk",
    "",
    "  **Skills:**",
    "  - Core: `telegram-connect`",
    "  - Available: `voice-notes`; `inbox-triage`; `faq`",
    "",
    "No matches: agents",
  ].join("\n"),
  forgeVerboseNoMatch: [
    'context_search: kw:"zzz" | 0ms | 1 results',
    "",
    "[forge_templates]",
    '- Forge templates -- no match for "zzz"',
    "  No template matched those keywords. Full catalogue below -- reason over it, re-search with different words, or offer build-from-scratch.",
    "  - **Marketing**: `blog-writer` (Bea)",
    "  - **Support**: `support-desk` (Sam), `faq-bot`",
  ].join("\n"),
  keywordsWithDateFilter: [
    'context_search: kw:"telegram" | 0ms | 1 results',
    "",
    "[fts5:job]",
    "- job:job-17",
    "  Telegram onboarding: Walk the operator through BotFather for telegram.",
    "",
    "Skipped: skills (no timestamp support), tools (no timestamp support), flows (no timestamp support), triggers (no timestamp support), agents (no timestamp support), fold:player-one-docs (no natural-language query -- semantic sources need `query`), fold:team-notes (no natural-language query -- semantic sources need `query`), fold:broken (no natural-language query -- semantic sources need `query`), fold:empty (no natural-language query -- semantic sources need `query`)",
  ].join("\n"),
  resultCapAndDetail: [
    'context_search: "set up telegram voice notes" + kw:"telegram voice" | 0ms | 4 results | 1 error(s)',
    "",
    "Skill matches are candidates. Load only those whose descriptions fit this task.",
    "",
    "[fts5:job]",
    "- job:job-17",
    "  Telegram onboarding: …operator through BotFather and test a voice note.",
    "",
    "[skills]",
    "- telegram-connect",
    "  Connect a Telegram bot so the agent can send and receive messages. Load when the operator asks to set up Telegram, paste a BotFather token, or debug a silent bot.",
    "",
    "[tools]",
    "- telegram_send",
    "  Send a message, photo or voice note through the connected Telegram bot. Use the chat id from the inbound message; the bot must already be connected. Long messages are split at 4096 characters, whic...",
    "",
    "[flows]",
    "- voice-inbox ▶(chatId, limit?) [agent|ws:ws-agent] -> /ws/agent/flows/voice-inbox/FLOW.md",
    "  Transcribe inbound voice notes and file them.",
    "",
    "[fold:broken] error: Fold API POST /projects/project-broken/search failed (500)",
    "",
    "No matches: fold:empty (fold project project-empty)",
    "",
    "Not shown (result cap): triggers, agents, fold:player-one-docs, fold:team-notes -- matched, then trimmed. Raise `limit` or narrow `sources` to see them.",
  ].join("\n"),
  sessionsWithDetail: [
    'context_search: kw:"telegram voice" | 0ms | 7 results | 2 session chats, 4 matching messages',
    "",
    "Chat hits are truncated snippets of the matching messages, not the chat: open it with oc_sessions_history before quoting it or saying that is all that happened.",
    "",
    "[fts5:job]",
    "- job:job-17",
    "  Telegram onboarding: …operator through BotFather and test a voice note.",
    "",
    "[fts5:task]",
    "- task:task-4 (job:job-17)",
    "  Transcribe the test voice note: Run the voice note through transcription and post the text. (agent: worker-1)",
    "",
    "[fts5:workspace_file]",
    "- ws:ws-1 notes/telegram.md",
    "  The bot answers voice notes within a minute.",
    "",
    "[fts5:sessions]",
    "- Telegram setup (agent main)",
    "  chat: chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10",
    "  lineage: lin-a",
    "    - chat title | no entry marker (session-level result)",
    "      Telegram setup",
    "    - operator | aroundEntry=a-3 seq=3 entryTs=1725000000 turnNo=2",
    "      can we setup telegram so voice notes get transcribed",
    "    - agent main | aroundEntry=a-5 seq=5 entryTs=1725000060 turnNo=2",
    "      Paste the bot token from BotFather and I will connect telegram.",
    "",
    "- Compaction (agent main)",
    "  chat: chat:main/aa/9b3e7d21-44c8-4e0a-8f1b-2a7c5d9e3f42",
    "    - compaction summary | aroundEntry=cmp-1",
    "      Earlier: the operator connected Telegram and asked for voice transcription.",
    "",
    "[fts5:agent]",
    "- agent:support-bot",
    "  Answers customer questions that arrive on Telegram.",
    "",
    "[fts5:skill]",
    "- skill:telegram-connect",
    "  Connect a Telegram bot so the agent can send and receive messages.",
  ].join("\n"),
  pinnedSource: [
    'context_search: "set up telegram voice notes" | 0ms | 1 results',
    "",
    "Memory sources: [fold:team-notes memory-space:team-notes] Team notes (shared) — Shared decisions of the support team",
    "",
    "Fold hits are index summaries of each span, not the text: read path:lines before quoting a number, date, URL, quote or name.",
    "",
    "[fold:team-notes memory-space:team-notes]",
    "- 0.74 | decisions/telegram.md:1-30",
    "  We chose one bot per tenant; tokens live in the vault.",
    "",
    "Roots (Fold file paths above are relative):",
    "  [fold:team-notes memory-space:team-notes] /data/memory/team-notes",
  ].join("\n"),
  tooManySources: [
    "context_search: error | too many sources: 11 pinned, max 10 -- split into two searches or trim the list",
  ].join("\n"),
};

describe("context_search raw: true is today's output, byte for byte", () => {
  it("pins every case", () => {
    expect(Object.keys(EXPECTED).toSorted()).toEqual(Object.keys(CASES).toSorted());
  });

  for (const [name, params] of Object.entries(CASES)) {
    it(name, async () => {
      expect(await run(params)).toBe(EXPECTED[name]);
    });
  }
});

describe("context_search raw: true with a pinned source this chat cannot search (operator ruling)", () => {
  it("ignores it with a note, and searches the chat's own sources as a call without it would", async () => {
    const out = await run({ query: "set up telegram voice notes", sources: ["fold:engram"] });
    const lines = out.split("\n");
    expect(lines[0]).toBe(
      "Not searchable from this chat: fold:engram (backing Workspace is outside the current project). Searchable here: fold:player-one-docs, fold:team-notes, fold:broken, fold:empty.",
    );
    expect(lines.slice(1).join("\n")).toBe(await run({ query: "set up telegram voice notes" }));
    const asked = stubs.getClientForSource.mock.calls.map(
      (call) => (call[0] as { config: { projectId: string } }).config.projectId,
    );
    expect(asked).not.toContain("project-engram");
  });

  it("searches the reachable ones of a mixed list", async () => {
    const out = await run({ query: "set up telegram voice notes", sources: ["fold:engram", "fold:team-notes"] });
    expect(out.split("\n")[0]).toMatch(/^Not searchable from this chat: fold:engram \(/);
    expect(out).toContain("[fold:team-notes memory-space:team-notes]");
    expect(out).not.toContain("[fold:player-one-docs]");
  });
});
