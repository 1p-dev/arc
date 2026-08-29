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
} from "../../easyclaw/src/knowledge/memory-system-scaffold.js";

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
    expect(cleanup).toContain("Cleanup is occasional");
    expect(cleanup).toContain("base prompt, `README.md`, `READ.md`, `WRITE.md`");
    expect(cleanup).toContain("optional `SUMMARY.md`, `RECALL.md` and `NOTES.md`");
    expect(cleanup).toContain("Use the supplied base prompt");
    expect(cleanup).toContain("Process admitted work");
    expect(cleanup).toContain("reconcile the contracts");
  });

  it("creates a basic first shape which later Sleep passes evolve", () => {
    expect(cleanup).toContain("An initial cleanup establishes permanent contracts");
    expect(cleanup).toContain("even if an older `WRITE.md` lacks the provisional");
    expect(cleanup).toContain("`new engram space, not slept yet`");
    expect(cleanup).toContain("not the authority for this classification");
    expect(cleanup).toContain("smallest useful shape below `memory/`");
    expect(cleanup).toContain("Trips, people, decisions, projects and systems are examples");
    expect(cleanup).toContain("not templates");
    expect(cleanup).toContain(
      "Never create empty topics from an example, scaffold or stale contract",
    );
    expect(cleanup).toContain("Remove empty legacy descendants when policy permits");
    expect(cleanup).toContain("Before deleting a legacy `memory.md`");
    expect(cleanup).toContain("rebase useful links relative to root `RECALL.md`");
    expect(cleanup).toContain("then `engram/` once empty");
    expect(cleanup).toContain("Start with the `SUMMARY.md` meaning");
    expect(cleanup).toContain(
      "State what belongs here, when to remember it and when recall may help",
    );
    expect(cleanup).toContain(
      "Keep note construction, dating, evidence and provenance in `WRITE.md`",
    );
    expect(cleanup).toContain("the base prompt's events-and-recaps pointer");
    expect(cleanup).toContain("list no other folders or taxonomy");
    expect(cleanup).toContain("Keep `WRITE.md` brief");
    expect(cleanup).toContain("exact inbox and library intake routes");
    expect(cleanup).toContain("retrievable note requirements");
    expect(cleanup).toContain("Do not expose Engram's filing routes or taxonomy");
    expect(cleanup).toContain("Later passes evolve the graph");
    expect(cleanup).not.toContain("List the permanent inbox and library intake routes");
    expect(cleanup).not.toContain("record its exact route for Engram");
    expect(cleanup).toContain("After the first successful cleanup, remove the marker when present");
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
    expect(cleanup).toContain("Use one `workspace_inspect` per whole-tree check");
    expect(cleanup).toContain("do not crawl with repeated `workspace_list_files` calls");
    expect(cleanup).toContain("Configured zone roots remain even when empty");
    expect(cleanup).toContain("Retain `memory/user/`");
    expect(cleanup).toContain("policy may allow deleting its empty `obsolete/` descendant");
    expect(cleanup).toContain("Delete one exact empty, unprotected descendant at a time");
    expect(cleanup).toContain("Recheck parents upwards");
    expect(cleanup).toContain("before any Memory Space, indexed or configured zone root");
    expect(cleanup).toContain("inspect every permitted descendant once more");
    expect(cleanup).toContain("an empty dated branch such as `memory/events/2026/May/`");
    expect(cleanup).toContain("Reconcile the base prompt's event contract");
    expect(cleanup).toContain("one bounded exact search, never a crawl");
    expect(cleanup).toContain("missing month or completed-year `RECAP.md` files");
    expect(cleanup).toContain("the `NOTES.md` recap watermark");
    expect(cleanup).toContain("Leave existing closed-period recaps");
    expect(cleanup).toContain("untouched history unchanged");
    expect(cleanup).toContain("Remove orphan recaps and empty event branches");
    expect(cleanup).toContain("Tidy `NOTES.md`: keep useful guidance");
    expect(cleanup).toContain("Create or correct `SUMMARY.md` as one or two accurate sentences");
    expect(cleanup).toContain("one or two accurate sentences");
    expect(cleanup).toContain("agent search shows it in full");
    expect(cleanup).toContain("make `SUMMARY.md` and `RECALL.md` accurate");
    expect(cleanup).toContain("the events pointer when applicable");
    expect(cleanup).toContain("Keep `WRITE.md` to usable intake routes");
    expect(cleanup).toContain("Remove every other folder map from `READ.md`");
    expect(cleanup).toContain("internal maintenance routes from `WRITE.md`");
    expect(cleanup).toContain("not after cleanup alone");
    expect(cleanup).toContain("Call `memory_system_sleep_complete` exactly once after both finish");
    expect(cleanup).toContain("`cleanup_completed` to `true`");
    expect(cleanup).toContain("one final `workspace_inspect` finds no removable empty descendants");
    expect(cleanup).toContain(
      "`READ.md` and `WRITE.md` have the distinct agent-facing roles above",
    );
  });

  it("chooses an unclassified route permitted by the supplied zone policy", () => {
    expect(cleanup).toContain("the base prompt's unclassified route");
    expect(cleanup).not.toContain("use `WRITE.md`'s unclassified route");
    expect(cleanup).toContain("only in a writable curated zone");
    expect(cleanup).toContain("`memory/unclassified/` when permitted");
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
