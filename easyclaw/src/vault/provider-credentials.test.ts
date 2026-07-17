import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { storeOAuthCredential } from "./oauth-credentials.js";
import {
  deleteProviderVaultCredentials,
  storeProviderVaultCredential,
} from "./provider-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test provider storage",
};

describe("provider vault credentials", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-provider-"));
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

  it("stores provider material only in the vault and rotates the stable item", async () => {
    const first = await storeProviderVaultCredential(
      { provider: "OpenAI", label: "work", value: "first-secret" },
      { service, context: operator },
    );
    const second = await storeProviderVaultCredential(
      { provider: "OpenAI", label: "work", value: "second-secret" },
      { service, context: operator },
    );

    expect(second.ref).toEqual(first.ref);
    expect(second.item.currentVersion).toBe(2);
    expect(second.item.metadata).toMatchObject({
      kind: "api-key",
      title: "openai API key (work)",
      provenance: {
        sourceType: "provider-connect",
        sourceId: "provider-connect:openai:work",
        provider: "openai",
        accountHint: "work",
      },
    });
    const grants = await service.listItemGrants(operator, second.ref.id);
    expect(grants).toEqual([
      expect.objectContaining({
        principalType: "integration",
        principalId: "provider:openai",
        actions: ["use"],
      }),
    ]);
    const value = await service.getItem(operator, { itemId: second.ref.id, mode: "read" });
    expect(value.mode === "read" ? value.value.toString("utf8") : "").toBe("second-secret");
  });

  it("deletes only provider-connect items for the disconnected labels", async () => {
    const work = await storeProviderVaultCredential(
      { provider: "openai", label: "work", value: "work-secret" },
      { service, context: operator },
    );
    const personal = await storeProviderVaultCredential(
      { provider: "openai", label: "personal", value: "personal-secret" },
      { service, context: operator },
    );

    expect(
      await deleteProviderVaultCredentials(
        { provider: "openai", labels: ["work"] },
        { service, context: operator },
      ),
    ).toEqual([work.item.id]);
    expect(await service.findImportedItem(operator, work.sourceId)).toBeUndefined();
    expect(await service.findImportedItem(operator, personal.sourceId)).toMatchObject({
      id: personal.item.id,
    });
  });

  it("deletes the OAuth bundle owned by a disconnected profile", async () => {
    const oauth = await storeOAuthCredential({
      profileId: "openai-codex:work",
      credential: {
        type: "oauth",
        provider: "openai-codex",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      },
      dependencies: { service, managementContext: operator },
    });

    expect(
      await deleteProviderVaultCredentials(
        {
          provider: "openai-codex",
          labels: [],
          profileIds: ["openai-codex:work"],
        },
        { service, context: operator },
      ),
    ).toEqual([oauth.item.id]);
    expect(
      await service.findImportedItem(operator, "auth-profile-oauth:openai-codex:work"),
    ).toBeUndefined();
  });
});
