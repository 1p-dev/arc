import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ENGRAM_NEW_SPACE_CLEANUP_MARKER,
  writeContractRequiresEngramCleanup as gatewayRequiresCleanup,
} from "../../easyclaw/src/engram/base-prompt.js";
import {
  NEW_ENGRAM_SPACE_WRITE_MARKER,
  writeContractRequiresEngramCleanup as pluginRequiresCleanup,
} from "../../plugin/src/memory-system-scaffold.js";

describe("Engram cleanup instructions", () => {
  const basePrompt = readFileSync(
    resolve(process.cwd(), "../easyclaw/assets/engram/base-prompt.md"),
    "utf8",
  );
  const cleanup = readFileSync(
    resolve(process.cwd(), "../easyclaw/assets/engram/engram-clean.md"),
    "utf8",
  );

  it("stays a short occasional supplement using supplied context", () => {
    expect(cleanup.length).toBeLessThan(4_500);
    expect(cleanup).toContain("Once in a while we do this cleanup, not all the time");
    expect(cleanup).toContain("The run already contains the base prompt, `README.md`, `READ.md`");
    expect(cleanup).toContain("optional `SUMMARY.md` and `NOTES.md`");
    expect(cleanup).toContain("Use them directly; do not reload them");
    expect(cleanup).toContain("For every cleanup: remove stale or empty speculative structure");
    expect(cleanup).toContain(
      "process all admitted work; then reconcile the contracts and final shape",
    );
  });

  it("creates a basic first shape which later Sleep passes evolve", () => {
    expect(cleanup).toContain("An initial cleanup establishes permanent contracts");
    expect(cleanup).toContain("even if an older `WRITE.md` has no marker");
    expect(cleanup).toContain("`new engram space, not slept yet`");
    expect(cleanup).toContain("not the authority for this classification");
    expect(cleanup).toContain("smallest useful shape below `memory/`");
    expect(cleanup).toContain("Travel may need trips or places");
    expect(cleanup).toContain("business, people or decisions");
    expect(cleanup).toContain("coding, projects or systems");
    expect(cleanup).toContain("These are examples, not templates");
    expect(cleanup).toContain(
      "Never create empty topics from an example, scaffold or stale contract",
    );
    expect(cleanup).toContain("Remove empty legacy descendants when policy permits");
    expect(cleanup).toContain("Retire any legacy `memory.md` index");
    expect(cleanup).toContain("remove `engram/` itself once empty");
    expect(cleanup).toContain("Begin with the current `SUMMARY.md` meaning");
    expect(cleanup).toContain("state what belongs in the Space");
    expect(cleanup).toContain("when an agent should remember it here");
    expect(cleanup).toContain("when recalling it may help");
    expect(cleanup).toContain(
      "Keep note construction, formatting, dating, evidence and provenance instructions in `WRITE.md`",
    );
    expect(cleanup).toContain("Do not list folders, taxonomy or cross-file navigation");
    expect(cleanup).toContain("Keep `WRITE.md` brief and self-contained for a writing agent");
    expect(cleanup).toContain("Name only the exact inbox and library intake routes");
    expect(cleanup).toContain("what a useful and retrievable note should contain");
    expect(cleanup).toContain("Do not document Engram's internal filing routes or taxonomy");
    expect(cleanup).toContain("Later Sleep passes evolve the internal graph independently");
    expect(cleanup).not.toContain("List the permanent inbox and library intake routes");
    expect(cleanup).not.toContain("record its exact route for Engram");
    expect(cleanup).toContain("On the first successful cleanup, remove the marker when present");
  });

  it("uses the same first-sleep marker as Memory Space creation", () => {
    expect(ENGRAM_NEW_SPACE_CLEANUP_MARKER).toBe(NEW_ENGRAM_SPACE_WRITE_MARKER);
    for (const [write, expected] of [
      [`${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n# Writing`, true],
      [`\uFEFF${NEW_ENGRAM_SPACE_WRITE_MARKER}\r\n\r\n# Writing`, true],
      [`  ${NEW_ENGRAM_SPACE_WRITE_MARKER}\n`, false],
      [`${NEW_ENGRAM_SPACE_WRITE_MARKER} later\n`, false],
    ] as const) {
      expect(pluginRequiresCleanup(write)).toBe(expected);
      expect(gatewayRequiresCleanup(write)).toBe(expected);
    }
  });

  it("cleans safely, reconciles contracts and completes once", () => {
    expect(cleanup).toContain("Never reorganize settled library contents");
    expect(cleanup).toContain("Configured zone roots remain even when empty");
    expect(cleanup).toContain("Retain `memory/user/`");
    expect(cleanup).toContain("policy may allow deleting its empty `obsolete/` descendant");
    expect(cleanup).toContain("Delete one exact empty, unprotected descendant at a time");
    expect(cleanup).toContain("Recheck its parents upwards");
    expect(cleanup).toContain("before the Memory Space root, Fold-indexed root");
    expect(cleanup).toContain("make one final tree pass over every permitted descendant");
    expect(cleanup).toContain("`memory/events/2026/07/` must go");
    expect(cleanup).toContain("Tidy `NOTES.md`: keep useful guidance");
    expect(cleanup).toContain("Create or correct `SUMMARY.md` as one or two accurate sentences");
    expect(cleanup).toContain("one or two accurate sentences");
    expect(cleanup).toContain("agent search shows it in full");
    expect(cleanup).toContain("reconcile the agent-facing files");
    expect(cleanup).toContain("Make `SUMMARY.md` accurate first");
    expect(cleanup).toContain("repeat its meaning in `READ.md`");
    expect(cleanup).toContain("keep only current save and recall cues there");
    expect(cleanup).toContain("Keep `WRITE.md` to usable intake routes");
    expect(cleanup).toContain("Remove folder maps and navigation instructions from `READ.md`");
    expect(cleanup).toContain(
      "remove internal categories and maintenance routes from `WRITE.md`",
    );
    expect(cleanup).toContain("Do not call `memory_system_sleep_complete` after cleanup alone");
    expect(cleanup).toContain("call it exactly once after both finish");
    expect(cleanup).toContain("`cleanup_completed` to `true`");
    expect(cleanup).toContain("final tree pass finds no removable empty descendants");
    expect(cleanup).toContain(
      "`READ.md` and `WRITE.md` have the distinct agent-facing roles above",
    );
  });

  it("chooses an unclassified route permitted by the supplied zone policy", () => {
    expect(cleanup).toContain("use the base prompt's unclassified route");
    expect(cleanup).not.toContain("use `WRITE.md`'s unclassified route");
    expect(cleanup).toContain("only in a writable curated zone");
    expect(cleanup).toContain("Use `memory/unclassified/` only when policy permits");
    expect(cleanup).toContain("`memory/concepts/unclassified/`");
  });

  it("treats the marker as optional compatibility state for initial cleanup", () => {
    expect(basePrompt).toContain(
      "For an initial cleanup, remove the first-sleep marker when present",
    );
    expect(basePrompt).toContain(
      "An upgraded Space may have no marker, and a periodic cleanup does not use one",
    );
    expect(basePrompt).toContain(
      "Set `cleanup_completed` to `false` whenever either kind of cleanup remains incomplete",
    );
  });
});
