import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deleteFoldSourceCredential,
  foldSourceIntegrationId,
  hasFoldSourceCredential,
  linkFoldSourceCredential,
  listFoldSourceCredentialIds,
  readFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
  revokeFoldSourceCredentialGrant,
  withFoldSourceCredential,
} from "../../plugin/src/fold-source-credentials.js";
import { setStateDir } from "../../plugin/src/openclaw-paths.js";
import { StaticVaultKeyProvider } from "../../easyclaw/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../easyclaw/src/vault/runtime.js";

const PROJECT_ID = "cdb9f4d5-1111-4111-8111-111111111111";

function operatorContext(projectId = PROJECT_ID) {
  return {
    principalType: "operator" as const,
    principalId: "fold-source-test",
    projectId,
    operator: true,
    consumer: "fold-source-test",
    purpose: "test Fold source credentials",
  };
}

describe("Fold source credentials", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "easy-fold-source-credentials-"));
    setStateDir(stateDir);
    resetFoldSourceCredentialStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(stateDir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "fold-test",
        keys: { "fold-test": Buffer.alloc(32, 17) },
        protection: "memory",
      }),
    });
  });

  afterEach(async () => {
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    await rm(stateDir, { recursive: true, force: true });
  });

  it("links the captured item without copying material and grants only source-scoped use", async () => {
    const service = await getVaultService();
    const material = Buffer.from("fold-secret-one", "utf8");
    const item = await service.createItem(operatorContext(), {
      projectId: PROJECT_ID,
      metadata: {
        kind: "api-key",
        title: "Captured Fold key",
        tags: ["fold"],
        aliases: [],
      },
      material,
    });
    material.fill(0);
    const ref = { source: "vault" as const, provider: "easy" as const, id: item.id };

    const linked = await linkFoldSourceCredential("manual-fold:one", ref, PROJECT_ID);

    expect(linked.ref).toEqual(ref);
    expect(linked.item.id).toBe(item.id);
    expect((await service.listItems(operatorContext())).map((candidate) => candidate.id)).toEqual([
      item.id,
    ]);
    expect(await service.listItemGrants(operatorContext(), item.id)).toEqual([
      expect.objectContaining({
        principalType: "integration",
        principalId: foldSourceIntegrationId("manual-fold:one"),
        actions: ["use"],
      }),
    ]);
    await expect(withFoldSourceCredential(
      "manual-fold:one",
      ref,
      PROJECT_ID,
      async (credential) => credential,
    )).resolves.toBe("fold-secret-one");
    await expect(
      readFile(path.join(stateDir, "credentials", "fold-sources.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(path.join(stateDir, "vault.db"))).includes(Buffer.from("fold-secret-one"))).toBe(false);

    expect(await revokeFoldSourceCredentialGrant("manual-fold:one", ref)).toBe(true);
    expect(await service.listItemGrants(operatorContext(), item.id)).toEqual([]);
    expect((await service.getManagedItem(operatorContext(), item.id)).status).toBe("active");
  });

  it("rejects a captured item owned by another project without granting access", async () => {
    const service = await getVaultService();
    const material = Buffer.from("other-project-secret", "utf8");
    const item = await service.createItem(operatorContext("project-b"), {
      projectId: "project-b",
      metadata: {
        kind: "api-key",
        title: "Other project key",
        tags: [],
        aliases: [],
      },
      material,
    });
    material.fill(0);

    await expect(linkFoldSourceCredential(
      "manual-fold:one",
      { source: "vault", provider: "easy", id: item.id },
      PROJECT_ID,
    )).rejects.toMatchObject({ code: "credential_project_access_denied" });
    expect(await service.listItemGrants(operatorContext(), item.id)).toEqual([]);
  });

  it("rejects temporary capture items", async () => {
    const service = await getVaultService();
    const material = Buffer.from("temporary-secret", "utf8");
    const item = await service.createItem(operatorContext(), {
      projectId: PROJECT_ID,
      metadata: {
        kind: "secret-text",
        title: "Temporary capture",
        tags: [],
        aliases: [],
      },
      material,
      expiresAt: Date.now() + 60_000,
    });
    material.fill(0);

    await expect(linkFoldSourceCredential(
      "manual-fold:one",
      { source: "vault", provider: "easy", id: item.id },
      PROJECT_ID,
    )).rejects.toMatchObject({ code: "credential_ref_temporary" });
    expect(await service.listItemGrants(operatorContext(), item.id)).toEqual([]);
  });

  it("imports and removes the legacy plaintext file after verification", async () => {
    const legacyPath = path.join(stateDir, "credentials", "fold-sources.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(
      legacyPath,
      `${JSON.stringify({ version: 1, credentials: { "manual-fold:legacy": "legacy-fold-secret" } })}\n`,
      { mode: 0o600 },
    );

    expect(await readFoldSourceCredential("manual-fold:legacy")).toBe("legacy-fold-secret");
    await expect(readFile(legacyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads already-existing legacy Fold-source vault items as a fallback", async () => {
    const service = await getVaultService();
    const sourceId = "manual-fold:legacy-item";
    const material = Buffer.from("legacy-item-secret", "utf8");
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Legacy Fold source",
        tags: ["fold"],
        aliases: [sourceId],
        provenance: {
          sourceType: "fold-source",
          sourceId: `fold-source:${sourceId}`,
          consumers: [foldSourceIntegrationId(sourceId)],
        },
      },
      material,
    });
    material.fill(0);
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "integration",
      principalId: foldSourceIntegrationId(sourceId),
      actions: ["use"],
    });

    expect(await hasFoldSourceCredential(sourceId)).toBe(true);
    expect(await readFoldSourceCredential(sourceId)).toBe("legacy-item-secret");
    expect(
      await listFoldSourceCredentialIds([
        "manual-fold:missing",
        sourceId,
      ]),
    ).toEqual(new Set([sourceId]));
    expect(await deleteFoldSourceCredential(sourceId)).toBe(true);
    expect(await readFoldSourceCredential(sourceId)).toBeNull();
  });
});
