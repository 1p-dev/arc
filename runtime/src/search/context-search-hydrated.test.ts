/**
 * The hydrated search end to end, from judged candidates to the rendered
 * result, with the fan-out stubbed (its own tests cover it) and every effect
 * in hand-built deps (private-repo/1p/plans/hydrated-context-search/, phase 1's
 * "done when"): a fresh chat's first search returns bodies, spans and attached
 * tools; a second search for the same subject returns none of them and says
 * so; a search after a compaction returns them again; nothing appears twice;
 * the budget holds; a group whose judge failed is named and the rest still come.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HelperChoice } from "../agents/routing/helper-model.js";
import type { Candidate } from "./context-search-candidates.js";
import type { FanOutRan } from "./context-search-fanout.js";

const stubs = vi.hoisted(() => ({
  sent: [] as Candidate[],
  refused: undefined as string | undefined,
  lastSkillsCap: undefined as number | undefined,
}));

vi.mock("./context-search-ranked.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-ranked.js")>()),
  gatherRankedCandidates: async (_ctx: unknown, _params: unknown, _deps: unknown, skillsCap?: number) => {
    stubs.lastSkillsCap = skillsCap;
    return stubs.refused
      ? { kind: "refused" as const, text: stubs.refused }
      : {
          kind: "candidates" as const,
          fan: fakeFan(),
          sent: stubs.sent,
          overBudget: [],
          unjudgeable: [],
          notSearched: null,
        };
  },
}));

import {
  handleHydratedSearch,
  TRIAL_SKILLS_CAP,
  type HydratedSearchDeps,
  type HydratedSearchLog,
  type HydratedSearchResult,
  type HydrateLogExtra,
} from "./context-search-hydrated.js";
import { searchLogLine } from "./context-search-log.js";
import { classifyContextSearchCall } from "./context-search-ranked.js";
import { RAW_RETRY_AFTER_FAILURE_LINE } from "./context-search-rankers.js";
import { readHydrateOptions } from "./hydrate/options.js";
import { alreadyHaveFrom, mergeHydratedRecord, type SessionHydratedRecord } from "./hydrate/record.js";

function fakeFan(): FanOutRan {
  return {
    kind: "ran",
    startTime: 0,
    buckets: [],
    skipped: [],
    strandRan: new Set(["skills", "tools", "fold:notes", "fts5"]),
    strandReturnedRows: new Set(["skills", "tools", "fold:notes", "fts5"]),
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

function candidate(kind: Candidate["kind"], id: string, text: string, extra: Partial<Candidate> = {}): Candidate {
  return { kind, id, label: text.slice(0, 40), text, source: kind, sources: [kind], budgetSource: kind, ...extra };
}

const NOTE_ID = "/data/notes/sales.md:1-20";
const CANDIDATES: Candidate[] = [
  candidate("skill", "schedule-router", "Scheduling, reminders, timers and ambient checks.", {
    skillName: "schedule-router",
  }),
  candidate("skill", "huge-skill", "Everything about everything, at length.", { skillName: "huge-skill" }),
  candidate("skill", "coding-router", "Writing and debugging code.", { skillName: "coding-router" }),
  candidate("tool", "cron", "Schedule a recurring job."),
  candidate("note", NOTE_ID, "Sales figures come from the Shopify export.", { fileKey: "/data/notes/sales.md" }),
  candidate("chat", "agent:main:aa:chat-1@12", "Telegram bot set-up in October."),
];

/** The judge's answer, by candidate id; anything missing is unanswered. */
const PRIVATE_FILE = "/home/someone/private/zanzibar-seating.md";
const SCORES: Record<string, number> = {
  [`${PRIVATE_FILE}:1-9`]: 0.9,
  "schedule-router": 0.86,
  "huge-skill": 0.8,
  // Lower band: a pointer, never inlined. Under the lower threshold would be
  // left out entirely.
  "coding-router": 0.6,
  cron: 0.84,
  [NOTE_ID]: 0.74,
  "agent:main:aa:chat-1@12": 0.71,
};

const SKILL_BODY = "# Scheduling\n\nUse the cron tool for recurring work.";
const HUGE_BODY = "x".repeat(70_000);
const NOTE_TEXT = "Sales come from the Shopify export at 07:00.";

type Harness = {
  deps: HydratedSearchDeps;
  state: { compactionCount: number; record?: SessionHydratedRecord; attached: string[] };
  failGroups: Set<string>;
  logs: unknown[];
};

function harness(): Harness {
  const state: Harness["state"] = { compactionCount: 0, attached: [] };
  const failGroups = new Set<string>();
  const logs: unknown[] = [];
  const choice: HelperChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
  const deps: HydratedSearchDeps = {
    chooseRanker: () => choice,
    runRanker: async () => ({ ok: false, reason: "not used", latencyMs: 0 }),
    attachedToolNames: async () => new Set(state.attached),
    workspaces: async () => new Map(),
    memorySpaceRoots: () => [],
    explanations: () => new Set(),
    log: (entry) => logs.push(entry),
    judgeGroup: async (group, _brief, keyed) => {
      if (failGroups.has(group)) {
        return { ok: false, reason: "the judge timed out", latencyMs: 3000 };
      }
      const scores = new Map<string, number>();
      for (const { key, candidate } of keyed) {
        const score = SCORES[candidate.id];
        if (score !== undefined) {
          scores.set(key, score);
        }
      }
      return { ok: true, scores, model: "jev-1.13.0", latencyMs: 120, inputTokens: 800, outputTokens: 0 }; // secret-scan-ok: token counts
    },
    alreadyHave: async () =>
      alreadyHaveFrom({ hydrated: state.record, loadedTools: state.attached }, state.compactionCount),
    recordHydrated: async (additions) => {
      state.record = mergeHydratedRecord(state.record, state.compactionCount, additions);
    },
    loadSkill: async (name) => {
      if (name === "schedule-router") {
        return { body: SKILL_BODY, digest: "d-schedule" };
      }
      if (name === "huge-skill") {
        return { body: HUGE_BODY, digest: "d-huge" };
      }
      return null;
    },
    readSpan: async (c) => (c.id === NOTE_ID ? { text: NOTE_TEXT, digest: "d-note", reference: NOTE_ID } : null),
    attachTools: async (names) => {
      state.attached.push(...names);
      return { attached: names.map((name) => ({ name, description: "Schedule a recurring job." })), refused: [] };
    },
    attachableTools: async () => null,
  };
  return { deps, state, failGroups, logs };
}

const CTX = { agentId: "main", workspaceDir: "/tmp/ws" };
const PARAMS = { brief: "set up a daily sales post", keywords: "telegram schedule" };

async function searchResult(h: Harness, params: Record<string, unknown> = {}): Promise<HydratedSearchResult> {
  const options = readHydrateOptions(params);
  return handleHydratedSearch(CTX, { ...PARAMS, ...params }, PARAMS.brief, options, h.deps);
}

/** The text the agent reads: the result's one content block. */
async function search(h: Harness, params: Record<string, unknown> = {}): Promise<string> {
  const result = await searchResult(h, params);
  expect(result.content).toHaveLength(1);
  return result.content[0].text;
}

/** The hydrate extra of the last log line. */
function lastPlan(h: Harness): HydrateLogExtra {
  const entry = h.logs.at(-1) as { hydrate?: HydrateLogExtra };
  if (!entry.hydrate) {
    throw new Error("the last search logged no plan");
  }
  return entry.hydrate;
}

beforeEach(() => {
  stubs.sent = CANDIDATES;
  stubs.refused = undefined;
  stubs.lastSkillsCap = undefined;
});

describe("the log line of a hydrated search", () => {
  it("counts what was found and shown, and names no title, path or id", async () => {
    const title = "Zanzibar wedding seating plan";
    stubs.sent = [
      ...CANDIDATES,
      candidate("file", `${PRIVATE_FILE}:1-9`, title, { fileKey: PRIVATE_FILE, names: [title] }),
      candidate("agent", "seating-helper", "An agent the judge leaves out of its answer."),
    ];
    const h = harness();
    h.deps.readSpan = async () => {
      throw new Error(`could not open ${PRIVATE_FILE}`);
    };
    await search(h);

    const plan = lastPlan(h);
    // The record in memory does name them, and a problem quotes the path.
    expect(plan.decisions.map((d) => d.id)).toContain(`${PRIVATE_FILE}:1-9`);
    expect(plan.problems?.join()).toContain(PRIVATE_FILE);
    const line = searchLogLine(h.logs.at(-1) as HydratedSearchLog);
    const written = JSON.stringify(line);
    for (const { id, label } of stubs.sent) {
      expect(written).not.toContain(id);
      expect(written).not.toContain(label);
    }
    expect(written).not.toMatch(/zanzibar/i);

    const kinds = Object.values(line.kinds);
    expect(kinds.reduce((sum, kind) => sum + kind.found, 0)).toBe(stubs.sent.length);
    expect(line.kinds.agent).toEqual({ found: 1, shown: 0, notShown: { unanswered: 1 } });
    expect(kinds.reduce((sum, kind) => sum + kind.shown, 0)).toBe(plan.decisions.filter((d) => d.shown).length);
    expect(line.kinds.skill?.shown).toBeGreaterThan(0);
    expect(line).toMatchObject({ search: "hydrated", outcome: "ranked", model: "jev-1.13.0", latencyMs: 120 });
    expect(line.hydrate?.actions).toMatchObject({ attach: 1 });
  });
});

describe("a fresh chat's first search", () => {
  it("returns the skill in full, the note's span, the tool attached, and pointers for the rest", async () => {
    const h = harness();
    const out = await search(h);
    expect(out).toContain("## schedule-router/SKILL.md");
    expect(out).toContain(SKILL_BODY);
    expect(out).toContain(`## ${NOTE_ID}`);
    expect(out).toContain(NOTE_TEXT);
    expect(out).toContain("## Tools attached");
    expect(out).toContain("- cron:");
    expect(h.state.attached).toEqual(["cron"]);
    // The chat is a pointer; the lower-band skill is a pointer; neither is inlined.
    expect(out).toContain("agent:main:aa:chat-1@12");
    expect(out).toContain("coding-router");
    expect(out).not.toContain("## coding-router/SKILL.md");
  });

  it("holds the budget: a strong skill too large for the aim is a pointer with its size, said in the account line", async () => {
    const h = harness();
    const out = await search(h);
    expect(out).not.toContain("## huge-skill/SKILL.md");
    expect(out).toMatch(/huge-skill.*70 kB/);
    expect(out.split("\n")[0]).toMatch(/left/);
  });

  it("shows nothing twice: an inlined skill is not also a pointer row", async () => {
    const h = harness();
    const out = await search(h);
    const alsoFound = out.slice(out.indexOf("## Also found"));
    expect(alsoFound).not.toContain("schedule-router");
    expect(out.split("## schedule-router/SKILL.md").length).toBe(2);
  });

  it("records what it inlined, with the digests, under the session's compaction count, a note by its span", async () => {
    const h = harness();
    await search(h);
    expect(h.state.record).toEqual({
      compactionCount: 0,
      skills: { "schedule-router": "d-schedule" },
      notes: { [NOTE_ID]: "d-note" },
    });
  });

  it("carries the tools it attached as tools_load's marker, outside the text the agent reads", async () => {
    const h = harness();
    const result = await searchResult(h);
    // The live attach reads this to make cron callable in this run
    // (agents/pi-embedded-runner/live-tool-attach.context-search.test.ts).
    expect(result.addedToolNames).toEqual(["cron"]);
    expect(result.details).toEqual({ status: "ok" });
    expect(result.content[0].text).not.toContain("addedToolNames");
  });

  it("names a tool the session had loaded already as present, not added", async () => {
    const h = harness();
    h.deps.attachTools = async (names) => ({
      attached: names.map((name) => ({ name, description: "Schedule a recurring job." })),
      refused: [],
      alreadyPresent: [...names],
    });
    const result = await searchResult(h);
    expect(result.addedToolNames).toBeUndefined();
    expect(result.details).toEqual({ status: "ok", alreadyPresent: ["cron"] });
  });

  it("carries no marker when it attached nothing", async () => {
    const h = harness();
    const result = await searchResult(h, { attach: ["skills", "memory"] });
    expect(result.addedToolNames).toBeUndefined();
    expect(result.details).toEqual({ status: "ok" });
  });
});

describe("the pointer rows", () => {
  const many = () =>
    Array.from({ length: 14 }, (_, i) => candidate("chat", `agent:main:aa:chat-${i}@1`, `Chat number ${i}.`));

  beforeEach(() => {
    stubs.sent = [...CANDIDATES, ...many()];
    for (let i = 0; i < 14; i += 1) {
      SCORES[`agent:main:aa:chat-${i}@1`] = 0.72 - i / 1000;
    }
  });

  /** The rows under "## Also found", up to the blank line that ends them. */
  function alsoFound(out: string): string[] {
    const at = out.indexOf("## Also found");
    if (at < 0) {
      return [];
    }
    const rest = out.slice(at).split("\n").slice(1);
    const end = rest.indexOf("");
    return end < 0 ? rest : rest.slice(0, end);
  }

  it("are at most ten by default, best first, and the plan counts the rest", async () => {
    const h = harness();
    const out = await search(h);
    const rows = alsoFound(out);
    expect(rows).toHaveLength(10);
    // The best pointer is the strong skill left for size, then the chats best first.
    expect(rows[0]).toContain("huge-skill");
    expect(rows.slice(1).every((row) => row.includes("chat-"))).toBe(true);
    expect(out).toContain("chat-0@1");
    expect(out).not.toContain("chat-13@1");
    // 14 chats, the first chat, the lower-band skill and the skill left for
    // size: 17 rows, 10 shown.
    expect(lastPlan(h).pointersNotShown).toBe(7);
  });

  it("follow the caller's limit, and a limit under 1 shows none", async () => {
    const h = harness();
    const out = await search(h, { limit: 3 });
    expect(alsoFound(out)).toHaveLength(3);
    expect(lastPlan(h).pointersNotShown).toBe(14);

    const none = await search(harness(), { limit: 0 });
    expect(none).not.toContain("## Also found");
    // The inlined bodies and the attached tool are not pointer rows: they still come.
    expect(none).toContain("## schedule-router/SKILL.md");
  });
});

describe("a second search in the same window", () => {
  it("returns none of what the session has and names it in the account line", async () => {
    const h = harness();
    await search(h);
    const out = await search(h);
    expect(out).not.toContain("## schedule-router/SKILL.md");
    expect(out).not.toContain(NOTE_TEXT);
    expect(out.split("\n")[0]).toMatch(/already/);
    expect(out.split("\n")[0]).toContain("schedule-router");
    // The tool stays attached; nothing attaches twice.
    expect(h.state.attached).toEqual(["cron"]);
  });

  it("returns a named item again when asked with refresh", async () => {
    const h = harness();
    await search(h);
    const out = await search(h, { refresh: ["schedule-router"] });
    expect(out).toContain("## schedule-router/SKILL.md");
    expect(out).not.toContain(NOTE_TEXT);
  });

  it("returns a note again when refreshed by the reference its header showed", async () => {
    const h = harness();
    expect(await search(h)).toContain(`## ${NOTE_ID}`);
    const out = await search(h, { refresh: [NOTE_ID] });
    expect(out).toContain(`## ${NOTE_ID}`);
    expect(out).toContain(NOTE_TEXT);
  });

  it("holds the span it inlined, not the file: another span of the same file still comes", async () => {
    const h = harness();
    await search(h);
    const other = "/data/notes/sales.md:200-260";
    stubs.sent = [
      ...CANDIDATES,
      candidate("note", other, "Refund figures come from the payments export.", { fileKey: "/data/notes/sales.md" }),
    ];
    SCORES[other] = 0.73;
    const readSpan = h.deps.readSpan;
    h.deps.readSpan = async (c) =>
      c.id === other ? { text: "Refunds post at 09:00.", digest: "d-other", reference: other } : readSpan(c);
    const out = await search(h);
    expect(out).toContain(`## ${other}`);
    expect(out).not.toContain(NOTE_TEXT);
    expect(out.split("\n")[0]).toContain(NOTE_ID);
  });

  it("points at a refreshed note it could not read again, rather than dropping it", async () => {
    const h = harness();
    await search(h);
    // The fan-out knew the note's size, so the selector would inline it if
    // the fetch were skipped; the read fails, and the note must still show.
    stubs.sent = CANDIDATES.map((c) => (c.id === NOTE_ID ? { ...c, sizeBytes: 3_000 } : c));
    h.deps.readSpan = async () => null;
    const out = await search(h, { refresh: [NOTE_ID] });
    expect(out).not.toContain(`## ${NOTE_ID}`);
    expect(out.slice(out.indexOf("## Also found"))).toContain(NOTE_ID);
  });
});

describe("after a compaction", () => {
  it("attaches the skills and notes again, since the window lost them", async () => {
    const h = harness();
    await search(h);
    h.state.compactionCount = 1;
    const out = await search(h);
    expect(out).toContain("## schedule-router/SKILL.md");
    expect(out).toContain(NOTE_TEXT);
    expect(h.state.record?.compactionCount).toBe(1);
  });
});

describe("the whole catalogue", () => {
  it("lets the judge pick a skill the keyword strands never found", async () => {
    const h = harness();
    h.deps.catalogue = async () => [
      {
        provider: "skills",
        path: "/skills/telegram-bot/SKILL.md",
        snippet: "Telegram bots",
        rank: {
          name: "telegram-bot",
          description: "Telegram bots.",
          summary: "Sending to a Telegram bot.",
          sizeBytes: 60,
        },
      },
    ];
    SCORES["telegram-bot"] = 0.9;
    const loadSkill = h.deps.loadSkill;
    h.deps.loadSkill = async (name) =>
      name === "telegram-bot"
        ? { body: "# Telegram bot\n\nSend with telegram_send.", digest: "d-tg" }
        : loadSkill(name);
    try {
      const out = await search(h);
      expect(out).toContain("## telegram-bot/SKILL.md");
      expect(out).toContain("Send with telegram_send.");
      // The strands' own hit for the same skill is not judged twice.
      expect(out).toContain("## schedule-router/SKILL.md");
      expect(out.split("schedule-router").length).toBeGreaterThan(1);
    } finally {
      delete SCORES["telegram-bot"];
    }
  });

  it("is not read for a pointers-only call", async () => {
    const h = harness();
    let asked = false;
    h.deps.catalogue = async () => {
      asked = true;
      return [];
    };
    await search(h, { attach: [] });
    expect(asked).toBe(false);
  });

  /** Same catalogue fixture across twins: only the chosen ranker differs. */
  async function runWithCatalogue(choice: HelperChoice) {
    const h = harness();
    let asked = false;
    const chooseRanker = vi.fn(() => choice);
    h.deps.chooseRanker = chooseRanker;
    h.deps.catalogue = async () => {
      asked = true;
      return [
        {
          provider: "skills",
          path: "/skills/telegram-bot/SKILL.md",
          snippet: "Telegram bots",
          rank: {
            name: "telegram-bot",
            description: "Telegram bots.",
            sizeBytes: 60,
          },
        },
        {
          provider: "tools",
          type: "player-one",
          path: "extra_tool",
          snippet: "Extra catalogue-only tool",
          rank: {
            name: "extra_tool",
            description: "Extra catalogue-only tool.",
            sizeBytes: 80,
          },
        },
      ];
    };
    SCORES["telegram-bot"] = 0.9;
    SCORES["extra_tool"] = 0.9;
    const loadSkill = h.deps.loadSkill;
    h.deps.loadSkill = async (name) =>
      name === "telegram-bot"
        ? { body: "# Telegram bot\n\nSend with telegram_send.", digest: "d-tg" }
        : loadSkill(name);
    try {
      const out = await search(h);
      return { out, asked, attached: h.state.attached, chooseCalls: chooseRanker.mock.calls.length };
    } finally {
      delete SCORES["telegram-bot"];
      delete SCORES["extra_tool"];
    }
  }

  it("is skipped on the Player One plan's own model with no cheaper judge, judging up to 30 strand skill hits", async () => {
    const result = await runWithCatalogue({
      kind: "chat",
      provider: "player-one-trial",
      model: "player-one-ai",
      step: "session",
    });
    expect(result.asked).toBe(false);
    expect(result.chooseCalls).toBe(1);
    expect(stubs.lastSkillsCap).toBe(TRIAL_SKILLS_CAP);
    expect(result.out).not.toContain("telegram-bot");
    expect(result.attached).not.toContain("extra_tool");
    // Keyword and memory strand hits are still judged and hydrated.
    expect(result.out).toContain("## schedule-router/SKILL.md");
    expect(result.out).toContain(NOTE_TEXT);
    expect(result.attached).toContain("cron");
  });

  it.each<[string, HelperChoice]>([
    ["a connected decision model", { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" }],
    [
      "a connected cheaper chat judge",
      { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" },
    ],
  ])("is still read when a cheaper judge is connected (%s)", async (_label, choice) => {
    const result = await runWithCatalogue(choice);
    expect(result.asked).toBe(true);
    expect(result.chooseCalls).toBe(1);
    expect(stubs.lastSkillsCap).toBeUndefined();
    expect(result.out).toContain("## telegram-bot/SKILL.md");
    expect(result.attached).toContain("extra_tool");
  });

  it.each<[string, HelperChoice]>([
    ["a direct provider account", { kind: "chat", provider: "anthropic", model: "claude-sonnet-5-6", step: "session" }],
    [
      "a paid Player One Provider account",
      { kind: "chat", provider: "player-one-provider", model: "claude-sonnet-5-6", step: "session" },
    ],
  ])("is still read on another account's own model (%s)", async (_label, choice) => {
    const result = await runWithCatalogue(choice);
    expect(result.asked).toBe(true);
    expect(result.chooseCalls).toBe(1);
    expect(stubs.lastSkillsCap).toBeUndefined();
    expect(result.out).toContain("## telegram-bot/SKILL.md");
    expect(result.attached).toContain("extra_tool");
  });
});

describe("the switches", () => {
  it("attach limited to tools makes every skill and note a pointer", async () => {
    const h = harness();
    const out = await search(h, { attach: ["tools"] });
    expect(out).toContain("## Tools attached");
    expect(out).not.toContain("## schedule-router/SKILL.md");
    expect(out).not.toContain(NOTE_TEXT);
    expect(out).toContain("schedule-router");
    expect(h.state.record).toBeUndefined();
  });

  it("a smaller budget leaves the skill as a pointer for size", async () => {
    const h = harness();
    const out = await search(h, { budget: 20 });
    expect(out).not.toContain("## schedule-router/SKILL.md");
    expect(out).toContain("schedule-router");
  });
});

describe("when a group's judge fails", () => {
  it("the other groups still come, and the failed one is named", async () => {
    const h = harness();
    h.failGroups.add("memory");
    const out = await search(h);
    expect(out).toContain("## schedule-router/SKILL.md");
    expect(out).not.toContain(NOTE_TEXT);
    expect(out).toMatch(/memory/);
  });

  it("a failed call of a split group is counted and named, and the group's answered calls still place", async () => {
    const h = harness();
    const judge = h.deps.judgeGroup;
    h.deps.judgeGroup = async (group, brief, keyed) => {
      const run = await judge(group, brief, keyed);
      return group === "memory" && run.ok
        ? { ...run, parts: 2, failedParts: 1, partFailure: "the judge timed out" }
        : run;
    };
    const out = await search(h);
    expect(out).toContain(NOTE_TEXT);
    expect(lastPlan(h).failedGroups).toEqual([
      { group: "memory", reason: "the judge timed out", parts: 2, failedParts: 1 },
    ]);
    expect(out.split("\n")[0]).toContain("memory");
  });

  it("when every group times out, returns nothing ranked and offers raw: true as an explicit option", async () => {
    const h = harness();
    const timeoutReason = "could not reach TypeSafe: The operation was aborted due to timeout";
    h.deps.judgeGroup = async () => ({ ok: false, reason: timeoutReason, latencyMs: 3000 });
    const out = await search(h);
    expect(out).toBe(
      [
        `context_search: judging failed (skills: ${timeoutReason}; tools: ${timeoutReason}; memory: ${timeoutReason}; text: ${timeoutReason}). Nothing returned.`,
        RAW_RETRY_AFTER_FAILURE_LINE,
      ].join("\n"),
    );
    expect(out).not.toContain(SKILL_BODY);
    expect(out).not.toContain(NOTE_TEXT);
    expect(h.state.attached).toEqual([]);
    expect(classifyContextSearchCall({ ...PARAMS, raw: true })).toEqual({ mode: "raw" });
  });

  it("when every group fails on credits, returns nothing returned with plain-words cause (D-594d31b8a648)", async () => {
    const h = harness();
    h.deps.judgeGroup = async () => ({
      ok: false,
      reason: "the decision model's account is out of credits",
      latencyMs: 200,
    });
    const out = await search(h);
    expect(out).toBe(
      [
        "context_search: judging failed (skills: the decision model's account is out of credits; tools: the decision model's account is out of credits; memory: the decision model's account is out of credits; text: the decision model's account is out of credits). Nothing returned.",
        RAW_RETRY_AFTER_FAILURE_LINE,
      ].join("\n"),
    );
    expect(out).not.toContain(SKILL_BODY);
    expect(h.state.attached).toEqual([]);
  });

  it("when no ranker is available, returns nothing and offers raw: true for a searchable request", async () => {
    const h = harness();
    h.deps.chooseRanker = () => null;
    h.deps.noRankerReason = () => "no judgement or chat model is available to rank";
    const out = await search(h);
    expect(out).toBe(
      [
        "context_search: judging failed (no judgement or chat model is available to rank). Nothing returned.",
        RAW_RETRY_AFTER_FAILURE_LINE,
      ].join("\n"),
    );
    expect(h.state.attached).toEqual([]);
  });

  it("omits the raw: true offer when the request has neither query nor keywords", async () => {
    const h = harness();
    for (const group of ["skills", "tools", "memory", "text", "other"]) {
      h.failGroups.add(group);
    }
    const result = await handleHydratedSearch(
      CTX,
      { brief: PARAMS.brief },
      PARAMS.brief,
      readHydrateOptions({}),
      h.deps,
    );
    const out = result.content[0].text;
    expect(out).toMatch(/^context_search: judging failed \(.+\)\. Nothing returned\.$/);
    expect(out).not.toContain("raw: true");
    expect(h.state.attached).toEqual([]);
  });

  it("when no candidates match, preserves empty-result semantics without judging failure or raw hint", async () => {
    stubs.sent = [];
    const h = harness();
    const out = await search(h);
    expect(out).not.toContain("judging failed");
    expect(out).not.toContain(RAW_RETRY_AFTER_FAILURE_LINE);
    expect(h.state.attached).toEqual([]);
  });

  it("when source access is refused, preserves the refusal without judging failure or raw hint", async () => {
    stubs.refused = "context_search: source fold:private is not accessible to this chat.";
    const h = harness();
    const out = await search(h);
    expect(out).toBe(stubs.refused);
    expect(out).not.toContain("judging failed");
    expect(out).not.toContain("raw: true");
    expect(h.state.attached).toEqual([]);
  });
});

describe("when one stage or item fails", () => {
  it("a skill that throws on load is a pointer named in the account line, and the rest still come", async () => {
    const h = harness();
    const load = h.deps.loadSkill;
    h.deps.loadSkill = async (name) => {
      if (name === "schedule-router") {
        throw new Error("invalid_project_skill_name");
      }
      return load(name);
    };
    const out = await search(h);
    expect(out.split("\n")[0]).toContain("skill schedule-router could not be read (invalid_project_skill_name)");
    expect(out).not.toContain("## schedule-router/SKILL.md");
    expect(out).toContain("schedule-router");
    expect(out).toContain(NOTE_TEXT);
    expect(h.state.attached).toEqual(["cron"]);
    expect(lastPlan(h).problems).toHaveLength(1);
  });

  it("a note whose span read throws is named, and the skill still inlines", async () => {
    const h = harness();
    h.deps.readSpan = async () => {
      throw new Error("fold timed out");
    };
    const out = await search(h);
    expect(out.split("\n")[0]).toContain(`note ${NOTE_ID} could not be read (fold timed out)`);
    expect(out).toContain(SKILL_BODY);
  });

  it("an attach that throws refuses the tools with the reason, and the bodies still inline", async () => {
    const h = harness();
    h.deps.attachTools = async () => {
      throw new Error("registry unavailable");
    };
    const result = await searchResult(h);
    const out = result.content[0].text;
    expect(out).toContain("- cron: not attached, the attach failed (registry unavailable)");
    expect(out).toContain(SKILL_BODY);
  });

  it("a catalogue that throws leaves the keyword hits judged and says so", async () => {
    const h = harness();
    h.deps.catalogue = async () => {
      throw new Error("index locked");
    };
    const out = await search(h);
    expect(out.split("\n")[0]).toContain("catalogue could not be read");
    expect(out).toContain(SKILL_BODY);
  });

  it("a record that cannot be read or written is named, and the result still comes", async () => {
    const h = harness();
    h.deps.alreadyHave = async () => {
      throw new Error("store busy");
    };
    h.deps.recordHydrated = async () => {
      throw new Error("store busy");
    };
    const out = await search(h);
    expect(out.split("\n")[0]).toContain("already has could not be read");
    expect(out.split("\n")[0]).toContain("could not be recorded");
    expect(out).toContain(SKILL_BODY);
  });

  it("a judge that throws is that group unjudged, not the whole search", async () => {
    const h = harness();
    const judge = h.deps.judgeGroup;
    h.deps.judgeGroup = async (group, brief, keyed) => {
      if (group === "memory") {
        throw new Error("socket hang up");
      }
      return judge(group, brief, keyed);
    };
    const out = await search(h);
    expect(out).toContain(SKILL_BODY);
    expect(out.split("\n")[0]).toContain("memory went unjudged (socket hang up)");
  });
});

describe("tools a skill declares", () => {
  function withDeclaredTools(h: Harness): void {
    const load = h.deps.loadSkill;
    h.deps.loadSkill = async (name) => {
      const loaded = await load(name);
      return loaded && name === "schedule-router" ? { ...loaded, tools: ["oc_cron", "cron"] } : loaded;
    };
  }

  it("attach with the skill when it inlines, in the same call", async () => {
    const h = harness();
    withDeclaredTools(h);
    const out = await search(h);
    expect(out).toContain("## schedule-router/SKILL.md");
    expect(h.state.attached).toEqual(expect.arrayContaining(["cron", "oc_cron"]));
    // Named once even when the judge also attached it.
    expect(h.state.attached.filter((name) => name === "cron")).toHaveLength(1);
  });

  it("stay out when the caller keeps tools out of the result", async () => {
    const h = harness();
    withDeclaredTools(h);
    await search(h, { attach: ["skills", "memory"] });
    expect(h.state.attached).toEqual([]);
  });

  it("stay out when the skill is only a pointer", async () => {
    const h = harness();
    const load = h.deps.loadSkill;
    h.deps.loadSkill = async (name) => {
      const loaded = await load(name);
      return loaded && name === "huge-skill" ? { ...loaded, tools: ["oc_cron"] } : loaded;
    };
    const out = await search(h);
    expect(out).not.toContain("## huge-skill/SKILL.md");
    expect(h.state.attached).not.toContain("oc_cron");
  });
});
