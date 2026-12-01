import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolvePairWithTarget } from "./pair-with.js";

const LEAD = "agent:arc-manager:subagent:lead-1";
const AUTHOR = "agent:arc-coder:acp:author-1";
const STRANGER = "agent:arc-coder:acp:stranger-1";

function row(partial: Partial<SessionEntry>): SessionEntry {
  return { sessionId: "sid-1", updatedAt: 1, ...partial };
}

describe("resolvePairWithTarget (T-7425d2168ca9)", () => {
  const baseDeps = {
    resolveNamed: (_caller: string, named: string) =>
      named === "author-pr-1" ? { ok: true as const, key: AUTHOR } : { ok: true as const, key: named },
    readEntry: (key: string) =>
      key === AUTHOR
        ? { canonicalKey: AUTHOR, entry: row({ spawnedBy: LEAD, label: "author-pr-1" }) }
        : key === STRANGER
          ? { canonicalKey: STRANGER, entry: row({ spawnedBy: "agent:other:main" }) }
          : key === LEAD
            ? { canonicalKey: LEAD, entry: row({ label: "lead" }) }
            : { canonicalKey: key, entry: undefined },
    isAncestor: (ancestor: string, target: string) => ancestor === LEAD && target === AUTHOR,
    isHalted: () => false,
    isTrashed: () => false,
  };

  it("accepts undefined/null as unpaired", () => {
    expect(resolvePairWithTarget({ raw: undefined, starterKey: LEAD }, baseDeps)).toEqual({
      ok: true,
      pair: undefined,
    });
  });

  it("resolves a worker below the caller by label or sessionKey", () => {
    expect(resolvePairWithTarget({ raw: "author-pr-1", starterKey: LEAD }, baseDeps)).toEqual({
      ok: true,
      pair: { sessionKey: AUTHOR, label: "author-pr-1" },
    });
    expect(resolvePairWithTarget({ raw: AUTHOR, starterKey: LEAD }, baseDeps)).toEqual({
      ok: true,
      pair: { sessionKey: AUTHOR, label: "author-pr-1" },
    });
  });

  it("refuses self, outside-tree, missing, halted, and trashed targets", () => {
    expect(resolvePairWithTarget({ raw: LEAD, starterKey: LEAD }, baseDeps).ok).toBe(false);
    const outside = resolvePairWithTarget({ raw: STRANGER, starterKey: LEAD }, baseDeps);
    expect(outside.ok).toBe(false);
    if (!outside.ok) {
      expect(outside.status).toBe("forbidden");
    }
    expect(resolvePairWithTarget({ raw: "agent:arc-coder:acp:missing", starterKey: LEAD }, baseDeps).ok).toBe(false);
    expect(resolvePairWithTarget({ raw: AUTHOR, starterKey: LEAD }, { ...baseDeps, isHalted: () => true }).ok).toBe(
      false,
    );
    expect(resolvePairWithTarget({ raw: AUTHOR, starterKey: LEAD }, { ...baseDeps, isTrashed: () => true }).ok).toBe(
      false,
    );
    expect(resolvePairWithTarget({ raw: "   ", starterKey: LEAD }, baseDeps).ok).toBe(false);
  });
});
