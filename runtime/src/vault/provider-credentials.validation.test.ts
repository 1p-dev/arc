import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { validateAndLinkProviderVaultCredential } from "./provider-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

/** The provider's own endpoint: the caller named none. */
const OWN_ENDPOINT = { ownEndpoint: true, official: [], knownProvider: true } as const;

const projectOperator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "test provider validation",
};

describe("provider credential validation boundary", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-provider-validation-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 21) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("leaves captured metadata and grants unchanged when validation fails", async () => {
    const captured = await service.createItem(projectOperator, {
      metadata: {
        kind: "api-key",
        title: "Unvalidated Kimi credential",
        tags: ["provider", "kimi"],
        aliases: ["kimi", "kimi:default"],
        provenance: {
          sourceType: "provider-ui-capture",
          sourceId: "provider-connect:kimi:default",
          provider: "kimi",
        },
      },
      material: Buffer.from("wrong-surface-key", "utf8"),
    });
    const before = await service.getManagedItem(projectOperator, captured.id);
    const grantsBefore = await service.listItemGrants(projectOperator, captured.id);

    await expect(
      validateAndLinkProviderVaultCredential(
        {
          provider: "kimi",
          label: "default",
          ref: { source: "vault", provider: "player-one", id: captured.id },
          projectId: "project-a",
          destination: OWN_ENDPOINT,
        },
        async (credential) => {
          expect(credential).toBe("wrong-surface-key");
          throw new Error("wrong provider surface");
        },
        { service, context: projectOperator },
      ),
    ).rejects.toThrow("wrong provider surface");

    const after = await service.getManagedItem(projectOperator, captured.id);
    expect(after.metadata).toEqual(before.metadata);
    expect(after.currentVersion).toBe(before.currentVersion);
    expect(await service.listItemGrants(projectOperator, captured.id)).toEqual(grantsBefore);
  });

  it("refuses to link when the credential rotates after validation", async () => {
    const captured = await service.createItem(projectOperator, {
      metadata: {
        kind: "api-key",
        title: "Kimi credential",
        tags: ["provider", "kimi"],
        aliases: ["kimi", "kimi:default"],
        provenance: {
          sourceType: "provider-ui-capture",
          sourceId: "provider-connect:kimi:default",
          provider: "kimi",
        },
      },
      material: Buffer.from("validated-key", "utf8"),
    });
    const originalGetMaterial = store.getMaterial.bind(store);
    let materialReads = 0;
    const materialSpy = vi.spyOn(store, "getMaterial").mockImplementation(async (...args) => {
      materialReads += 1;
      if (materialReads === 2) {
        await store.replaceItem(captured.id, {
          metadata: captured.metadata,
          material: Buffer.from("rotated-key", "utf8"),
        });
      }
      return await originalGetMaterial(...args);
    });

    await expect(
      validateAndLinkProviderVaultCredential(
        {
          provider: "kimi",
          label: "default",
          ref: { source: "vault", provider: "player-one", id: captured.id },
          projectId: "project-a",
          destination: OWN_ENDPOINT,
        },
        async (credential) => {
          expect(credential).toBe("validated-key");
        },
        { service, context: projectOperator },
      ),
    ).rejects.toThrow(/changed while it was being validated/);

    materialSpy.mockRestore();
    const current = await store.getMaterial(captured.id);
    try {
      expect(current.toString("utf8")).toBe("rotated-key");
    } finally {
      current.fill(0);
    }
    const grants = await service.listItemGrants(projectOperator, captured.id);
    expect(grants.some((grant) => grant.principalId === "provider:kimi")).toBe(false);
  });
});
