import { describe, expect, it } from "vitest";
import {
  copyChoiceOf,
  copyCountsLine,
  copyDefaultProjects,
  copyIntoNotes,
  copyIntoReason,
  copyPartial,
  copyPercent,
  copyStatusLine,
  copyTargetFor,
  filesCount,
} from "@/lib/memory-copy";
import type { CopyProgress } from "@/gateway/memoryAccountsApi";

/** The words and rules of the Copy dialog that are not worth a render: what a provider counts, where Start sends the files, how far it got. */

const copy = (state: CopyProgress["state"], extra: Partial<CopyProgress> = {}): CopyProgress => ({
  id: "c", space: "recipes", account: "a", state, sent: 3, received: 0, total: 12, refused: [], left: [], startedAt: 1, ...extra,
});

describe("what the provider counts", () => {
  it("says it in quantities and the provider's own units, from the meters it declares", () => {
    expect(copyCountsLine("Fold", ["search", "read", "index", "storage"], 12)).toBe(
      "Fold counts the indexing of 12 files now, and searches, reads and storage afterwards, in its own units.",
    );
    expect(copyCountsLine("Fold", ["index"], 1)).toBe("Fold counts the indexing of 1 file, in its own units.");
    expect(copyCountsLine("Fold", ["search", "save"], 5)).toBe("Fold counts searches and saves on its bill, in its own units.");
  });

  it("says nothing for a provider that counts nothing, and passes a meter it has no word for through", () => {
    expect(copyCountsLine("Fold Community", [], 12)).toBeNull();
    expect(copyCountsLine("Fold", ["tokens"], 2)).toBe("Fold counts tokens on its bill, in its own units.");
  });
});

describe("where Start sends the files", () => {
  const resume = { target: { kind: "resume", space: "recipes-fold" } } as const;
  const fresh = { target: { kind: "new", title: "Recipes", purpose: "" } } as const;

  it("passes the plan's space to pick up in, the chosen space for an existing one, and nothing for a new space", () => {
    expect(copyTargetFor("resume", resume, "")).toBe("recipes-fold");
    expect(copyTargetFor("existing", fresh, "launch-notes")).toBe("launch-notes");
    expect(copyTargetFor("new", resume, "launch-notes")).toBeUndefined();
    expect(copyTargetFor("existing", fresh, "")).toBeUndefined();
  });

  it("opens on picking up when the plan offers it, else on a new space", () => {
    expect(copyChoiceOf(resume)).toBe("resume");
    expect(copyChoiceOf(fresh)).toBe("new");
    expect(copyChoiceOf({ target: { kind: "existing", space: "x" } })).toBe("existing");
  });
});

describe("the new space's projects and the spaces it may fill", () => {
  it("starts as the original's projects, keeping only those that exist, and none while they are unread", () => {
    expect(copyDefaultProjects(["p-1", "gone", "p-2"], [{ id: "p-1" }, { id: "p-2" }])).toEqual(["p-1", "p-2"]);
    expect(copyDefaultProjects(null, [{ id: "p-1" }])).toEqual([]);
  });

  it("refuses a space held below Contributor, with the level in words", () => {
    expect(copyIntoReason("read")).toBe("You hold the Viewer level on it, and adding files needs Contributor or above.");
    expect(copyIntoReason("contribute")).toBeNull();
    expect(copyIntoReason(undefined)).toBeNull();
  });
});

describe("what stands in the way of copying into a space", () => {
  const refusal = "That space is already reached here by Handbook (fold:handbook).";
  it("is the runtime's sentence for a space another source or account reaches, a note for one this account connects, nothing for a free one", () => {
    expect(copyIntoNotes({ level: "contribute", connectedHere: [{ sourceId: "s", name: "Handbook", ref: "fold:handbook", manual: true, refusal }] }, "acct")).toEqual({ reason: refusal, note: null });
    expect(
      copyIntoNotes({ level: "admin", connectedHere: [{ sourceId: "s", name: "Mine", ref: "fold:mine", manual: false, account: { id: "acct", name: "Fold" }, refusal: "unused" }] }, "acct"),
    ).toEqual({ reason: null, note: "Already connected here as Mine. The copy sets where it is used to the projects chosen under Used in." });
    expect(copyIntoNotes({ level: "contribute" }, "acct")).toEqual({ reason: null, note: null });
    // A level too low is said first.
    expect(copyIntoNotes({ level: "read" }, "acct").reason).toContain("Viewer");
  });
});

describe("how far a copy has got", () => {
  it("counts refused files with the sent ones, and calls a done copy partial when fewer arrived than were sent", () => {
    expect(copyPercent({ sent: 4, total: 10, refused: [{}, {}] })).toBe(60);
    expect(copyPartial({ state: "done", received: 9, total: 10 })).toBe(true);
    expect(copyPartial({ state: "done", received: 10, total: 10 })).toBe(false);
    expect(copyPartial({ state: "failed", received: 0, total: 10 })).toBe(false);
  });

  it("reads the share sent, held at 100, and 0 until the runtime has counted the files", () => {
    expect(copyPercent({ sent: 6, total: 12 })).toBe(50);
    expect(copyPercent({ sent: 14, total: 12 })).toBe(100);
    expect(copyPercent({ sent: 0, total: 0 })).toBe(0);
  });

  it("says each ending in the brief's words", () => {
    expect(copyStatusLine(copy("interrupted"), "Fold")).toBe("Interrupted. Start again to pick up where it stopped.");
    expect(copyStatusLine(copy("running"), "Fold")).toBe("3 of 12 files sent to Fold.");
    expect(copyStatusLine(copy("running", { total: 0, sent: 0 }), "Fold")).toBe("Getting the files ready.");
    expect(copyStatusLine(copy("done", { received: 12 }), "Fold")).toBe("All 12 files are at Fold, with the same bytes.");
    expect(copyStatusLine(copy("done", { received: 10 }), "Fold")).toBe("Fold holds 10 of 12 files with the same bytes.");
    expect(copyStatusLine(copy("failed"), "Fold")).toBe("3 of 12 files were sent before it stopped.");
    expect(filesCount(1)).toBe("1 file");
  });
});
