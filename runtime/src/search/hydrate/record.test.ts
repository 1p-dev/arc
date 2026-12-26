import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { EMPTY_ALREADY_HAVE } from "./plan.js";
import {
  alreadyHaveFrom,
  clearedHydratedRecord,
  contentChanged,
  contentDigest,
  dropChangedSkills,
  emptyHydratedRecord,
  mergeHydratedRecord,
  promptCarriedSkills,
  type SessionHydratedRecord,
} from "./record.js";

const RECORD: SessionHydratedRecord = {
  compactionCount: 2,
  skills: { "skill-a": "d-a", "skill-b": "d-b" },
  notes: { "notes/x.md": "h-x" },
};

function entry(extra: Partial<SessionEntry>): Pick<SessionEntry, "hydrated" | "loadedTools"> {
  return extra;
}

describe("contentDigest", () => {
  it("is sixteen hex characters and the same for the same parts", () => {
    const digest = contentDigest("body", "shared", null, "project");
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    expect(contentDigest("body", "shared", null, "project")).toBe(digest);
  });

  it("changes when any part changes, and when text moves between parts", () => {
    const base = contentDigest("body", "shared", "user", "project");
    expect(contentDigest("body2", "shared", "user", "project")).not.toBe(base);
    expect(contentDigest("body", "shared", "user", "project2")).not.toBe(base);
    expect(contentDigest("ab", "c")).not.toBe(contentDigest("a", "bc"));
  });

  it("reads an absent note as an empty one", () => {
    expect(contentDigest("body", null, undefined, "")).toBe(contentDigest("body", "", "", ""));
  });
});

describe("alreadyHaveFrom", () => {
  it("holds nothing for a session with no entry or no record, and the loaded tools beside any record", () => {
    expect(alreadyHaveFrom(undefined, 0)).toEqual({ skills: new Set(), tools: new Set(), notes: new Set() });
    expect(alreadyHaveFrom(entry({ loadedTools: ["web_search"] }), 0).tools).toEqual(new Set(["web_search"]));
  });

  it("holds the record's skills and notes at the compaction count it was written at", () => {
    const have = alreadyHaveFrom(entry({ hydrated: RECORD, loadedTools: ["web_search"] }), 2);
    expect(have.skills).toEqual(new Set(["skill-a", "skill-b"]));
    expect(have.notes).toEqual(new Set(["notes/x.md"]));
    expect(have.tools).toEqual(new Set(["web_search"]));
  });

  it("reads a record from before the current compaction as empty, and keeps the tools", () => {
    const have = alreadyHaveFrom(entry({ hydrated: RECORD, loadedTools: ["web_search"] }), 3);
    expect(have.skills.size).toBe(0);
    expect(have.notes.size).toBe(0);
    expect(have.tools).toEqual(new Set(["web_search"]));
  });

  it("holds a record stamped ahead of a row that has not counted the compaction yet", () => {
    expect(alreadyHaveFrom(entry({ hydrated: RECORD }), 1).skills).toEqual(new Set(["skill-a", "skill-b"]));
  });
});

describe("clearedHydratedRecord", () => {
  it("is empty, one past the row's count or the record's, whichever is further", () => {
    expect(clearedHydratedRecord(undefined, 4)).toEqual(emptyHydratedRecord(5));
    expect(clearedHydratedRecord(RECORD, 2)).toEqual(emptyHydratedRecord(3));
    expect(clearedHydratedRecord(RECORD, 1)).toEqual(emptyHydratedRecord(3));
  });

  it("gives back a record that is already cleared, so one compaction moves it once", () => {
    const cleared = clearedHydratedRecord(RECORD, 2);
    expect(clearedHydratedRecord(cleared, 2)).toBe(cleared);
    // Once the row has counted it, the next compaction moves it again.
    expect(clearedHydratedRecord(cleared, 3)).toEqual(emptyHydratedRecord(4));
  });
});

describe("mergeHydratedRecord", () => {
  it("extends a record written at this compaction count", () => {
    const merged = mergeHydratedRecord(RECORD, 2, { skills: { "skill-c": "d-c" }, notes: { "notes/y.md": "h-y" } });
    expect(merged).toEqual({
      compactionCount: 2,
      skills: { "skill-a": "d-a", "skill-b": "d-b", "skill-c": "d-c" },
      notes: { "notes/x.md": "h-x", "notes/y.md": "h-y" },
    });
  });

  it("replaces a record from before the compaction instead of extending it", () => {
    const merged = mergeHydratedRecord(RECORD, 3, { skills: { "skill-c": "d-c" } });
    expect(merged).toEqual({ compactionCount: 3, skills: { "skill-c": "d-c" }, notes: {} });
  });

  it("extends a record stamped ahead of the row, and keeps its count", () => {
    const merged = mergeHydratedRecord(emptyHydratedRecord(3), 2, { skills: { "skill-c": "d-c" } });
    expect(merged).toEqual({ compactionCount: 3, skills: { "skill-c": "d-c" }, notes: {} });
  });

  it("starts a record where there is none, and a later digest of the same skill wins", () => {
    expect(mergeHydratedRecord(undefined, 0, { notes: { n: "h" } })).toEqual({
      ...emptyHydratedRecord(0),
      notes: { n: "h" },
    });
    expect(mergeHydratedRecord(RECORD, 2, { skills: { "skill-a": "d-a2" } }).skills["skill-a"]).toBe("d-a2");
  });

  it("does not change the record it was given", () => {
    const before = structuredClone(RECORD);
    mergeHydratedRecord(RECORD, 2, { skills: { "skill-c": "d-c" } });
    mergeHydratedRecord(RECORD, 3, { skills: { "skill-c": "d-c" } });
    expect(RECORD).toEqual(before);
  });
});

describe("contentChanged", () => {
  it("is true only for a recorded item whose digest differs", () => {
    expect(contentChanged(RECORD, "skills", "skill-a", "d-a")).toBe(false);
    expect(contentChanged(RECORD, "skills", "skill-a", "other")).toBe(true);
    expect(contentChanged(RECORD, "notes", "notes/x.md", "other")).toBe(true);
    expect(contentChanged(RECORD, "skills", "never-seen", "other")).toBe(false);
    expect(contentChanged(undefined, "skills", "skill-a", "other")).toBe(false);
  });
});

describe("dropChangedSkills", () => {
  const have = alreadyHaveFrom(entry({ hydrated: RECORD, loadedTools: ["web_search"] }), 2);

  it("drops a skill whose digest changed and keeps the one that did not", () => {
    const kept = dropChangedSkills(
      have,
      RECORD,
      new Map([
        ["skill-a", "d-a2"],
        ["skill-b", "d-b"],
      ]),
    );
    expect(kept.skills).toEqual(new Set(["skill-b"]));
    expect(kept.notes).toEqual(have.notes);
    expect(kept.tools).toEqual(have.tools);
  });

  it("keeps a skill nothing says changed: no digest now, or the same one", () => {
    expect(dropChangedSkills(have, RECORD, new Map())).toBe(have);
    expect(dropChangedSkills(have, RECORD, new Map([["skill-a", "d-a"]]))).toBe(have);
  });

  it("has nothing to drop from an empty window", () => {
    expect(dropChangedSkills(EMPTY_ALREADY_HAVE, RECORD, new Map([["skill-a", "other"]]))).toBe(EMPTY_ALREADY_HAVE);
  });
});

describe("promptCarriedSkills", () => {
  it("leaves out the loaded skills the window holds and keeps the others, in their order", () => {
    expect(promptCarriedSkills(["a", "b", "c"], new Set(["b"]))).toEqual(["a", "c"]);
  });

  it("carries every loaded skill when the window holds none, which is what a compaction leaves", () => {
    expect(promptCarriedSkills(["a", "b"], new Set())).toEqual(["a", "b"]);
    expect(promptCarriedSkills([], new Set(["a"]))).toEqual([]);
  });
});
