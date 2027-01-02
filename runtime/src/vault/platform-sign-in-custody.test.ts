import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publicItem } from "../agents/tools/oc-vault-manage-tool.params.js";
import {
  getVaultManagedOidcClientSecretId,
  hasVaultManagedOidcClientSecret,
  setVaultManagedOidcClientSecretId,
} from "../canon/platform-oidc-custody-state.js";
import { hasPlayerOneVoiceInstanceOidcEnv } from "../canon/player-one-voice.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import {
  isPlatformManagedVaultItem,
  isPlatformSignInCustodyVaultItem,
  MANAGED_OIDC_CLIENT_SECRET_ENV_NAME,
  PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
} from "./managed-items.js";
import {
  MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID,
  PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
  PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
  readManagedOidcClientSecret,
  readManagedOidcClientSecretStatus,
  readPlatformSessionTokensBatchFromVault,
  syncManagedOidcClientSecret,
  syncPlatformSessionTokensWithVault,
} from "./platform-sign-in-custody.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultIntegrityError, VaultLockedError, VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultRef } from "./types.js";

const operatorContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-test",
  operator: true,
  consumer: "test",
  purpose: "test vault custody",
};

const agentContext: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker",
  projectId: "proj-1",
  consumer: "test",
  purpose: "test agent boundary",
};

const mainAgentContext: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  mainAgent: true,
  projectId: "proj-1",
  sessionKey: "agent:main:main",
  consumer: "test",
  purpose: "test main agent boundary",
};

describe("platform sign-in Vault custody", () => {
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    store = new VaultStore({
      dbPath: ":memory:",
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-k1",
        keys: { "test-k1": randomBytes(32) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    setVaultManagedOidcClientSecretId(null);
  });

  afterEach(() => {
    setVaultManagedOidcClientSecretId(null);
    store.close();
  });

  it("ingests the OIDC client secret into Vault, clears the env var, and restricts grants to the OIDC integration", async () => {
    const env: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
      [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]: "oidc-secret-initial-1234", // secret-scan-ok: inert fixture
    };

    const synced = await syncManagedOidcClientSecret(
      { env, updateProcessState: true },
      { getVaultService: async () => service, now: () => 1_700_000_000_000 },
    );

    expect(synced).toEqual({
      status: "synced",
      itemId: expect.any(String),
      created: true,
      rotated: false,
    });
    expect(env[MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]).toBeUndefined();
    expect(hasVaultManagedOidcClientSecret()).toBe(true);
    expect(getVaultManagedOidcClientSecretId()).toBe(synced.status === "synced" ? synced.itemId : null);

    const item = await service.findImportedItem(operatorContext, MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID);
    expect(item).toBeDefined();
    expect(item!.accessMode).toBe("operator-managed");
    expect(isPlatformManagedVaultItem(item!.metadata)).toBe(true);

    const grants = await service.listItemGrants(operatorContext, item!.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      principalType: "integration",
      principalId: PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
      effect: "allow",
      actions: ["use"],
    });

    // Agents cannot discover or use the managed client secret.
    expect((await service.searchPage(agentContext, { query: "OIDC" })).items).toEqual([]);
    await expect(service.resolveForIntegration(agentContext, item!.id)).rejects.toThrow();

    // The integration reader resolves the stored secret.
    expect(await readManagedOidcClientSecret({ getVaultService: async () => service })).toBe(
      "oidc-secret-initial-1234",
    );

    // Masking picks up the stored client secret automatically.
    const maskable = await service.listMaskableSecrets();
    expect(maskable.flatMap((entry) => entry.values)).toContain("oidc-secret-initial-1234");
  });

  it("resolves an existing Vault-held OIDC secret when the env var is omitted, and rotates when a new env value arrives", async () => {
    const initialEnv: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
      [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]: "oidc-secret-v1-fixture", // secret-scan-ok: inert fixture
    };
    const first = await syncManagedOidcClientSecret(
      { env: initialEnv, updateProcessState: true },
      { getVaultService: async () => service },
    );
    expect(first.status).toBe("synced");

    // Subsequent boot / SIGUSR1 restart without the env variable keeps sign-in configured from Vault.
    setVaultManagedOidcClientSecretId(null);
    const restartEnv: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
    };
    const held = await syncManagedOidcClientSecret(
      { env: restartEnv, updateProcessState: true },
      { getVaultService: async () => service },
    );
    expect(held).toEqual({ status: "vault-held", itemId: first.status === "synced" ? first.itemId : "" });
    expect(hasVaultManagedOidcClientSecret()).toBe(true);

    // Providing a rotated value in the environment updates the same Vault item and clears the env var.
    const rotateEnv: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
      [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]: "oidc-secret-v2-fixture", // secret-scan-ok: inert fixture
    };
    const rotated = await syncManagedOidcClientSecret(
      { env: rotateEnv, updateProcessState: true },
      { getVaultService: async () => service },
    );
    expect(rotated).toEqual({
      status: "synced",
      itemId: first.status === "synced" ? first.itemId : "",
      created: false,
      rotated: true,
    });
    expect(rotateEnv[MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]).toBeUndefined();
    expect(await readManagedOidcClientSecret({ getVaultService: async () => service })).toBe("oidc-secret-v2-fixture");
  });

  it("leaves the environment untouched when Vault is unavailable during sync", async () => {
    const env: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
      [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]: "oidc-secret-fallback", // secret-scan-ok: inert fixture
    };
    await expect(
      syncManagedOidcClientSecret(
        { env, updateProcessState: true },
        {
          getVaultService: async () => {
            throw new Error("vault locked");
          },
        },
      ),
    ).rejects.toThrow("vault locked");
    expect(env[MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]).toBe("oidc-secret-fallback");
    expect(hasVaultManagedOidcClientSecret()).toBe(false);
  });

  it("stores platform session tokens in Vault, binds them to session digest, rotates in place, and prunes ended sessions", async () => {
    let persistedRefs: Record<string, VaultRef> = {};
    await syncPlatformSessionTokensWithVault(
      [
        {
          digest: "digest-1",
          refreshToken: "refresh-token-one-1234", // secret-scan-ok: inert fixture
          idToken: "id-token-one-1234", // secret-scan-ok: inert fixture
        },
      ],
      async (refs) => {
        persistedRefs = refs;
      },
      { vaultService: service, now: () => 1_700_000_000_000 },
    );

    const ref1 = persistedRefs["digest-1"];
    expect(ref1).toEqual({ source: "vault", provider: "player-one", id: expect.any(String) });

    const items = await service.listItems(operatorContext);
    expect(items).toHaveLength(1);
    expect(items[0].metadata.kind).toBe("oauth-bundle");
    expect(items[0].metadata.provenance?.sourceType).toBe(PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE);
    expect(isPlatformManagedVaultItem(items[0].metadata)).toBe(true);
    expect(items[0].currentVersion).toBe(1);

    const grants = await service.listItemGrants(operatorContext, items[0].id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      principalType: "integration",
      principalId: PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
      actions: ["use"],
    });

    // Matching digest resolves; mismatched digest is refused.
    expect(
      await readPlatformSessionTokensBatchFromVault(
        [
          { digest: "digest-1", ref: ref1 },
          { digest: "digest-other", ref: ref1 },
        ],
        { vaultService: service },
      ),
    ).toEqual({
      "digest-1": { refreshToken: "refresh-token-one-1234", idToken: "id-token-one-1234" }, // secret-scan-ok: inert fixture
    });

    // Unchanged tokens reuse the same version without creating extra rows.
    await syncPlatformSessionTokensWithVault(
      [
        {
          digest: "digest-1",
          refreshToken: "refresh-token-one-1234", // secret-scan-ok: inert fixture
          idToken: "id-token-one-1234", // secret-scan-ok: inert fixture
        },
      ],
      async () => {},
      { vaultService: service },
    );
    expect((await service.listItems(operatorContext))[0].currentVersion).toBe(1);

    // Rolled refresh token updates the item in place.
    await syncPlatformSessionTokensWithVault(
      [
        {
          digest: "digest-1",
          refreshToken: "refresh-token-two-5678", // secret-scan-ok: inert fixture
          idToken: "id-token-two-5678", // secret-scan-ok: inert fixture
        },
      ],
      async () => {},
      { vaultService: service },
    );
    expect((await service.listItems(operatorContext))[0].currentVersion).toBe(2);
    expect(
      await readPlatformSessionTokensBatchFromVault([{ digest: "digest-1", ref: ref1 }], { vaultService: service }),
    ).toEqual({
      "digest-1": { refreshToken: "refresh-token-two-5678", idToken: "id-token-two-5678" }, // secret-scan-ok: inert fixture
    });

    // Maskable secrets include both tokens.
    const maskableValues = (await service.listMaskableSecrets()).flatMap((entry) => entry.values);
    expect(maskableValues).toContain("refresh-token-two-5678");
    expect(maskableValues).toContain("id-token-two-5678");

    // Ending the session prunes its Vault item.
    await syncPlatformSessionTokensWithVault([], async () => {}, { vaultService: service });
    expect(await service.listItems(operatorContext)).toEqual([]);
  });

  it("hides platform sign-in custody items from Main agent discovery, access requests, and non-integration grants", async () => {
    const env: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
      [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]: "oidc-secret-main-check", // secret-scan-ok: inert fixture
    };
    const synced = await syncManagedOidcClientSecret(
      { env, updateProcessState: true },
      { getVaultService: async () => service },
    );
    expect(synced.status).toBe("synced");
    const oidcItemId = synced.status === "synced" ? synced.itemId : "";

    let sessionRefs: Record<string, VaultRef> = {};
    await syncPlatformSessionTokensWithVault(
      [
        {
          digest: "session-digest-main-check",
          refreshToken: "rt-main-check", // secret-scan-ok: inert fixture
          idToken: "id-main-check", // secret-scan-ok: inert fixture
        },
      ],
      async (refs) => {
        sessionRefs = refs;
      },
      { vaultService: service },
    );
    const sessionItemId = sessionRefs["session-digest-main-check"].id;

    // Main agent cannot discover either item or read their provenance metadata.
    expect((await service.searchPage(mainAgentContext, {})).items).toEqual([]);
    expect((await service.searchPage(mainAgentContext, { query: "Platform" })).items).toEqual([]);
    expect((await service.searchPage(mainAgentContext, { query: "OIDC" })).items).toEqual([]);

    // Main agent cannot request access or inspect either item by ID.
    await expect(
      service.requestAccess(mainAgentContext, { itemId: oidcItemId, actions: ["use"] }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(
      service.requestAccess(mainAgentContext, { itemId: sessionItemId, actions: ["use"] }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(service.getItem(mainAgentContext, { itemId: oidcItemId, mode: "use" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );

    // Operator grants to agents, projects, harnesses, or unrelated integrations are refused.
    for (const itemId of [oidcItemId, sessionItemId]) {
      const stored = (await service.listItems(operatorContext)).find((entry) => entry.id === itemId)!;
      expect(isPlatformSignInCustodyVaultItem(stored.metadata)).toBe(true);
      await expect(
        service.grantItem(operatorContext, {
          itemId,
          principalType: "agent",
          principalId: "main",
          actions: ["use"],
        }),
      ).rejects.toThrow(/owning runtime integration/);
      await expect(
        service.grantItem(operatorContext, {
          itemId,
          principalType: "integration",
          principalId: "platform:other",
          actions: ["use"],
        }),
      ).rejects.toThrow(/owning runtime integration/);
    }
  });

  it("distinguishes missing vs unavailable Vault in OIDC secret status and clears stale process custody state on failure", async () => {
    expect(await readManagedOidcClientSecretStatus({ getVaultService: async () => service })).toEqual({
      status: "missing",
    });

    const lockedErr = new VaultLockedError("vault is locked");
    expect(
      await readManagedOidcClientSecretStatus({
        getVaultService: async () => {
          throw lockedErr;
        },
      }),
    ).toEqual({
      status: "vault-unavailable",
      error: lockedErr,
    });

    setVaultManagedOidcClientSecretId("stale-id", {
      issuer: "https://auth.example.test/",
      clientId: "app-1",
    });
    expect(
      hasPlayerOneVoiceInstanceOidcEnv({
        PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
        PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
      }),
    ).toBe(true);
    expect(
      hasPlayerOneVoiceInstanceOidcEnv({
        PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
        PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
        PLAYER_ONE_OIDC_CLIENT_SECRET: "",
      }),
    ).toBe(false);

    await expect(
      syncManagedOidcClientSecret(
        {
          env: {
            PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
            PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
          },
          updateProcessState: true,
        },
        {
          getVaultService: async () => {
            throw lockedErr;
          },
        },
      ),
    ).rejects.toThrow("vault is locked");
    expect(hasVaultManagedOidcClientSecret()).toBe(false);
  });

  it("propagates VaultLockedError and VaultIntegrityError during batch session token reads instead of omitting entries", async () => {
    const fakeRef: VaultRef = { source: "vault", provider: "player-one", id: "item-1" };
    const lockedService = {
      resolveForIntegration: async () => {
        throw new VaultLockedError("locked");
      },
    } as unknown as VaultService;
    await expect(
      readPlatformSessionTokensBatchFromVault([{ digest: "d1", ref: fakeRef }], { vaultService: lockedService }),
    ).rejects.toBeInstanceOf(VaultLockedError);

    const corruptService = {
      resolveForIntegration: async () => {
        throw new VaultIntegrityError("corrupt");
      },
    } as unknown as VaultService;
    await expect(
      readPlatformSessionTokensBatchFromVault([{ digest: "d1", ref: fakeRef }], { vaultService: corruptService }),
    ).rejects.toBeInstanceOf(VaultIntegrityError);

    const deniedService = {
      resolveForIntegration: async () => {
        throw new VaultAccessDeniedError("not_visible");
      },
    } as unknown as VaultService;
    await expect(
      readPlatformSessionTokensBatchFromVault([{ digest: "d1", ref: fakeRef }], { vaultService: deniedService }),
    ).resolves.toEqual({});
  });

  it("respects PLAYER_ONE_VAULT_AUTO_INIT=0 for baseDir stores and scrubs the index file before pruning when empty", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vault-session-env-"));
    try {
      await expect(
        syncPlatformSessionTokensWithVault(
          [
            {
              digest: "d-auto-init-off",
              refreshToken: "rt-off", // secret-scan-ok: inert fixture
              idToken: "id-off", // secret-scan-ok: inert fixture
            },
          ],
          async () => {},
          { baseDir: dir, env: { PLAYER_ONE_VAULT_AUTO_INIT: "0" } },
        ),
      ).rejects.toThrow(/locked|key/i);

      let persistedEmpty: Record<string, VaultRef> | null = null;
      const lockedVault = {
        listItems: async () => {
          throw new VaultLockedError("locked");
        },
      } as unknown as VaultService;
      await expect(
        syncPlatformSessionTokensWithVault(
          [],
          async (refs) => {
            persistedEmpty = refs;
          },
          { vaultService: lockedVault },
        ),
      ).rejects.toBeInstanceOf(VaultLockedError);
      expect(persistedEmpty).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("locks sign-in custody items against metadata tampering, replace, disable, access-mode downgrade, and use bindings, and binds OIDC secret to issuer and clientId", async () => {
    const env: Record<string, string | undefined> = {
      PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
      PLAYER_ONE_OIDC_CLIENT_ID: "app-bound-1",
      [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]: "oidc-secret-bound-1234", // secret-scan-ok: inert fixture
    };
    const synced = await syncManagedOidcClientSecret(
      { env, updateProcessState: true },
      { getVaultService: async () => service },
    );
    expect(synced.status).toBe("synced");
    const oidcItemId = synced.status === "synced" ? synced.itemId : "";
    const oidcItem = (await service.listItems(operatorContext)).find((entry) => entry.id === oidcItemId)!;

    // Scope binding: matching (issuer, clientId) resolves; mismatched issuer or clientId is refused.
    expect(
      await readManagedOidcClientSecret(
        { getVaultService: async () => service },
        { issuer: "https://auth.example.test/", clientId: "app-bound-1" },
      ),
    ).toBe("oidc-secret-bound-1234");
    expect(
      await readManagedOidcClientSecret(
        { getVaultService: async () => service },
        { issuer: "https://other.example.test/", clientId: "app-bound-1" },
      ),
    ).toBeNull();
    expect(
      await readManagedOidcClientSecret(
        { getVaultService: async () => service },
        { issuer: "https://auth.example.test/", clientId: "app-other" },
      ),
    ).toBeNull();

    // Operator metadata updates cannot strip custody provenance, change kind, or append consumers.
    await expect(
      service.updateItemMetadata(operatorContext, oidcItemId, {
        ...oidcItem.metadata,
        kind: "secure-note",
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(
      service.updateItemMetadata(operatorContext, oidcItemId, {
        ...oidcItem.metadata,
        provenance: {
          ...oidcItem.metadata.provenance!,
          sourceName: "OTHER_ENV",
          sourceId: "managed-infrastructure-env:OTHER_ENV",
        },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(
      service.updateItemMetadata(operatorContext, oidcItemId, {
        ...oidcItem.metadata,
        provenance: {
          ...oidcItem.metadata.provenance!,
          consumers: [PLATFORM_OIDC_INTEGRATION_PRINCIPAL, "platform:arbitrary"],
        },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    // Non-system operator replace, disable, access-mode downgrade, and use bindings are refused.
    await expect(
      service.replaceItem(operatorContext, oidcItemId, {
        metadata: oidcItem.metadata,
        material: Buffer.from("overwritten"), // secret-scan-ok: inert fixture
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(service.setItemEnabled(operatorContext, oidcItemId, false)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.setItemAccessMode(operatorContext, oidcItemId, "owner-managed")).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(
      service.createUseBinding(operatorContext, {
        itemId: oidcItemId,
        principalType: "agent",
        principalId: "main",
        consumer: "exec",
        purpose: "test",
        policy: { protocol: "command" },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    // Operator publicItem redacts session digest from session item provenance.sourceId.
    const sessionDigest = "digest-redacted-in-manage-output";
    await syncPlatformSessionTokensWithVault(
      [
        {
          digest: sessionDigest,
          refreshToken: "rt-ui-check", // secret-scan-ok: inert fixture
          idToken: "id-ui-check", // secret-scan-ok: inert fixture
        },
      ],
      async () => {},
      { vaultService: service },
    );
    const sessionStored = (await service.listItems(operatorContext)).find(
      (entry) => entry.metadata.provenance?.sourceType === PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
    )!;
    const serialized = publicItem(sessionStored);
    expect(serialized.metadata.provenance?.sourceId).toBe(PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE);
    expect(JSON.stringify(serialized)).not.toContain(sessionDigest);
  });
});
