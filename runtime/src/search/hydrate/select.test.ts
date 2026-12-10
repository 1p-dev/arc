/**
 * The default selector, `ranked-walk` (sections/02-the-budget.md, "The
 * selector"): one ranking walked best first, the aim and the tolerant
 * ceiling, the soft shares as a lean, whole skills, notes whole or in part,
 * what the session has, the lower band, groups switched off, the tools' count.
 */
import { describe, expect, it } from "vitest";
import type { Candidate, CandidateKind } from "../context-search-candidates.js";
import {
  EMPTY_ALREADY_HAVE,
  groupOfKind,
  HYDRATE_NOTE_LIMITS,
  HYDRATE_SOFT_SHARES,
  resolveHydrateSelector,
  type AttachableGroup,
  type HydratePlan,
  type JudgedCandidate,
  type SelectorInput,
} from "./plan.js";
import { isDiscoverySkill, rankedWalk } from "./select.js";

function item(kind: CandidateKind, id: string, probability: number, sizeBytes = 0, extra: Partial<Candidate> = {}) {
  const candidate: Candidate = {
    kind,
    id,
    label: id,
    text: id,
    source: "test",
    sources: ["test"],
    budgetSource: "test",
    ...extra,
  };
  return { candidate, probability, sizeBytes, group: groupOfKind(kind) } satisfies JudgedCandidate;
}

const skill = (id: string, probability: number, size: number) => item("skill", id, probability, size);
const note = (id: string, probability: number, size: number) => item("memory", id, probability, size);
const tool = (id: string, probability: number) => item("tool", id, probability);

function walk(judged: JudgedCandidate[], overrides: Partial<SelectorInput> = {}): HydratePlan {
  return rankedWalk({
    judged,
    budget: { aimBytes: 50_000, ceilingBytes: 60_000, toleranceBytes: 4_000 },
    already: EMPTY_ALREADY_HAVE,
    attach: new Set<AttachableGroup>(["skills", "tools", "memory"]),
    refresh: new Set(),
    attachable: null,
    thresholds: { upper: 0.7, lower: 0.5 },
    shares: HYDRATE_SOFT_SHARES,
    ...overrides,
  });
}

/** Each decision as `action reason bytes`, by id. */
function placed(plan: HydratePlan): Record<string, string> {
  return Object.fromEntries(
    plan.decisions.map((d) => [d.judged.candidate.id, `${d.action} ${d.reason} ${d.bytes}`] as const),
  );
}

describe("ranked-walk with a source the call named", () => {
  const named = (id: string, probability: number, size: number) =>
    item("memory", id, probability, size, { named: true });
  const tight = { budget: { aimBytes: 10_000, ceilingBytes: 12_000, toleranceBytes: 0 } };

  it("walks the named source's items first, so they take the room, then the rest best first", () => {
    const plan = walk([note("other", 0.94, 6_000), named("asked", 0.9, 6_000), named("asked-2", 0.87, 3_000)], tight);
    expect(plan.decisions.map((d) => d.judged.candidate.id)).toEqual(["asked", "asked-2", "other"]);
    expect(placed(plan)).toEqual({
      asked: "inline fits 6000",
      "asked-2": "inline fits 3000",
      other: "pointer over-aim 0",
    });
    // The account's top is the best score, wherever it sits in the walk.
    expect(plan.account.topProbability).toBe(0.94);
  });

  it("walks by score alone when nothing is named", () => {
    const plan = walk([note("other", 0.94, 6_000), note("asked", 0.9, 6_000), note("asked-2", 0.87, 3_000)], tight);
    expect(placed(plan)["asked-2"]).toBe("pointer over-aim 0");
  });

  it("does not let a named note yield its share to a rival from a source the call did not name", () => {
    // Two 8 kB notes pass memory's 15 kB share; a skill close behind competes.
    const rival = skill("s", 0.88, 1_000);
    expect(placed(walk([named("a", 0.9, 8_000), named("b", 0.89, 8_000), rival])).b).toBe("inline fits 8000");
    // The same notes from a source nobody named lean to the skill, as before.
    expect(placed(walk([note("a", 0.9, 8_000), note("b", 0.89, 8_000), rival])).b).toBe("pointer over-share 0");
  });
});

describe("ranked-walk", () => {
  it("is the registered default", () => {
    expect(resolveHydrateSelector()).toBe(rankedWalk);
    expect(resolveHydrateSelector("no-such-selector")).toBe(rankedWalk);
  });

  it("walks one ranking best first across areas, whatever order the judged arrive in", () => {
    const plan = walk([note("n", 0.8, 1_000), skill("s", 0.95, 1_000), tool("t", 0.9)]);
    expect(plan.decisions.map((d) => d.judged.candidate.id)).toEqual(["s", "t", "n"]);
    expect(plan.account).toMatchObject({ candidateCount: 3, topProbability: 0.95, usedBytes: 2_000, aimBytes: 50_000 });
  });

  describe("aim, ceiling and tolerance", () => {
    it("lets one item straddle the aim, then inlines nothing more", () => {
      const plan = walk([
        skill("a", 0.95, 30_000),
        skill("b", 0.9, 18_000),
        skill("c", 0.85, 5_000),
        skill("d", 0.8, 1_000),
      ]);
      expect(placed(plan)).toMatchObject({
        a: "inline fits 30000",
        b: "inline fits 18000",
        c: "inline fits 5000",
        d: "pointer over-aim 0",
      });
      expect(plan.account.usedBytes).toBe(53_000);
      expect(plan.account.strongLeftForSize).toBe(1);
    });

    it("lets a whole item finish past the ceiling by the tolerance and not a byte more", () => {
      const exact = walk([skill("a", 0.95, 45_000), skill("b", 0.9, 19_000)]);
      expect(placed(exact).b).toBe("inline fits 19000");
      expect(exact.account.usedBytes).toBe(64_000);

      const over = walk([skill("a", 0.95, 45_000), skill("b", 0.9, 19_001), skill("c", 0.85, 4_000)]);
      expect(placed(over)).toMatchObject({ b: "pointer over-ceiling 0", c: "inline fits 4000" });
      expect(over.account.usedBytes).toBe(49_000);
    });

    it("never inlines an item larger than the ceiling and its tolerance", () => {
      const plan = walk([skill("huge", 0.99, 64_001)]);
      expect(placed(plan).huge).toBe("pointer over-ceiling 0");
      expect(plan.account).toMatchObject({ usedBytes: 0, strongLeftForSize: 1 });
    });

    it("inlines nothing with a zero aim, and still attaches tools", () => {
      const plan = walk([skill("s", 0.9, 100), note("n", 0.9, 100), tool("t", 0.9)], {
        budget: { aimBytes: 0, ceilingBytes: 0, toleranceBytes: 4_000 },
      });
      expect(placed(plan)).toEqual({ s: "pointer over-aim 0", n: "pointer over-aim 0", t: "attach fits 0" });
    });
  });

  describe("soft shares", () => {
    it("make an area past its share yield when another area competes at a similar probability", () => {
      const plan = walk([skill("a", 0.9, 25_000), skill("b", 0.88, 10_000), note("n", 0.87, 6_000)]);
      expect(placed(plan)).toMatchObject({
        a: "inline fits 25000",
        b: "pointer over-share 0",
        n: "inline fits 6000",
      });
      expect(plan.account.strongLeftForSize).toBe(1);
    });

    it("let an area take the room when nothing else competes", () => {
      const distant = walk([skill("a", 0.9, 25_000), skill("b", 0.88, 10_000), note("n", 0.8, 6_000)]);
      expect(placed(distant)).toMatchObject({ b: "inline fits 10000", n: "inline fits 6000" });

      const alone = walk([skill("a", 0.9, 25_000), skill("b", 0.88, 10_000), skill("c", 0.87, 10_000)]);
      expect(placed(alone)).toMatchObject({ b: "inline fits 10000", c: "inline fits 10000" });
    });

    it("count only rivals that can take part: not a chat, the lower band, a group switched off or what is had", () => {
      const rivals = [item("chat", "c", 0.87), note("low", 0.6, 1_000)];
      const plan = walk([skill("a", 0.9, 25_000), skill("b", 0.88, 10_000), ...rivals]);
      expect(placed(plan).b).toBe("inline fits 10000");

      const off = walk([skill("a", 0.9, 25_000), skill("b", 0.88, 10_000), note("n", 0.87, 1_000)], {
        attach: new Set<AttachableGroup>(["skills"]),
      });
      expect(placed(off).b).toBe("inline fits 10000");

      const had = walk([skill("a", 0.9, 25_000), skill("b", 0.88, 10_000), note("n", 0.87, 1_000)], {
        already: { ...EMPTY_ALREADY_HAVE, notes: new Set(["n"]) },
      });
      expect(placed(had).b).toBe("inline fits 10000");
    });

    it("cap tools at their count as a lean: past it a tool yields to a competing area, otherwise attaches", () => {
      const tools = Array.from({ length: 6 }, (_, index) => tool(`t${index}`, 0.9));
      const competing = walk([...tools, skill("s", 0.88, 1_000)]);
      expect(placed(competing)).toMatchObject({
        t4: "attach fits 0",
        t5: "pointer over-share 0",
        s: "inline fits 1000",
      });
      expect(competing.account.strongLeftForSize).toBe(0);

      const alone = walk(tools);
      expect(placed(alone).t5).toBe("attach fits 0");
    });
  });

  describe("tools", () => {
    it("attach only when the agent may load them", () => {
      const plan = walk([tool("allowed", 0.9), tool("forbidden", 0.9)], { attachable: new Set(["allowed"]) });
      expect(placed(plan)).toEqual({ allowed: "attach fits 0", forbidden: "pointer not-attachable 0" });
    });
  });

  describe("skills", () => {
    it("inline whole or not at all", () => {
      const plan = walk([skill("a", 0.95, 48_000), skill("b", 0.9, 20_000)]);
      expect(placed(plan).b).toBe("pointer over-ceiling 0");
      expect(plan.decisions.some((d) => d.judged.group === "skills" && d.action === "inline-part")).toBe(false);
    });

    it("are pointers when their body could not be fetched (size unknown), not counted as left for size", () => {
      const plan = walk([skill("s", 0.9, 0)]);
      expect(placed(plan).s).toBe("pointer size-unknown 0");
      expect(plan.account.strongLeftForSize).toBe(0);
    });
  });

  describe("notes", () => {
    it("inline whole when the span fits within the per-note ceiling", () => {
      const plan = walk([note("n", 0.9, HYDRATE_NOTE_LIMITS.ceilingBytes)]);
      expect(placed(plan).n).toBe(`inline fits ${HYDRATE_NOTE_LIMITS.ceilingBytes}`);
    });

    it("come in part, cut to the per-note ceiling, when the span is larger", () => {
      const plan = walk([note("big", 0.9, 12_000)]);
      expect(placed(plan).big).toBe(`inline-part note-ceiling ${HYDRATE_NOTE_LIMITS.ceilingBytes}`);
      expect(plan.account.usedBytes).toBe(HYDRATE_NOTE_LIMITS.ceilingBytes);
    });

    it("come in part cut to the room left under the aim", () => {
      const plan = walk([skill("s", 0.95, 45_000), note("big", 0.85, 12_000)]);
      expect(placed(plan).big).toBe("inline-part note-ceiling 5000");
      expect(plan.account.usedBytes).toBe(50_000);
    });

    it("come in part when the whole would pass the ceiling", () => {
      const plan = walk([skill("s", 0.95, 5_000), note("n", 0.9, 7_000)], {
        budget: { aimBytes: 10_000, ceilingBytes: 10_000, toleranceBytes: 0 },
      });
      expect(placed(plan).n).toBe("inline-part over-ceiling 5000");
    });

    it("are pointers when less than the minimum part is left", () => {
      const room = HYDRATE_NOTE_LIMITS.minPartBytes - 1;
      const plan = walk([skill("s", 0.95, 50_000 - room), note("big", 0.85, 12_000)]);
      expect(placed(plan).big).toBe("pointer over-aim 0");
      expect(plan.account.strongLeftForSize).toBe(1);
    });

    it("at the same probability land by size: the small one whole, the large one in part", () => {
      const plan = walk([note("small", 0.8, 2_000), note("large", 0.8, 30_000)]);
      expect(placed(plan)).toEqual({
        small: "inline fits 2000",
        large: `inline-part note-ceiling ${HYDRATE_NOTE_LIMITS.ceilingBytes}`,
      });
    });

    it("are pointers when the span could not be read", () => {
      expect(placed(walk([note("n", 0.9, 0)])).n).toBe("pointer size-unknown 0");
    });
  });

  describe("what the session has", () => {
    const already = {
      skills: new Set(["s"]),
      tools: new Set(["t"]),
      notes: new Set(["/space/memory/a.md:3-9"]),
    };
    const had = () => [
      skill("s", 0.9, 1_000),
      tool("t", 0.9),
      item("memory", "/space/memory/a.md:3-9", 0.9, 1_000, { fileKey: "/space/memory/a.md" }),
    ];

    it("is left out whatever its size, and counted", () => {
      const plan = walk(had(), { already });
      expect(Object.values(placed(plan))).toEqual([
        "have already-loaded 0",
        "have already-loaded 0",
        "have already-loaded 0",
      ]);
      expect(plan.account).toMatchObject({ alreadyHad: 3, usedBytes: 0 });
    });

    it("holds a note's span, not its file: another span of the same file still comes", () => {
      const other = item("memory", "/space/memory/a.md:200-260", 0.9, 1_000, { fileKey: "/space/memory/a.md" });
      const plan = walk([...had(), other], { already });
      expect(placed(plan)["/space/memory/a.md:3-9"]).toBe("have already-loaded 0");
      expect(placed(plan)["/space/memory/a.md:200-260"]).toBe("inline fits 1000");
    });

    it("comes again when named in refresh, by name or by the reference the header shows", () => {
      const plan = walk(had(), { already, refresh: new Set(["s", "/space/memory/a.md:3-9"]) });
      expect(placed(plan)).toEqual({
        s: "inline fits 1000",
        t: "have already-loaded 0",
        "/space/memory/a.md:3-9": "inline fits 1000",
      });
    });

    it("comes again, every span of it, when its file's path is named in refresh", () => {
      const plan = walk(had(), { already, refresh: new Set(["/space/memory/a.md"]) });
      expect(placed(plan)["/space/memory/a.md:3-9"]).toBe("inline fits 1000");
      expect(placed(plan).s).toBe("have already-loaded 0");
    });
  });

  describe("bands and groups", () => {
    it("leaves out what is under the lower threshold and points at the lower band whatever the room", () => {
      const plan = walk([skill("mid", 0.6, 100), note("low", 0.4, 100)]);
      expect(placed(plan)).toEqual({ mid: "pointer lower-band 0", low: "below below-threshold 0" });
      expect(plan.account.strongLeftForSize).toBe(0);
    });

    it("points at a group the caller switched off", () => {
      const plan = walk([skill("s", 0.9, 100), note("n", 0.9, 100), tool("t", 0.9)], {
        attach: new Set<AttachableGroup>(["tools"]),
      });
      expect(placed(plan)).toEqual({ s: "pointer group-off 0", n: "pointer group-off 0", t: "attach fits 0" });
    });

    it("points at kinds that are never inlined, saying so", () => {
      const plan = walk([item("chat", "chat:main/aa/1", 0.95), item("agent", "helper", 0.9)]);
      expect(Object.values(placed(plan))).toEqual(["pointer pointer-only 0", "pointer pointer-only 0"]);
    });
  });

  it("accounts for an empty ranking", () => {
    expect(walk([]).account).toEqual({
      candidateCount: 0,
      topProbability: null,
      strongLeftForSize: 0,
      alreadyHad: 0,
      usedBytes: 0,
      aimBytes: 50_000,
    });
  });
});

describe("skills that teach searching or loading", () => {
  it("are pointers however strong, and the task's own skill still inlines", () => {
    const plan = walk([skill("search-index", 0.9, 5_000), skill("panels", 0.8, 4_000)]);
    expect(placed(plan)["search-index"]).toBe("pointer pointer-only 0");
    expect(placed(plan)["panels"]).toMatch(/^inline /);
    expect(isDiscoverySkill("context-search-basics")).toBe(true);
    expect(isDiscoverySkill("website-builder")).toBe(false);
  });
});

describe("named-source below-threshold pointer rescue (T-1209)", () => {
  const namedFile = (id: string, probability: number, source = "fold:g1-orders-coop") =>
    item("file", id, probability, 2_000, { source, sources: [source], named: true });

  it("keeps up to floorRows pointers for a named source when unrelated rows clear lower and its rows fall in floor..lower", () => {
    const plan = walk(
      [
        tool("sandbox_search_get_file", 0.8),
        namedFile("f1", 0.44),
        namedFile("f2", 0.39),
        namedFile("f3", 0.32),
        namedFile("f4", 0.25),
        namedFile("f5", 0.15),
      ],
      { thresholds: { upper: 0.7, lower: 0.5, floor: 0.2, floorRows: 3 } },
    );
    expect(placed(plan)).toMatchObject({
      f1: "pointer below-threshold 0",
      f2: "pointer below-threshold 0",
      f3: "pointer below-threshold 0",
      f4: "below below-threshold 0",
      f5: "below below-threshold 0",
      sandbox_search_get_file: "attach fits 0",
    });
  });

  it("does not rescue below-threshold rows when the named source already cleared lower", () => {
    const plan = walk([namedFile("good", 0.6), namedFile("weak", 0.4)], {
      thresholds: { upper: 0.7, lower: 0.5, floor: 0.2, floorRows: 3 },
    });
    expect(placed(plan)).toMatchObject({
      good: "pointer lower-band 0",
      weak: "below below-threshold 0",
    });
  });
});
