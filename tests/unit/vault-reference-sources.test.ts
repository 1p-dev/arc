import { describe, expect, it } from "vitest";
import { createEasyVaultReferenceSource } from "../../plugin/src/vault-reference-sources.js";

const targetRef = { source: "vault" as const, provider: "easy" as const, id: "item-1" };

describe("Vault integration reference sources", () => {
  it("reports voice, Fold, flow and dynamic-tool links without material", async () => {
    const source = createEasyVaultReferenceSource({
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
        aliases: ["easy:dynamic-tool-secret:weather_api"],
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
});
