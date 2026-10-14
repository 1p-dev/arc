import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import type { VaultAuthorizationContext } from "../../runtime/src/vault/types.js";
import {
  deleteSecret,
  hasSecret,
  listSecretNames,
  resetDynamicToolSecretStoreForTests,
  resolveSecrets,
  setSecretFromVaultRef,
} from "../../runtime/src/agents/tools/dynamic/secret-store.js";

describe("dynamic-tool vault secrets", () => {
  let root: string;
  let savedStateDir: string | undefined;

  function operatorContext(projectId = "project-a"): VaultAuthorizationContext {
    return {
      principalType: "operator",
      principalId: "test-operator",
      projectId,
      operator: true,
      consumer: "test",
      purpose: "test dynamic-tool vault links",
    };
  }

  async function createSource(value: string, title: string, projectId = "project-a") {
    const service = await getVaultService();
    const material = Buffer.from(value, "utf8");
    try {
      return await service.createItem(operatorContext(projectId), {
        metadata: {
          kind: "api-key",
          title,
          description: `${title} description`,
          tags: ["user-supplied"],
          aliases: [title.toLowerCase().replaceAll(" ", "-")],
          provenance: {
            sourceType: "user-prompt",
            sourceId: `user-prompt:${title.toLowerCase().replaceAll(" ", "-")}`,
          },
        },
        material,
      });
    } finally {
      material.fill(0);
    }
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "player-one-dynamic-vault-"));
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = root;
    resetDynamicToolSecretStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "dynamic-test",
        keys: { "dynamic-test": Buffer.alloc(32, 31) },
        protection: "memory",
      }),
    });
  });

  afterEach(async () => {
    if (savedStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
    else process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    resetDynamicToolSecretStoreForTests();
    closeVaultRuntimeForTests();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("mirrors and verifies the legacy plaintext store without removing it", async () => {
    const legacyPath = path.join(root, "tool-secrets.json");
    await writeFile(
      legacyPath,
      JSON.stringify({
        secrets: {
          service_key: {
            value: "legacy-dynamic-secret",
            createdAt: "2026-01-01T00:00:00.000Z",
            lastUsedAt: null,
            createdBy: "main",
            description: "Example service key",
          },
        },
      }),
      { mode: 0o600 },
    );

    expect(await hasSecret("service_key")).toBe(true);
    await expect(readFile(legacyPath, "utf8")).resolves.toContain("legacy-dynamic-secret");
    expect(await resolveSecrets(["service_key", "missing_key"])).toEqual({
      service_key: "legacy-dynamic-secret",
    });
    expect(await listSecretNames()).toEqual([
      expect.objectContaining({ name: "service_key", description: "Example service key" }),
    ]);
    await expect(
      (await getVaultService()).findImportedItem(
        operatorContext(),
        "dynamic-tool-secret:service_key",
      ),
    ).resolves.toMatchObject({
      metadata: {
        exposure: "legacy-exposed",
        aliases: expect.arrayContaining(["service_key"]),
      },
    });
    expect((await readFile(path.join(root, "vault.db"))).includes(Buffer.from("legacy-dynamic-secret"))).toBe(false);
  });

  it("does not inspect or import a legacy store on a vault-native installation", async () => {
    await writeFile(
      path.join(root, "vault-installation.json"),
      JSON.stringify({ version: 1, profile: "vault-native", source: "managed-first-boot" }),
      { mode: 0o600 },
    );
    const legacyPath = path.join(root, "tool-secrets.json");
    await writeFile(
      legacyPath,
      JSON.stringify({ secrets: { service_key: { value: "native-must-not-import" } } }),
      { mode: 0o600 },
    );

    expect(await hasSecret("service_key")).toBe(false);
    await expect(readFile(legacyPath, "utf8")).resolves.toContain("native-must-not-import");
    await expect(
      (await getVaultService()).findImportedItem(
        operatorContext(),
        "dynamic-tool-secret:service_key",
      ),
    ).resolves.toBeUndefined();
  });

  it("links, rotates and unlinks native vault references without deleting source items", async () => {
    const first = await createSource("first", "First service key");
    await setSecretFromVaultRef({
      name: "service_key",
      ref: { source: "vault", provider: "player-one", id: first.id },
      createdBy: "main",
      projectId: "project-a",
    });
    expect(await resolveSecrets(["service_key"])).toEqual({ service_key: "first" });

    const second = await createSource("second", "Second service key");
    await setSecretFromVaultRef({
      name: "service_key",
      ref: { source: "vault", provider: "player-one", id: second.id },
      createdBy: "main",
      projectId: "project-a",
    });
    expect(await resolveSecrets(["service_key"])).toEqual({ service_key: "second" });
    await expect(
      (await getVaultService()).getManagedItem(operatorContext(), first.id),
    ).resolves.toMatchObject({ status: "active" });

    expect(await deleteSecret("service_key")).toBe(true);
    expect(await hasSecret("service_key")).toBe(false);
    await expect(
      (await getVaultService()).getManagedItem(operatorContext(), second.id),
    ).resolves.toMatchObject({ status: "active" });
    const db = await readFile(path.join(root, "vault.db"));
    expect(db.includes(Buffer.from("first"))).toBe(false);
    expect(db.includes(Buffer.from("second"))).toBe(false);
  });

  it("rejects malformed and cross-project references", async () => {
    await expect(
      setSecretFromVaultRef({
        name: "service_key",
        ref: "not-a-vault-ref",
        createdBy: "main",
      }),
    ).rejects.toThrow("native Player One VaultRef");

    const foreign = await createSource("foreign", "Foreign key", "project-b");
    await expect(
      setSecretFromVaultRef({
        name: "service_key",
        ref: { source: "vault", provider: "player-one", id: foreign.id },
        createdBy: "main",
        projectId: "project-a",
      }),
    ).rejects.toThrow("different project");
  });
});
