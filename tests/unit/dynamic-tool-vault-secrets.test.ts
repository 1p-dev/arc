import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../../easyclaw/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  setVaultRuntimeOptionsForTests,
} from "../../easyclaw/src/vault/runtime.js";
import {
  deleteSecret,
  hasSecret,
  listSecretNames,
  resetDynamicToolSecretStoreForTests,
  resolveSecrets,
  setSecret,
} from "../../plugin/src/dynamic-tools/secret-store.js";
import { setStateDir } from "../../plugin/src/openclaw-paths.js";

describe("dynamic-tool vault secrets", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "easy-dynamic-vault-"));
    setStateDir(root);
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
    resetDynamicToolSecretStoreForTests();
    closeVaultRuntimeForTests();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("migrates and verifies the legacy plaintext store before removing it", async () => {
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
    await expect(readFile(legacyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await resolveSecrets(["service_key", "missing_key"])).toEqual({
      service_key: "legacy-dynamic-secret",
    });
    expect(await listSecretNames()).toEqual([
      expect.objectContaining({ name: "service_key", description: "Example service key" }),
    ]);
    expect((await readFile(path.join(root, "vault.db"))).includes(Buffer.from("legacy-dynamic-secret"))).toBe(false);
  });

  it("stores, rotates and deletes through the vault", async () => {
    await setSecret({ name: "service_key", value: "first", createdBy: "main" });
    await setSecret({ name: "service_key", value: "second", createdBy: "main" });
    expect(await resolveSecrets(["service_key"])).toEqual({ service_key: "second" });
    expect(await deleteSecret("service_key")).toBe(true);
    expect(await hasSecret("service_key")).toBe(false);
  });
});
