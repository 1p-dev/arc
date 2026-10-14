import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import {
  closeVaultRuntimeForTests,
  createVaultSecretRefResolver,
  getVaultRuntimeStatus,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "./runtime.js";

describe("vault runtime", () => {
  let root: string | undefined;

  afterEach(() => {
    closeVaultRuntimeForTests();
    if (root) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    root = undefined;
  });

  it("auto-initializes a durable local key provider for a new vault", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-runtime-default-"));
    setVaultRuntimeOptionsForTests({ dbPath: path.join(root, "vault.db"), env: {} });

    await expect(getVaultRuntimeStatus()).resolves.toMatchObject({
      state: "unlocked",
      protection: "mounted-file",
    });
    expect(fs.existsSync(path.join(root, "vault-keys", "keyring.json"))).toBe(true);
  });

  it("reports a visible locked state when local auto-initialization is disabled", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-runtime-locked-"));
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      env: { PLAYER_ONE_VAULT_AUTO_INIT: "0" },
    });

    await expect(getVaultRuntimeStatus()).resolves.toMatchObject({
      state: "locked",
      reason: "key_provider_unavailable",
    });
  });

  it("adapts native SecretRefs to an explicitly bound integration context", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-runtime-resolver-"));
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 21) },
        protection: "memory",
      }),
    });
    const service = await getVaultService();
    // Seeding runs as the operator: since project-scoped access control landed,
    // agent contexts may neither create an unscoped item nor grant to an
    // integration principal. The subject here is the resolver's bound context.
    const management = {
      principalType: "operator" as const,
      principalId: "test-operator",
      operator: true,
      consumer: "test",
      purpose: "vault management",
    };
    const item = await service.createItem(management, {
      metadata: { kind: "api-key", title: "OpenAI", tags: [], aliases: [] },
      material: Buffer.from("runtime-provider-key"),
    });
    await service.grantItem(management, {
      itemId: item.id,
      principalType: "integration",
      principalId: "provider:openai",
      actions: ["use"],
    });
    const resolver = createVaultSecretRefResolver({
      principalType: "integration",
      principalId: "provider:openai",
      consumer: "provider:openai",
      purpose: "model request",
    });

    await expect(resolver({ source: "vault", provider: "player-one", id: item.id })).resolves.toBe(
      "runtime-provider-key",
    );
  });
});
