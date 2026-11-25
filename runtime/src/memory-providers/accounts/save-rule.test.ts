import { describe, expect, it } from "vitest";
import { NO_MEMORY_SYSTEM_SCOPE, type MemorySystemScopePolicy } from "../../knowledge/memory-system-access.js";
import { connectedSaveBlockText, connectedSaveVerdict } from "./save-rule.js";

/**
 * The one rule for which connected memories take a save (T-179ebcb758ad):
 * `connectedSaveMemories` offers a memory only where `connectedSaveVerdict` is
 * ok, and `save_memory` refuses one with the block it gives, so the reason is
 * never a second copy of the rule. The real-store tests
 * (`save-memory.repository*.real-store.test.ts`) cover the tool, sandboxes, no
 * agent and unreadable links; this covers each block.
 */

const REPOSITORY = {
  ref: "fold-community://fold.example.com/5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f",
  name: "Arc",
  kind: "repository" as const,
  provider: "fold-community" as const,
  repository: { owner: "example-org", repo: "arc", branch: "main" },
  takesSaves: true,
  use: "account" as const,
};

/** A plain Fold Community project from an account whose memories take saves (the instance's own). */
const PLAIN = { ...REPOSITORY, name: "Notes", kind: "connected" as const, repository: undefined };

const PROJECT_USE: MemorySystemScopePolicy = { ...NO_MEMORY_SYSTEM_SCOPE, projectLinked: true };
const PROJECT_MANAGE: MemorySystemScopePolicy = { ...PROJECT_USE, projectWrite: true };
const EVERY_USE: MemorySystemScopePolicy = { ...NO_MEMORY_SYSTEM_SCOPE, global: true };

function blockOf(memory: typeof REPOSITORY | typeof PLAIN, policy: MemorySystemScopePolicy) {
  const verdict = connectedSaveVerdict(memory, policy);
  return verdict.ok ? null : verdict.block;
}

describe("connectedSaveVerdict", () => {
  it("offers a repository space wherever it is linked, as Use as well as Use and update", () => {
    for (const policy of [PROJECT_USE, PROJECT_MANAGE, EVERY_USE]) {
      const verdict = connectedSaveVerdict(REPOSITORY, policy);
      expect(verdict.ok).toBe(true);
      expect(verdict.ok && verdict.system.id).toBe("repository:example-org/arc@main");
    }
  });

  it("offers any other memory only through a Use and update link, to the project or to every project", () => {
    expect(blockOf(PLAIN, PROJECT_MANAGE)).toBeNull();
    expect(blockOf(PLAIN, { ...PROJECT_USE, global: true, globalWrite: true })).toBeNull();
    expect(blockOf(PLAIN, PROJECT_USE)).toBe("use-only");
    expect(blockOf(PLAIN, EVERY_USE)).toBe("use-only");
  });

  it("calls a memory linked neither to the project nor to every project unseen, whatever else is true of it", () => {
    expect(blockOf(REPOSITORY, NO_MEMORY_SYSTEM_SCOPE)).toBe("unseen");
    expect(blockOf({ ...PLAIN, takesSaves: false }, NO_MEMORY_SYSTEM_SCOPE)).toBe("unseen");
    expect(blockOf({ ...REPOSITORY, use: "when-picked" as never }, NO_MEMORY_SYSTEM_SCOPE)).toBe("unseen");
  });

  it("blocks a memory whose account waits to be picked, linked as it may be", () => {
    expect(blockOf({ ...REPOSITORY, use: "when-picked" as never }, PROJECT_MANAGE)).toBe("when-picked");
  });

  it("gives as the reason the rule whose removal would let the save through: a provider taking no saves before the link", () => {
    expect(blockOf({ ...PLAIN, takesSaves: false }, PROJECT_USE)).toBe("takes-no-saves");
    expect(blockOf({ ...REPOSITORY, takesSaves: false }, PROJECT_MANAGE)).toBe("takes-no-saves");
  });
});

describe("connectedSaveBlockText", () => {
  it("names the memory by its ref and gives the block's reason, never an old-style slug", () => {
    const texts = {
      "takes-no-saves": /takes no saves from agents/,
      "use-only": /linked to this project as Use.*Use and update/,
      "when-picked": /waits to be picked/,
    } as const;
    for (const [block, reason] of Object.entries(texts)) {
      const text = connectedSaveBlockText(PLAIN, block as keyof typeof texts, PROJECT_USE);
      expect(text, block).toContain(PLAIN.ref);
      expect(text, block).toMatch(reason);
      expect(text, block).not.toContain("manual-fold:");
    }
  });

  it("says every project where only every project's link reaches it", () => {
    expect(connectedSaveBlockText(PLAIN, "use-only", EVERY_USE)).toMatch(/linked to every project as Use/);
  });

  it("sends the operator to the link only where the link is the reason", () => {
    expect(connectedSaveBlockText(PLAIN, "takes-no-saves", PROJECT_USE)).not.toMatch(/operator's to change/);
    expect(connectedSaveBlockText(PLAIN, "when-picked", PROJECT_MANAGE)).not.toMatch(/operator's to change/);
  });
});
