import { describe, expect, it } from "vitest";
import type { SessionEntry } from "./types.js";
import { mergeSessionEntry, resetSessionConversationAccounting } from "./types.js";

describe("SessionEntry cache fields", () => {
  it("supports cacheRead and cacheWrite fields", () => {
    const entry: SessionEntry = {
      sessionId: "test-session",
      updatedAt: Date.now(),
      cacheRead: 1500,
      cacheWrite: 300,
    };

    expect(entry.cacheRead).toBe(1500);
    expect(entry.cacheWrite).toBe(300);
  });

  it("merges cache fields properly", () => {
    const existing: SessionEntry = {
      sessionId: "test-session",
      updatedAt: Date.now(),
      cacheRead: 1000,
      cacheWrite: 200,
      totalTokens: 5000,
    };

    const patch: Partial<SessionEntry> = {
      cacheRead: 1500,
      cacheWrite: 300,
    };

    const merged = mergeSessionEntry(existing, patch);

    expect(merged.cacheRead).toBe(1500);
    expect(merged.cacheWrite).toBe(300);
    expect(merged.totalTokens).toBe(5000); // Preserved from existing
  });

  it("handles undefined cache fields", () => {
    const entry: SessionEntry = {
      sessionId: "test-session",
      updatedAt: Date.now(),
      totalTokens: 5000,
    };

    expect(entry.cacheRead).toBeUndefined();
    expect(entry.cacheWrite).toBeUndefined();
  });

  it("allows cache fields to be cleared with undefined", () => {
    const existing: SessionEntry = {
      sessionId: "test-session",
      updatedAt: Date.now(),
      cacheRead: 1000,
      cacheWrite: 200,
    };

    const patch: Partial<SessionEntry> = {
      cacheRead: undefined,
      cacheWrite: undefined,
    };

    const merged = mergeSessionEntry(existing, patch);

    expect(merged.cacheRead).toBeUndefined();
    expect(merged.cacheWrite).toBeUndefined();
  });

  it("clears transcript-scoped accounting and dynamic load state on reset", () => {
    const reset = resetSessionConversationAccounting({
      inputTokens: 1_000,
      outputTokens: 200,
      lastCallOutputTokens: 50,
      totalTokens: 900,
      totalTokensFresh: true,
      cacheRead: 700,
      cacheWrite: 100,
      estimatedCostUsd: 1.5,
      compactionCount: 2,
      memoryReminderReplyCount: 4,
      loadedTools: ["context_search"],
      loadedSkills: ["nano-loop"],
    });

    expect(reset).toMatchObject({
      inputTokens: undefined,
      outputTokens: undefined,
      lastCallOutputTokens: undefined,
      totalTokens: undefined,
      totalTokensFresh: false,
      cacheRead: undefined,
      cacheWrite: undefined,
      estimatedCostUsd: undefined,
      compactionCount: 0,
      memoryReminderReplyCount: undefined,
      loadedTools: undefined,
      loadedSkills: undefined,
    });
  });

  it("clears the hydration record, searched repos and harness account pins on reset", () => {
    const reset = resetSessionConversationAccounting({
      compactionCount: 0,
      hydrated: { compactionCount: 0, skills: { "skill-a": "d1" }, notes: { "notes/x.md": "h1" } },
      searchedRepos: ["1p-dev/arc"],
      harnessAccounts: { anthropic: { profileId: "anthropic:d4", at: 2 } },
    });

    expect(reset.compactionCount).toBe(0);
    expect(reset.hydrated).toBeUndefined();
    expect(reset.searchedRepos).toBeUndefined();
    expect(reset.harnessAccounts).toBeUndefined();
  });
});
