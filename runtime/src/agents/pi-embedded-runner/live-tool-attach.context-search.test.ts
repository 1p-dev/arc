/**
 * A hydrated `context_search` that attaches a tool makes it callable in the
 * SAME turn, over the REAL search handler, the REAL adapter and the REAL live
 * attach, as `tools_load`'s result does (live-tool-attach.call-beside-many
 * pins that one).
 *
 * The search loads the tool into the session through tools_load's gates, but
 * the store is read only when a run starts: until the live attach read the
 * search's result, the run's allowed names, its tool array and the deferred
 * reveal never moved, so the result's "attached and callable now" was false
 * until the next run. The result now carries tools_load's marker
 * (`addedToolNames`, `details.alreadyPresent`) and the live attach wraps
 * `context_search` for it, on a model with a declared tool universe (the
 * tool is already in the array; the marker reveals it with a tool_reference)
 * and on one without (the definition joins the array).
 */
import { describe, expect, it, vi } from "vitest";
import type { Candidate } from "../../search/context-search-candidates.js";
import type { FanOutRan } from "../../search/context-search-fanout.js";
import type { HydratedSearchDeps } from "../../search/context-search-hydrated.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import type { HelperChoice } from "../routing/helper-model.js";
import { createLiveToolAttach } from "./live-tool-attach.js";
import { createRunToolPlan } from "./run-tool-plan.js";

vi.mock("../pi-tools.before-tool-call.js", () => ({
  blockedToolCallError: (outcome: unknown) => new Error(String(outcome)),
  consumeAdjustedParamsForToolCall: () => undefined,
  isToolWrappedWithBeforeToolCallHook: () => false,
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({ blocked: false, params }),
}));

// The fan-out has its own tests: the search starts from one strong tool.
vi.mock("../../search/context-search-ranked.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../search/context-search-ranked.js")>()),
  gatherRankedCandidates: async () => ({
    kind: "candidates",
    fan: fakeFan(),
    sent: [CRON],
    overBudget: [],
    unjudgeable: [],
    notSearched: null,
  }),
}));

import { handleHydratedSearch } from "../../search/context-search-hydrated.js";
import { readHydrateOptions } from "../../search/hydrate/options.js";

const CRON: Candidate = {
  kind: "tool",
  id: "cron",
  label: "Schedule a recurring job.",
  text: "cron: Schedule a recurring job.",
  source: "tools",
  sources: ["tools"],
  budgetSource: "tools",
};

function fakeFan(): FanOutRan {
  return {
    kind: "ran",
    startTime: 0,
    buckets: [],
    skipped: [],
    strandRan: new Set(["tools"]),
    strandReturnedRows: new Set(["tools"]),
    rejectedLabels: [],
    backpressureSkips: 0,
    foldSources: [],
    trimmedSources: [],
    unusableSourceIds: [],
    searchedSourceCount: 1,
    foldRoots: new Map(),
    ignoredSourceIds: [],
    namedSourceIds: new Set(),
    sourceRefs: new Map(),
    resourceSnapshot: { memoryProvenanceByFoldSlug: new Map() } as unknown as FanOutRan["resourceSnapshot"],
  };
}

type LiveTool = { name: string; execute?: (...args: never[]) => unknown };
type AnyAgentTool = Parameters<typeof toToolDefinitions>[0][number];
type SearchResult = {
  content: Array<{ type: string; text?: string }>;
  details?: { status?: string; alreadyPresent?: string[] };
  addedToolNames?: string[];
};

/** The search's deps: the judge says the agent needs cron, and the attach loads it. */
function searchDeps(alreadyLoaded: boolean): HydratedSearchDeps {
  const choice: HelperChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
  return {
    chooseRanker: () => choice,
    runRanker: async () => ({ ok: false, reason: "not used", latencyMs: 0 }),
    attachedToolNames: async () => new Set<string>(),
    workspaces: async () => new Map(),
    memorySpaceRoots: () => [],
    explanations: () => new Set<string>(),
    log: () => {},
    judgeGroup: async (_group, _brief, keyed) => ({
      ok: true,
      scores: new Map<string, number>(keyed.map(({ key }) => [key, 0.9])),
      model: "jev-1.13.0",
      latencyMs: 10,
    }),
    alreadyHave: async () => ({ skills: new Set<string>(), tools: new Set<string>(), notes: new Set<string>() }),
    recordHydrated: async () => {},
    loadSkill: async () => null,
    readSpan: async () => null,
    attachTools: async (names) => ({
      attached: names.map((name) => ({ name, description: "Schedule a recurring job." })),
      refused: [],
      ...(alreadyLoaded ? { alreadyPresent: [...names] } : {}),
    }),
    attachableTools: async () => null,
  };
}

function setup(params: { declaredUniverse: boolean; alreadyLoaded?: boolean }) {
  const cron: LiveTool = { name: "cron", execute: vi.fn(async () => ({ content: [] })) as never };
  const allowedToolNames = new Set(["context_search", "tools_load"]);
  const loadableToolNames = new Set(["cron"]);
  const resolveDefs = vi.fn((names: string[]) => (names.includes("cron") ? [cron] : []));
  const attach = createLiveToolAttach<LiveTool>({
    resolveDefs,
    allowedToolNames,
    loadableToolNames,
    // A model with a declared universe sent cron's schema at the first turn,
    // deferred; one without has only the kernel in its array.
    ...(params.declaredUniverse
      ? {
          toolPlan: createRunToolPlan({
            kernel: ["context_search", "tools_load"],
            deferred: ["cron"],
            enabled: true,
            fingerprint: "fp-search",
          }),
        }
      : {}),
    runId: "run-search-attach",
    sessionKey: "agent:main:aa:search-attach",
  });
  const deps = searchDeps(params.alreadyLoaded === true);
  const contextSearch = {
    name: "context_search",
    label: "Context Search",
    description: "Search.",
    parameters: { type: "object", properties: {} },
    execute: async (_id: string, callParams: Record<string, unknown>) =>
      handleHydratedSearch(
        { agentId: "main", workspaceDir: "/tmp/ws" },
        { brief: "schedule a daily post", keywords: "schedule", ...callParams },
        "schedule a daily post",
        readHydrateOptions(callParams),
        deps,
      ),
  };
  const [definition] = toToolDefinitions([contextSearch as unknown as AnyAgentTool]);
  const [wrapped] = attach.wrapTools([definition as unknown as LiveTool]);
  const agent = { state: { tools: params.declaredUniverse ? [wrapped, cron] : [wrapped] } };
  attach.setAgent(agent);
  // Positional, as the runner calls a tool: (toolCallId, params, signal, onUpdate, ctx).
  const search = async (callParams: Record<string, unknown> = {}) =>
    (await (wrapped.execute as (...args: unknown[]) => Promise<unknown>)(
      "call-search",
      callParams,
      undefined,
      undefined,
      {},
    )) as SearchResult;
  return { search, agent, allowedToolNames, loadableToolNames, resolveDefs };
}

describe("a hydrated context_search that attaches cron", () => {
  it("makes cron callable in the same turn on a model without a declared universe", async () => {
    const { search, agent, allowedToolNames, loadableToolNames } = setup({ declaredUniverse: false });

    const result = await search();

    expect(allowedToolNames.has("cron")).toBe(true);
    expect(loadableToolNames.has("cron")).toBe(false);
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["context_search", "cron"]);
    expect(result.addedToolNames).toEqual(["cron"]);
    // The agent reads the rendered result alone: no marker in the text, and
    // no "could not attach" note, since it did.
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain("## Tools attached");
    expect(result.content[0].text).toContain("- cron: Schedule a recurring job.");
    expect(result.content[0].text).not.toContain("addedToolNames");
  });

  it("makes cron callable in the same turn on a model with a declared universe, revealing it without touching the array", async () => {
    const { search, agent, allowedToolNames, loadableToolNames, resolveDefs } = setup({ declaredUniverse: true });
    const before = agent.state.tools;

    const result = await search();

    expect(allowedToolNames.has("cron")).toBe(true);
    expect(loadableToolNames.has("cron")).toBe(false);
    // Same array, same order: appending would re-cache the prefix.
    expect(agent.state.tools).toBe(before);
    for (const call of resolveDefs.mock.calls) {
      expect(call[0]).toEqual([]);
    }
    // pi turns this into the tool_reference that shows the model cron's schema.
    expect(result.addedToolNames).toEqual(["cron"]);
    expect(result.content).toHaveLength(1);
  });

  it("re-reveals a tool the session had loaded already on a declared universe, and attaches it", async () => {
    const { search, allowedToolNames } = setup({ declaredUniverse: true, alreadyLoaded: true });

    const result = await search();

    expect(allowedToolNames.has("cron")).toBe(true);
    expect(result.details?.alreadyPresent).toEqual(["cron"]);
    expect(result.addedToolNames).toEqual(["cron"]);
  });

  it("attaches a tool the session had loaded already without announcing it as new where no universe is declared", async () => {
    const { search, allowedToolNames } = setup({ declaredUniverse: false, alreadyLoaded: true });

    const result = await search();

    expect(allowedToolNames.has("cron")).toBe(true);
    expect(result.addedToolNames).toBeUndefined();
  });
});

describe("a hydrated context_search that attaches nothing", () => {
  it("leaves the run's tools as they were", async () => {
    const { search, agent, allowedToolNames, loadableToolNames } = setup({ declaredUniverse: false });

    const result = await search({ attach: ["skills", "memory"] });

    expect(allowedToolNames.has("cron")).toBe(false);
    expect(loadableToolNames.has("cron")).toBe(true);
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["context_search"]);
    expect(result.addedToolNames).toBeUndefined();
    expect(result.content[0].text).toContain("tool, needs tools_load");
  });
});

describe("a hydrated context_search whose attached tool has a guide", () => {
  async function run(guides: HydratedSearchDeps["guides"]) {
    const deps = { ...searchDeps(false), guides };
    return (await handleHydratedSearch(
      { agentId: "main", workspaceDir: "/tmp/ws" },
      { brief: "schedule a daily post", keywords: "schedule" },
      "schedule a daily post",
      readHydrateOptions({}),
      deps,
    )) as SearchResult;
  }

  it("asks for the guides of the tools the judge attached, and inlines the guide marked as one", async () => {
    const asked: Array<{ tools: readonly string[]; budget: number }> = [];
    const result = await run(async (tools, budget) => {
      asked.push({ tools, budget });
      return { sent: [{ tool: "cron", name: "schedule-router", body: "How to schedule." }], pointerLines: [] };
    });
    expect(asked).toHaveLength(1);
    expect(asked[0].tools).toEqual(["cron"]);
    expect(asked[0].budget).toBeGreaterThan(0);
    const text = result.content[0].text ?? "";
    expect(text).toContain("## schedule-router/SKILL.md (guide for cron)");
    expect(text).toContain("How to schedule.");
  });

  it("names a guide it could not send in the footer", async () => {
    const result = await run(async () => ({
      sent: [],
      pointerLines: ["- cron: its guide is the schedule-router skill (30 kB), too long to send with the tool."],
    }));
    expect(result.content[0].text).toContain("Guide not sent for cron: its guide is the schedule-router skill (30 kB)");
  });

  it("is unchanged when the search attached nothing", async () => {
    const asked: unknown[] = [];
    const deps = {
      ...searchDeps(false),
      guides: async (tools: readonly string[]) => {
        asked.push(tools);
        return null;
      },
    };
    await handleHydratedSearch(
      { agentId: "main", workspaceDir: "/tmp/ws" },
      { brief: "schedule a daily post", keywords: "schedule", attach: ["skills", "memory"] },
      "schedule a daily post",
      readHydrateOptions({ attach: ["skills", "memory"] }),
      deps,
    );
    expect(asked).toEqual([]);
  });
});
