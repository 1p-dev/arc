import { describe, expect, it } from "vitest";
import {
  clearVaultItemReferenceSourcesForTests,
  findNativePlayerOneVaultReferencePaths,
  listRegisteredVaultItemReferences,
  registerVaultItemReferenceSource,
  VaultReferenceCheckError,
} from "./references.js";
import type { VaultStoredItem } from "./types.js";

const item = (id = "item-1"): VaultStoredItem => ({
  id,
  accessMode: "owner-managed",
  creator: { principalType: "agent", principalId: "main" },
  status: "active",
  currentVersion: 1,
  materialFingerprint: "fingerprint",
  policyEpoch: 1,
  createdAt: 1,
  updatedAt: 1,
  metadata: { kind: "api-key", title: "Example", tags: [], aliases: [] },
});

describe("vault item reference discovery", () => {
  it("finds exact native references without treating unrelated IDs as bindings", () => {
    const target = { source: "vault", provider: "player-one", id: "item-1" };
    const input = {
      talk: { apiKey: target },
      profiles: {
        "groq:default": { keyRef: target },
        other: { keyRef: { source: "vault", provider: "player-one", id: "item-2" } },
      },
      unrelated: { id: "item-1" },
    };

    expect(findNativePlayerOneVaultReferencePaths(input, "item-1")).toEqual([
      'profiles["groq:default"].keyRef',
      "talk.apiKey",
    ]);
  });

  it("fails closed when a reference document exceeds the traversal limit", () => {
    let input: Record<string, unknown> = {};
    for (let depth = 0; depth < 40; depth += 1) {
      input = { nested: input };
    }
    expect(() => findNativePlayerOneVaultReferencePaths(input, "item-1")).toThrow(
      "Vault reference depth limit exceeded",
    );
  });

  it("registers replaceable sources and reports source failures without leaking internals", async () => {
    clearVaultItemReferenceSourcesForTests();
    const disposeFirst = registerVaultItemReferenceSource({
      id: "plugin",
      listReferences: async () => [
        {
          referenceId: "first",
          kind: "native-ref",
          source: "plugin",
          location: "first.ref",
        },
      ],
    });
    registerVaultItemReferenceSource({
      id: "plugin",
      listReferences: async () => [
        {
          referenceId: "second",
          kind: "native-ref",
          source: "plugin",
          location: "second.ref",
        },
      ],
    });

    await expect(listRegisteredVaultItemReferences(item())).resolves.toEqual([
      expect.objectContaining({ referenceId: "second" }),
    ]);
    disposeFirst();
    await expect(listRegisteredVaultItemReferences(item())).resolves.toHaveLength(1);

    registerVaultItemReferenceSource({
      id: "broken-source",
      listReferences: async () => {
        throw new Error("private filesystem detail");
      },
    });
    await expect(listRegisteredVaultItemReferences(item())).rejects.toMatchObject({
      name: "VaultReferenceCheckError",
      sourceId: "broken-source",
      message: "Vault reference check failed for broken-source",
    } satisfies Partial<VaultReferenceCheckError>);
    clearVaultItemReferenceSourcesForTests();
  });
});
