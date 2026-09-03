import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import {
  isVaultBackedOAuthCredential,
  resolveOAuthCredential,
  rotateOAuthCredential,
  storeOAuthCredential,
} from "./oauth-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const managementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test",
  operator: true,
  consumer: "oauth-test",
  purpose: "test OAuth vault storage",
};

describe("OAuth vault credentials", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-oauth-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "oauth-key",
        keys: { "oauth-key": Buffer.alloc(32, 43) },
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

  function credential(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
    return {
      type: "oauth",
      provider: "openai-codex",
      access: "access-one",
      refresh: "refresh-one",
      expires: 1_900_000_000_000,
      email: "operator@example.test", // pii-ok
      accountId: "account-one",
      ...overrides,
    };
  }

  it("persists only an opaque reference in the auth profile", async () => {
    const stored = await storeOAuthCredential({
      profileId: "openai-codex:work",
      credential: credential(), // secret-scan-ok
      dependencies: { service, managementContext },
    });

    expect(isVaultBackedOAuthCredential(stored.credential)).toBe(true);
    expect(stored.credential).not.toHaveProperty("access");
    expect(stored.credential).not.toHaveProperty("refresh");
    expect(stored.credential).toMatchObject({
      provider: "openai-codex",
      accountId: "account-one",
      email: "operator@example.test", // pii-ok
      oauthRef: stored.ref,
    });

    await expect(
      resolveOAuthCredential({
        profileId: "openai-codex:work",
        credential: stored.credential, // secret-scan-ok
        service,
      }),
    ).resolves.toMatchObject({
      access: "access-one",
      refresh: "refresh-one",
      accountId: "account-one",
    });
  });

  it("rotates one encrypted item without exposing management to the provider", async () => {
    const stored = await storeOAuthCredential({
      profileId: "openai-codex:work",
      credential: credential(), // secret-scan-ok
      dependencies: { service, managementContext },
    });
    if (!isVaultBackedOAuthCredential(stored.credential)) {
      throw new Error("expected vault ref");
    }

    const rotated = await rotateOAuthCredential({
      profileId: "openai-codex:work",
      stored: stored.credential,
      credential: /* secret-scan-ok */ credential({
        access: "access-two",
        refresh: "refresh-two",
        expires: 1_910_000_000_000,
      }),
      service,
    });

    expect(rotated.oauthRef).toEqual(stored.ref);
    expect(rotated).not.toHaveProperty("access");
    expect((await service.listItems(managementContext))[0]?.currentVersion).toBe(2);
    await expect(
      resolveOAuthCredential({
        profileId: "openai-codex:work",
        credential: rotated,
        service,
      }),
    ).resolves.toMatchObject({
      access: "access-two",
      refresh: "refresh-two",
      expires: 1_910_000_000_000,
    });
  });

  it("keeps OAuth client secrets inside the encrypted bundle", async () => {
    const stored = await storeOAuthCredential({
      profileId: "chutes:work",
      credential: /* secret-scan-ok */ credential({
        provider: "chutes",
        clientId: "client-id",
        clientSecret: "client-secret", // secret-scan-ok
      }),
      dependencies: { service, managementContext },
    });

    expect(stored.credential).toMatchObject({ clientId: "client-id" });
    expect(stored.credential).not.toHaveProperty("clientSecret");
    await expect(
      resolveOAuthCredential({
        profileId: "chutes:work",
        credential: stored.credential, // secret-scan-ok
        service,
      }),
    ).resolves.toMatchObject({ clientId: "client-id", clientSecret: "client-secret" }); // secret-scan-ok
  });
});
