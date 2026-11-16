import { describe, expect, it } from "vitest";
import {
  globMatches,
  matchesVaultSearchPattern,
  normalizeVaultSearchPattern,
  VAULT_SEARCH_PATTERN_MAX_LENGTH,
} from "./search-pattern.js";
import type { VaultItemMetadata } from "./types.js";

function metadata(overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata {
  return {
    kind: "api-key",
    title: "ElevenLabs voice credential",
    description: "brave words in a description are not a name",
    tags: ["voice"],
    aliases: ["ELEVENLABS_API_KEY"],
    provenance: { sourceType: "voice-credential", sourceName: "xai-source-name", provider: "elevenlabs" },
    ...overrides,
  };
}

describe("vault search pattern", () => {
  it("is a whole-name glob: * any run, ? one character, the rest literal", () => {
    expect(globMatches("*eleven*", "elevenlabs voice credential")).toBe(true);
    expect(globMatches("eleven", "elevenlabs")).toBe(false);
    expect(globMatches("eleven*", "elevenlabs")).toBe(true);
    expect(globMatches("xai?api*", "xai_api_key")).toBe(true);
    expect(globMatches("xai?api", "xai_api_key")).toBe(false);
    expect(globMatches("*", "")).toBe(true);
    expect(globMatches("a.c", "abc")).toBe(false);
    expect(globMatches("(a|b)*", "a")).toBe(false);
    expect(globMatches("[ab]*", "[ab]x")).toBe(true);
    expect(globMatches("*.+$", "x.+$")).toBe(true);
  });

  it("matches title, aliases, tags and the provenance's provider, case-insensitively, and nothing else", () => {
    const item = metadata();
    const match = (pattern: string) => matchesVaultSearchPattern(item, normalizeVaultSearchPattern(pattern) ?? "");
    expect(match("*ELEVEN*")).toBe(true);
    expect(match("elevenlabs_api_*")).toBe(true);
    expect(match("voice")).toBe(true);
    expect(match("elevenlabs")).toBe(true);
    expect(match("*brave*")).toBe(false);
    expect(match("*source-name*")).toBe(false);
    expect(match("voice-credential")).toBe(false);
  });

  it("refuses a pattern past the length cap and needs no regex, so a hostile pattern stays fast", () => {
    expect(() => normalizeVaultSearchPattern("a".repeat(VAULT_SEARCH_PATTERN_MAX_LENGTH + 1))).toThrow(
      "Invalid vault search pattern",
    );
    expect(normalizeVaultSearchPattern("   ")).toBeUndefined();
    const hostile = `${"*a".repeat(VAULT_SEARCH_PATTERN_MAX_LENGTH / 2 - 1)}b`;
    const started = performance.now();
    expect(globMatches(hostile, "a".repeat(10_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
