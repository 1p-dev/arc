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
    expect(cleanup.length).toBeLessThan(4_000);
    expect(cleanup).toContain("Once in a while we do this cleanup, not all the time");
    expect(cleanup).toContain("The base prompt and supplied `README.md`, `READ.md` and `WRITE.md`");
    expect(cleanup).toContain("plus `SUMMARY.md` and `NOTES.md` when present");
    expect(cleanup).toContain("Read them directly; do not load them again");
    expect(cleanup).toContain("Clean first, then process admitted inbox work");
  });

  it("creates a basic first shape which later Sleep passes evolve", () => {
    expect(cleanup).toContain("`new engram space, not slept yet`");
    expect(cleanup).toContain("smallest useful starting shape below `memory/`");
    expect(cleanup).toContain("Travel may start with trips, places and preferences");
    expect(cleanup).toContain("business with people, decisions and operations");
    expect(cleanup).toContain("coding with projects, systems and decisions");
    expect(cleanup).toContain("These are examples, not templates");
    expect(cleanup).toContain("Create only a few routes with clear current use");
    expect(cleanup).toContain("Keep `READ.md` as a short recall guide");
    expect(cleanup).toContain("Keep `WRITE.md` as the brief permanent instruction");
    expect(cleanup).toContain("The saving agent writes to the inbox");
    expect(cleanup).toContain("Engram decides the final filing later");
    expect(cleanup).toContain("Later Sleep passes evolve the folders and `WRITE.md`");
    expect(cleanup).toContain("On the first successful cleanup, remove the marker");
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
    expect(cleanup).toContain("Configured zone roots are permanent boundaries, even when empty");
    expect(cleanup).toContain("retain `memory/user/`");
    expect(cleanup).toContain("`memory/user/obsolete/` may be deleted");
    expect(cleanup).toContain("After each deletion, check its parent");
    expect(cleanup).toContain("continue upwards while each parent is empty and unprotected");
    expect(cleanup).toContain("before the Memory Space root, Fold-indexed root");
    expect(cleanup).toContain("Tidy `NOTES.md`, your own memory");
    expect(cleanup).toContain("Check `SUMMARY.md`, creating it if missing");
    expect(cleanup).toContain("one or two accurate sentences");
    expect(cleanup).toContain("complete text is shown with agent search results");
    expect(cleanup).toContain("reconcile `READ.md` and `WRITE.md`");
    expect(cleanup).toContain("Remove obsolete routes, include new stable routes");
    expect(cleanup).toContain("Do not call `memory_system_sleep_complete` after cleanup alone");
    expect(cleanup).toContain("call it exactly once after both finish");
    expect(cleanup).toContain("`cleanup_completed` to `true`");
  });

  it("chooses an unclassified route permitted by the supplied zone policy", () => {
    expect(cleanup).toContain("the exact unclassified route named in `WRITE.md`");
    expect(cleanup).toContain("inside an existing writable curated zone");
    expect(cleanup).toContain("Use `memory/unclassified/` only when the wildcard");
    expect(cleanup).toContain("`memory/concepts/unclassified/`");
  });

  it("applies marker retention only to first-sleep cleanup", () => {
    expect(basePrompt).toContain("For a first-sleep cleanup, also remove the first-sleep marker");
    expect(basePrompt).toContain("A periodic cleanup has no first-sleep marker");
    expect(basePrompt).toContain(
      "Set `cleanup_completed` to `false` whenever either kind of cleanup remains incomplete",
    );
  });
});
