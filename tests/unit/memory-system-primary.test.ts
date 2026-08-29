import { describe, expect, it } from "vitest";

import {
  CORE_PRIMARY_MEMORY_IDENTITIES,
  corePrimaryAgentForMemorySlug,
} from "../../easyclaw/src/knowledge/memory-system-primary.js";

/**
 * Which slugs identify a core agent's primary Memory Space, pinned before the
 * table moves.
 *
 * This is a lookup table, so it looks inert, and that is exactly why it is
 * worth pinning: it is the only thing that ties a Memory Space row back to the
 * agent that owns it WITHOUT relying on a display name or a mutable access
 * label, both of which drift. Every legacy alternative spelling in it is a
 * tenant that was created before the current naming and would silently lose the
 * link to its agent if the entry were dropped -- the row would simply stop
 * being recognised as anyone's primary, with no error anywhere.
 */

describe("core primary Memory Space identities", () => {
  it("names the three core agents and their canonical slugs", () => {
    expect(Object.keys(CORE_PRIMARY_MEMORY_IDENTITIES).toSorted()).toEqual([
      "coordinator",
      "general",
      "main",
    ]);
    expect(CORE_PRIMARY_MEMORY_IDENTITIES.main.slug).toBe("main-mem");
    expect(CORE_PRIMARY_MEMORY_IDENTITIES.coordinator.slug).toBe("coordinator-mem");
    expect(CORE_PRIMARY_MEMORY_IDENTITIES.general.slug).toBe("general-mem");
    for (const [key, identity] of Object.entries(CORE_PRIMARY_MEMORY_IDENTITIES)) {
      expect(identity.ownerAgent, `${key} owns itself`).toBe(key);
    }
  });

  it("resolves the canonical slug and every legacy spelling to its owning agent", () => {
    for (const [slug, agent] of [
      ["main-mem", "main"],
      ["engram", "main"],
      ["main", "main"],
      ["coordinator-mem", "coordinator"],
      ["coordinator", "coordinator"],
      ["general-mem", "general"],
      ["general", "general"],
    ] as const) {
      expect(corePrimaryAgentForMemorySlug(slug), slug).toBe(agent);
    }
  });

  it("answers null for anything that is not a core primary, rather than guessing", () => {
    // A tenant's own Memory Space must never be mistaken for a core agent's:
    // the caller uses this to decide ownership, not to suggest one.
    for (const slug of ["", "notes", "main-mem-2", "MAIN-MEM", " main-mem", "engram-archive"]) {
      expect(corePrimaryAgentForMemorySlug(slug), JSON.stringify(slug)).toBeNull();
    }
  });

  it("maps every declared slug exactly once, so two agents cannot claim one", () => {
    const all = Object.values(CORE_PRIMARY_MEMORY_IDENTITIES).flatMap((identity) => [
      identity.slug,
      ...identity.legacyAltSlugs,
    ]);

    expect(all.length, "a slug is declared twice").toBe(new Set(all).size);
    for (const slug of all) {
      expect(corePrimaryAgentForMemorySlug(slug), slug).not.toBeNull();
    }
  });
});
