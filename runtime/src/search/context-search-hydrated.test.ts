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
}));

vi.mock("./context-search-ranked.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-ranked.js")>()),
  gatherRankedCandidates: async () => ({
    kind: "candidates",
    fan: fakeFan(),
    sent: stubs.sent,
    overBudget: [],
    unjudgeable: [],
    notSearched: null,
  }),
}));

import { handleHydratedSearch, type HydratedSearchDeps } from "./context-search-hydrated.js";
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
    pinned: false,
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
const SCORES: Record<string, number> = {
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
  const choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "default" } as HelperChoice;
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

async function search(h: Harness, params: Record<string, unknown> = {}): Promise<string> {
  const options = readHydrateOptions(params);
  return handleHydratedSearch(CTX, { ...PARAMS, ...params }, PARAMS.brief, options, h.deps);
}

beforeEach(() => {
  stubs.sent = CANDIDATES;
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

  it("records what it inlined, with the digests, under the session's compaction count", async () => {
    const h = harness();
    await search(h);
    expect(h.state.record).toEqual({
      compactionCount: 0,
      skills: { "schedule-router": "d-schedule" },
      notes: { "/data/notes/sales.md": "d-note" },
    });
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

  it("when every group fails, the result says judging failed and returns nothing", async () => {
    const h = harness();
    for (const group of ["skills", "tools", "memory", "text", "other"]) {
      h.failGroups.add(group);
    }
    const out = await search(h);
    expect(out).toMatch(/judging failed/);
    expect(h.state.attached).toEqual([]);
  });
});
