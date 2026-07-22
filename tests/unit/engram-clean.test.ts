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
    expect(cleanup).toContain("The supplied base prompt, `README.md`, `READ.md`, `WRITE.md`");
    expect(cleanup).toContain("optional `SUMMARY.md` and `NOTES.md` are present");
    expect(cleanup).toContain("Use them directly; do not load them again");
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
      "Never create an empty topical route from an example, old scaffold or stale contract",
    );
    expect(cleanup).toContain("Remove empty legacy descendants when policy permits");
    expect(cleanup).toContain("List the permanent inbox and library intake routes");
    expect(cleanup).toContain("only populated durable routes or useful recall cues");
    expect(cleanup).toContain("An empty topical directory is not a recall route");
    expect(cleanup).toContain("Keep `WRITE.md` as a brief, self-contained saving instruction");
    expect(cleanup).toContain("Name the exact inbox and library intake routes");
    expect(cleanup).toContain(
      "When Engram establishes an unclassified fallback, record its exact route separately",
    );
    expect(cleanup).toContain(
      "only rules supported by established content or an explicit operator contract",
    );
    expect(cleanup).toContain(
      "A compatibility writer skill supplements rather than replaces these local routes",
    );
    expect(cleanup).toContain("Later Sleep passes evolve the folders and `WRITE.md`");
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
    expect(cleanup).toContain("After each deletion, check its parent");
    expect(cleanup).toContain("continue upwards while each parent is empty and unprotected");
    expect(cleanup).toContain("before the Memory Space root, Fold-indexed root");
    expect(cleanup).toContain("Tidy `NOTES.md`, your memory");
    expect(cleanup).toContain("Create or correct `SUMMARY.md`");
    expect(cleanup).toContain("one or two accurate sentences");
    expect(cleanup).toContain("agent search shows the complete text");
    expect(cleanup).toContain("reconcile `READ.md` and `WRITE.md`");
    expect(cleanup).toContain(
      "Remove every route that no longer points to useful content or permanent intake",
    );
    expect(cleanup).toContain("Do not call `memory_system_sleep_complete` after cleanup alone");
    expect(cleanup).toContain("call it exactly once after both finish");
    expect(cleanup).toContain("`cleanup_completed` to `true`");
  });

  it("chooses an unclassified route permitted by the supplied zone policy", () => {
    expect(cleanup).toContain("use the unclassified route in `WRITE.md`");
    expect(cleanup).toContain("in an existing writable curated zone");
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
