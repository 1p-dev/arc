/**
 * A memory space beside its ref (Frank, 2026-11-20, from a live check on an
 * instance with 73 spaces, where every line named a space by
 * `arc://<host>/<uuid>` alone): the Searched, Not searched and Skipped lines
 * and a hit's label show its title, short, beside the ref, which stays the
 * thing to copy into `sources`; a long list still shows the first few and
 * counts the rest. Pure, over hand-made fan-outs.
 */

import { describe, expect, it } from "vitest";
import type { ContextSource, ContextSourceResourceSnapshot } from "../../context-sources/service.js";
import type { ContextSourceMemoryBinding } from "../../knowledge/context-source-resolver.js";
import { spaceLabel, titleBeside } from "../../memory-space-registry/space-label.js";
import type { Candidate } from "../context-search-candidates.js";
import type { FanOutRan } from "../context-search-fanout.js";
import { labelledEntry } from "../context-search-format.js";
import { memorySpaceTag, notSearchedNote, searchedNoteOf } from "../context-search-ranked.js";
import { spaceLabelsOf } from "./space-refs.js";

const OPS = "arc://arc.example.com/0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a02";
const RESEARCH = "arc://arc.example.com/0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a01";
const ARCHIVE = "arc://arc.example.com/0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a03";

function source(id: string, slug: string): ContextSource {
  return { id, type: "fold", name: slug, config: { slug, projectId: `${slug}-project` } } as ContextSource;
}

function binding(sourceId: string, title: string | undefined): ContextSourceMemoryBinding {
  return {
    sourceId,
    memoryId: sourceId,
    ...(title !== undefined ? { title } : {}),
    projectRelation: "direct",
    global: false,
    readAccess: true,
    writeAccess: false,
    searchAccess: true,
    primaryOwner: false,
    legacyNamedOverlay: false,
    legacyOwnerOverlay: false,
    ownerScoped: false,
    publicAudience: false,
    priority: 2,
  };
}

const SOURCE_REFS = new Map([
  ["src-ops", OPS],
  ["src-research", RESEARCH],
  ["src-archive", ARCHIVE],
  ["src-code", "fold:code-index"],
]);

const LABELS = spaceLabelsOf(
  {
    memories: [
      binding("src-ops", "Ops notes"),
      binding("src-research", "Research"),
      binding("src-archive", "Old archive"),
      binding("src-code", "Code index"),
    ],
  },
  SOURCE_REFS,
);

function fan(overrides: Partial<FanOutRan>): FanOutRan {
  return {
    kind: "ran",
    startTime: 0,
    buckets: [],
    skipped: [],
    strandRan: new Set(),
    strandReturnedRows: new Set(),
    rejectedLabels: [],
    backpressureSkips: 0,
    foldSources: [],
    trimmedSources: [],
    unusableSourceIds: [],
    searchedSourceCount: 0,
    foldRoots: new Map(),
    ignoredSourceIds: [],
    namedSourceIds: new Set(),
    sourceRefs: SOURCE_REFS,
    spaceLabels: LABELS,
    resourceSnapshot: { memories: [], workspaces: [], memoryProvenanceByFoldSlug: new Map() },
    ...overrides,
  };
}

describe("a space's title beside its ref", () => {
  it("is shown short, and the ref is left as it is", () => {
    expect(spaceLabel(OPS, "Ops notes")).toBe(`Ops notes (${OPS})`);
    const long = spaceLabel(OPS, "A very long title that goes on about everything the space has ever held");
    expect(long.endsWith(`… (${OPS})`)).toBe(true);
    expect(long.length).toBeLessThan(OPS.length + 45);
  });

  it("is left out where it adds nothing: no title, the name itself, or the id the ref ends in", () => {
    expect(spaceLabel(OPS, undefined)).toBe(OPS);
    expect(spaceLabel(OPS, "  ")).toBe(OPS);
    expect(spaceLabel("ops", "ops")).toBe("ops");
    expect(spaceLabel(OPS, "0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a02")).toBe(OPS);
    expect(spaceLabel("fold-space:notes-1", "notes-1")).toBe("fold-space:notes-1");
    expect(titleBeside("ops", "ops", OPS)).toBeNull();
  });

  it("never carries a control character or a line break out of a title", () => {
    expect(spaceLabel(OPS, "Ops\nnotes\u0007")).toBe(`Ops notes (${OPS})`);
  });

  it("is read for each memory space shown by its ref, never for a source shown by its tag", () => {
    expect(LABELS.get(OPS)).toBe(`Ops notes (${OPS})`);
    expect(LABELS.has("fold:code-index")).toBe(false);
    expect(spaceLabelsOf({ memories: [binding("src-ops", undefined)] }, SOURCE_REFS).size).toBe(0);
  });
});

describe("the lines that list memory spaces show each by its title beside its ref", () => {
  it("Searched", () => {
    const note = searchedNoteOf(
      fan({
        foldSources: [source("src-ops", "ops"), source("src-code", "code-index")],
        strandRan: new Set(["src-ops", "src-code"]),
      }),
      [],
    );
    expect(note).toBe(`Searched: Ops notes (${OPS}) 0 candidates, fold:code-index 0 candidates.`);

    const withDropped = searchedNoteOf(
      fan({
        foldSources: [source("src-ops", "ops"), source("src-code", "code-index")],
        strandRan: new Set(["src-ops", "src-code"]),
      }),
      [],
      [
        {
          kind: "memory",
          id: "ops-1",
          label: "ops",
          text: "ops",
          source: "fold:ops",
          sources: ["fold:ops"],
          budgetSource: "fold:ops",
        },
        {
          kind: "memory",
          id: "ops-2",
          label: "ops 2",
          text: "ops 2",
          source: "fold:ops",
          sources: ["fold:ops"],
          budgetSource: "fold:ops",
        },
      ],
    );
    expect(withDropped).toBe(`Searched: Ops notes (${OPS}) 0 kept (2 candidates), fold:code-index 0 candidates.`);
  });

  it("Not searched, grouping by reason first and keeping a long list short", () => {
    const note = notSearchedNote(
      fan({
        skipped: [
          `${OPS} (only when you pick it: name it in \`sources\` to search it)`,
          `${RESEARCH} (only when you pick it: name it in \`sources\` to search it)`,
        ],
        trimmedSources: ["src-archive"],
      }),
    );
    expect(note).toBe(
      `Not searched: Ops notes (${OPS}), Research (${RESEARCH}) (only when you pick it: name it in \`sources\` to search it); Old archive (${ARCHIVE}) (past the source limit)`,
    );

    const many = Array.from(
      { length: 9 },
      (_, index) => `arc://arc.example.com/space-${index} (past the source limit)`,
    );
    expect(notSearchedNote(fan({ skipped: many }))).toContain("and 3 more (past the source limit)");
  });

  it("Skipped, in the raw answer", () => {
    expect(labelledEntry(`${OPS} (no timestamp support)`, LABELS)).toBe(`Ops notes (${OPS}) (no timestamp support)`);
    expect(labelledEntry("fold:code-index (no timestamp support)", LABELS)).toBe(
      "fold:code-index (no timestamp support)",
    );
    expect(labelledEntry(OPS, LABELS)).toBe(`Ops notes (${OPS})`);
  });

  it("a hit's label", () => {
    const snapshot: ContextSourceResourceSnapshot = {
      memories: [],
      workspaces: [],
      memoryProvenanceByFoldSlug: new Map([
        [
          "ops",
          {
            slug: "ops",
            title: "Ops notes",
            summary: null,
            audience: "internal",
            owners: [],
            foldProject: "ops",
            indexedRoot: "/data/memory/ops",
          },
        ],
      ]),
    };
    const tag = memorySpaceTag(
      { foldSlug: "ops", source: "fold:ops" } as Candidate,
      fan({ foldSources: [source("src-ops", "ops")], resourceSnapshot: snapshot }),
      "main",
    );
    expect(tag).toBe(` [memory space Ops notes (${OPS}), internal]`);
  });
});
