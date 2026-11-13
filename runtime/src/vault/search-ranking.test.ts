import { describe, expect, it } from "vitest";
import { buildVaultMetadataSearchIndex, rankVaultMetadataSearch } from "./search-ranking.js";
import type { VaultItemMetadata } from "./types.js";

function metadata(overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata {
  return {
    kind: "api-key",
    title: "Migrated legacy user-prompt credential",
    description: "Imported during the encrypted vault upgrade",
    tags: ["voice"],
    aliases: ["ELEVENLABS_API_KEY"],
    provenance: {
      sourceType: "user-prompt",
      sourceId: "legacy:voice-provider",
      provider: "elevenlabs",
      consumers: ["voice-call"],
    },
    ...overrides,
  };
}

describe("vault metadata search ranking", () => {
  it("finds generic migrated entries by aliases, provenance and small typos", () => {
    const index = buildVaultMetadataSearchIndex(metadata());

    expect(rankVaultMetadataSearch(index, "eleven labs")).toMatchObject({
      fields: ["alias"],
    });
    expect(rankVaultMetadataSearch(index, "elevenlabz")).toMatchObject({
      fields: ["alias"],
    });
    expect(
      rankVaultMetadataSearch(buildVaultMetadataSearchIndex(metadata({ aliases: ["OPENAI_API_KEY"] })), "openia"),
    ).toMatchObject({ fields: ["alias"] });
    expect(rankVaultMetadataSearch(index, "voice call")).toEqual(
      expect.objectContaining({ fields: expect.arrayContaining(["consumer"]) }),
    );
  });

  it("ranks title and alias matches above descriptive matches", () => {
    const query = "production chat";
    const titleMatch = rankVaultMetadataSearch(
      buildVaultMetadataSearchIndex(metadata({ title: "Production chat key" })),
      query,
    );
    const descriptionMatch = rankVaultMetadataSearch(
      buildVaultMetadataSearchIndex(metadata({ description: "Production chat credential" })),
      query,
    );

    expect(titleMatch?.score).toBeGreaterThan(descriptionMatch?.score ?? 0);
  });

  it("does not surface unrelated candidates", () => {
    const index = buildVaultMetadataSearchIndex(metadata());
    expect(rankVaultMetadataSearch(index, "stripe billing")).toBeNull();
    expect(rankVaultMetadataSearch(index, "stripe billing", "any")).toBeNull();
  });

  it("matches any word in any mode, ranking an item that matches more words higher", () => {
    const index = buildVaultMetadataSearchIndex(metadata());
    expect(rankVaultMetadataSearch(index, "brave elevenlabs xai")).toBeNull();
    const one = rankVaultMetadataSearch(index, "brave elevenlabs xai", "any");
    expect(one).toMatchObject({ fields: ["provider"] });
    const two = rankVaultMetadataSearch(index, "brave elevenlabs voice", "any");
    expect(two?.score).toBeGreaterThan(one?.score ?? Number.POSITIVE_INFINITY);
    // A word that is part of a name matches as a substring, in any case.
    expect(rankVaultMetadataSearch(index, "ELEVEN", "any")).not.toBeNull();
  });
});
