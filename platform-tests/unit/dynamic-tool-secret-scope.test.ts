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

/**
 * Scoping and redaction in the dynamic-tool secret store.
 *
 * The store is a set of NAMED SLOTS over the encrypted vault: a slot is an
 * alias on a vault item, never a copy of its material. Two properties carry
 * the security weight, and neither is pinned by the migration/linking suite
 * next door. First, nothing but `resolveSecrets` ever returns material, and
 * it returns only the names the definition asked for. Second, the slot name
 * space is narrow and validated, so a definition cannot address a vault item
 * by a name of its own choosing.
 *
 * Companion suite: `dynamic-tool-vault-secrets.test.ts` (legacy import,
 * linking and rotation).
 */

describe("dynamic-tool secret scoping", () => {
  let root: string;
  let savedStateDir: string | undefined;

  function operatorContext(projectId = "project-a"): VaultAuthorizationContext {
    return {
      principalType: "operator",
      principalId: "test-operator",
      projectId,
      operator: true,
      consumer: "test",
      purpose: "test dynamic-tool secret scoping",
    };
  }

  async function vaultItem(value: string, title: string, projectId = "project-a") {
    const service = await getVaultService();
    const material = Buffer.from(value, "utf8");
    try {
      return await service.createItem(operatorContext(projectId), {
        metadata: {
          kind: "api-key",
          title,
          description: `${title} description`,
          tags: ["user-supplied"],
          aliases: [],
          provenance: { sourceType: "user-prompt", sourceId: `user-prompt:${title}` },
        },
        material,
      });
    } finally {
      material.fill(0);
    }
  }

  async function slot(name: string, value: string) {
    const item = await vaultItem(value, `item-for-${name}`);
    await setSecretFromVaultRef({
      name,
      ref: { source: "vault", provider: "player-one", id: item.id },
      createdBy: "main",
      description: `${name} slot`,
      projectId: "project-a",
    });
    return item;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "player-one-dyn-secret-scope-"));
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = root;
    resetDynamicToolSecretStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "dynamic-scope-test",
        keys: { "dynamic-scope-test": Buffer.alloc(32, 17) },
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

  describe("slot names are validated before anything is looked up", () => {
    const badNames = ["Acme_Key", "1key", "a", "acme-key", "acme key", "", "  ", `${"a".repeat(65)}`];

    for (const name of badNames) {
      it(`refuses the slot name '${name.replace(/\n/g, "\\n")}'`, async () => {
        await expect(hasSecret(name)).rejects.toThrow(/invalid secret name/);
        await expect(resolveSecrets([name])).rejects.toThrow(/invalid secret name/);
        await expect(deleteSecret(name)).rejects.toThrow(/invalid secret name/);
        await expect(
          setSecretFromVaultRef({
            name,
            ref: { source: "vault", provider: "player-one", id: "whatever" },
            createdBy: "main",
          }),
        ).rejects.toThrow(/invalid secret name/);
      });
    }

    it("accepts a snake_case name of two to sixty-four characters, trimming the edges", async () => {
      await slot("ab", "short-name-value");
      expect(await hasSecret("ab")).toBe(true);
      // Surrounding whitespace and a trailing newline are trimmed, not
      // rejected: the same slot is addressed either way.
      expect(await hasSecret("  ab  ")).toBe(true);
      expect(await hasSecret("ab\n")).toBe(true);
      expect(await resolveSecrets([" ab "])).toEqual({ ab: "short-name-value" });
    });
  });

  describe("reads never widen", () => {
    it("hasSecret answers without exposing the value", async () => {
      await slot("acme_key", "sk-live-acme");
      expect(await hasSecret("acme_key")).toBe(true);
      expect(await hasSecret("never_set")).toBe(false);
    });

    it("listSecretNames returns metadata only, never material", async () => {
      await slot("acme_key", "sk-live-acme");
      await slot("beta_key", "sk-live-beta");
      const listed = await listSecretNames();
      expect(listed.map((s) => s.name)).toEqual(["acme_key", "beta_key"]);
      expect(JSON.stringify(listed)).not.toContain("sk-live-acme");
      expect(JSON.stringify(listed)).not.toContain("sk-live-beta");
      // The shape an agent reads: names, timestamps and the operator's note.
      expect(Object.keys(listed[0]).sort()).toEqual(["createdAt", "description", "lastUsedAt", "name"]);
      expect(listed[0].lastUsedAt).toBeNull();
    });

    it("listSecretNames does not report vault items that hold no dynamic-tool slot", async () => {
      await vaultItem("sk-live-unrelated", "some-other-integration");
      await slot("acme_key", "sk-live-acme");
      expect((await listSecretNames()).map((s) => s.name)).toEqual(["acme_key"]);
    });

    it("resolveSecrets returns exactly the slots that were asked for", async () => {
      await slot("acme_key", "sk-live-acme");
      await slot("beta_key", "sk-live-beta");
      expect(await resolveSecrets(["acme_key"])).toEqual({ acme_key: "sk-live-acme" });
      expect(await resolveSecrets([])).toEqual({});
    });

    it("resolveSecrets omits an unknown slot rather than throwing, so the executor can name it", async () => {
      await slot("acme_key", "sk-live-acme");
      // The executor turns this gap into `missing_secrets` with the slot name;
      // an exception here would surface as an opaque executor error instead.
      expect(await resolveSecrets(["acme_key", "never_set"])).toEqual({ acme_key: "sk-live-acme" });
    });

    it("resolveSecrets de-duplicates a repeated request to one value", async () => {
      await slot("acme_key", "sk-live-acme");
      expect(await resolveSecrets(["acme_key", "acme_key"])).toEqual({ acme_key: "sk-live-acme" });
    });
  });

  describe("deleting a slot", () => {
    it("reports false for a slot that was never registered", async () => {
      expect(await deleteSecret("never_set")).toBe(false);
    });

    it("unlinks the slot so the tool stops resolving, and says so once", async () => {
      await slot("acme_key", "sk-live-acme");
      expect(await deleteSecret("acme_key")).toBe(true);
      expect(await resolveSecrets(["acme_key"])).toEqual({});
      expect(await hasSecret("acme_key")).toBe(false);
      expect(await deleteSecret("acme_key")).toBe(false);
    });

    it("leaves the other slots alone", async () => {
      await slot("acme_key", "sk-live-acme");
      await slot("beta_key", "sk-live-beta");
      await deleteSecret("acme_key");
      expect(await resolveSecrets(["beta_key"])).toEqual({ beta_key: "sk-live-beta" });
    });
  });

  describe("the legacy plaintext file is an import source, not the store", () => {
    it("is never read on a vault-native installation", async () => {
      await writeFile(
        path.join(root, "vault-installation.json"),
        JSON.stringify({ version: 1, profile: "vault-native", source: "managed-first-boot" }),
        { mode: 0o600 },
      );
      await writeFile(
        path.join(root, "tool-secrets.json"),
        JSON.stringify({ secrets: { legacy_key: { value: "sk-live-legacy" } } }),
        { mode: 0o600 },
      );
      // A vault-native profile has no legacy phase at all: the file is left
      // untouched on disk and its entries never become slots.
      expect(await listSecretNames()).toEqual([]);
      expect(await resolveSecrets(["legacy_key"])).toEqual({});
    });

    it("is imported once on a legacy-compatible installation, and the file is left in place", async () => {
      const legacyPath = path.join(root, "tool-secrets.json");
      await writeFile(
        legacyPath,
        JSON.stringify({ secrets: { legacy_key: { value: "sk-live-legacy", createdBy: "operator" } } }),
        { mode: 0o600 },
      );
      // No `vault-installation.json` means legacy-compatible, so the import
      // runs on first access and the slot resolves from the vault afterwards.
      expect(await resolveSecrets(["legacy_key"])).toEqual({ legacy_key: "sk-live-legacy" });
      expect((await listSecretNames()).map((s) => s.name)).toEqual(["legacy_key"]);
      await expect(readFile(legacyPath, "utf8")).resolves.toContain("sk-live-legacy");
    });
  });
});
