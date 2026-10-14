import { describe, expect, it } from "vitest";
import { createPlayerOneVaultReferenceSource } from "../../runtime/src/vault/reference-sources.js";

const targetRef = { source: "vault" as const, provider: "player-one" as const, id: "item-1" };

/** A whole stored item; the sources read `id` and `metadata.aliases` off it. */
function storedItem(aliases: string[] = [], id = "item-1") {
  return {
    id,
    projectId: "project-1",
    accessMode: "owner-managed" as const,
    creator: {
      principalType: "operator" as const,
      principalId: "operator",
      projectId: "project-1",
    },
    status: "active" as const,
    currentVersion: 1,
    materialFingerprint: "opaque-fingerprint",
    policyEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    metadata: { kind: "api-key" as const, title: "Shared key", tags: [], aliases },
  };
}

const NO_DEPENDENCIES = {
  listVoiceBindings: () => [],
  listFoldSources: () => [],
  listFlowTriggers: async () => [],
};

describe("Vault integration reference sources", () => {
  it("reports voice, Fold, flow and dynamic-tool links without material", async () => {
    const source = createPlayerOneVaultReferenceSource({
      listVoiceBindings: () => [
        {
          credentialId: "voice:elevenlabs:default",
          provider: "elevenlabs",
          ref: targetRef,
          kind: "tts",
        },
      ],
      listFoldSources: () => [
        {
          id: "fold-1",
          name: "Team memory",
          config: { credentialRef: targetRef },
        },
      ],
      listFlowTriggers: async () => [
        {
          id: "trigger-1",
          flowName: "Daily report",
          workspaceId: "workspace-1",
          declaration: { auth: { credentialRef: targetRef } },
        },
      ],
    });

    const references = await source.listReferences({
      id: "item-1",
      projectId: "project-1",
      // Every stored item carries them; the reference sources read the aliases,
      // but a partial item is not one the vault ever hands out.
      accessMode: "owner-managed",
      creator: { principalType: "operator", principalId: "operator", projectId: "project-1" },
      status: "active",
      currentVersion: 1,
      materialFingerprint: "opaque-fingerprint",
      policyEpoch: 1,
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        kind: "api-key",
        title: "Shared key",
        tags: [],
        aliases: ["player-one:dynamic-tool-secret:weather_api"],
      },
    });

    expect(references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "voice-credentials", consumer: "voice:elevenlabs" }),
        expect.objectContaining({ source: "fold-sources", consumer: "fold:fold-1" }),
        expect.objectContaining({ source: "flow-triggers", consumer: "flow:trigger-1" }),
        expect.objectContaining({ source: "dynamic-tools", consumer: "dynamic-tools" }),
      ]),
    );
    expect(references).toHaveLength(4);
    expect(JSON.stringify(references)).not.toContain("opaque-fingerprint");
  });
  it("is the `player-one-plugin-integrations` source", () => {
    // The vault's reference registry keys on this id; renaming it orphans every
    // reference this source reports and a bound secret looks free to delete.
    expect(createPlayerOneVaultReferenceSource(NO_DEPENDENCIES).id).toBe("player-one-plugin-integrations");
  });

  it("reports NOTHING for an item nothing references, which is what makes a delete safe", async () => {
    const source = createPlayerOneVaultReferenceSource({
      // All three carry entries, none of them for item-1.
      listVoiceBindings: () => [
        {
          credentialId: "voice:elevenlabs:default",
          provider: "elevenlabs",
          ref: { source: "vault" as const, provider: "player-one" as const, id: "other-item" },
          kind: "tts",
        },
      ],
      listFoldSources: () => [
        { id: "fold-1", name: "Team memory", config: { credentialRef: { source: "vault", provider: "player-one", id: "other-item" } } },
      ],
      listFlowTriggers: async () => [
        {
          id: "trigger-1",
          flowName: "Daily report",
          workspaceId: "workspace-1",
          declaration: { auth: { credentialRef: { source: "vault", provider: "player-one", id: "other-item" } } },
        },
      ],
    });

    expect(await source.listReferences(storedItem())).toEqual([]);
    // The control: the SAME source does report, for the item those entries name.
    // Without it an empty array proves only that the fixture was inert.
    expect(await source.listReferences(storedItem([], "other-item"))).toHaveLength(3);
  });

  it("pins the reference id grammar and the kind of each link", async () => {
    // These strings reach the operator in the deletion refusal, and `kind`
    // decides whether a link reads as a native ref or an integration link.
    const source = createPlayerOneVaultReferenceSource({
      listVoiceBindings: () => [
        { credentialId: "voice:elevenlabs:default", provider: "elevenlabs", ref: targetRef, kind: "tts" },
      ],
      listFoldSources: () => [
        { id: "fold-1", name: "Team memory", config: { credentialRef: targetRef } },
      ],
      listFlowTriggers: async () => [
        {
          id: "trigger-1",
          flowName: "Daily report",
          workspaceId: "workspace-1",
          declaration: { auth: { credentialRef: targetRef } },
        },
      ],
    });

    const byId = new Map(
      (await source.listReferences(storedItem(["player-one:dynamic-tool-secret:weather_api"]))).map(
        (reference) => [reference.referenceId, reference],
      ),
    );
    expect([...byId.keys()].toSorted()).toEqual([
      "dynamic-tool:weather_api",
      "flow:trigger-1:auth.credentialRef",
      "fold:fold-1:credentialRef",
      "voice:voice:elevenlabs:default",
    ]);
    expect(byId.get("voice:voice:elevenlabs:default")?.kind).toBe("native-ref");
    expect(byId.get("fold:fold-1:credentialRef")?.kind).toBe("native-ref");
    expect(byId.get("flow:trigger-1:auth.credentialRef")?.kind).toBe("native-ref");
    // The dynamic-tool slot is the one integration link, not a native ref.
    expect(byId.get("dynamic-tool:weather_api")?.kind).toBe("integration-link");
    expect(byId.get("dynamic-tool:weather_api")?.location).toBe(
      "Dynamic tool secret slot weather_api",
    );
  });

  it("reports one reference per referencing path, not one per source", async () => {
    const source = createPlayerOneVaultReferenceSource({
      ...NO_DEPENDENCIES,
      listFoldSources: () => [
        {
          id: "fold-1",
          name: "Team memory",
          // The same item bound twice inside one source's config.
          config: { credentialRef: targetRef, backup: { credentialRef: targetRef } },
        },
      ],
    });

    const references = await source.listReferences(storedItem());
    expect(references.map((reference) => reference.referenceId).toSorted()).toEqual([
      "fold:fold-1:backup.credentialRef",
      "fold:fold-1:credentialRef",
    ]);
  });

  it("reads only the dynamic-tool alias prefix, and ignores an empty slot", async () => {
    const source = createPlayerOneVaultReferenceSource(NO_DEPENDENCIES);

    const references = await source.listReferences(
      storedItem([
        "player-one:dynamic-tool-secret:weather_api",
        // Not the prefix: an ordinary alias must not become a link.
        "weather_api",
        "player-one:dynamic-tool:weather_api",
        // The prefix with nothing after it names no slot.
        "player-one:dynamic-tool-secret:",
      ]),
    );

    expect(references.map((reference) => reference.referenceId)).toEqual([
      "dynamic-tool:weather_api",
    ]);
  });
});
