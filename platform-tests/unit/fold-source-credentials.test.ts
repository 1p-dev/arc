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
} from "../../runtime/src/knowledge/fold-source-credentials.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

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
  let previousVaultProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    // Pin the vault installation profile: it decides whether the legacy
    // plaintext file is unlinked after import, and reading whatever the host
    // happened to have made that assertion depend on the developer's machine.
    // Restored in afterEach -- an env var set and left behind is the same
    // cross-test leak this pin exists to remove.
    previousVaultProfile = process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE;
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    stateDir = await mkdtemp(path.join(os.tmpdir(), "player-one-fold-source-credentials-"));
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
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
    if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
    else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    if (previousVaultProfile === undefined) {
      delete process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE;
    } else {
      process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = previousVaultProfile;
    }
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    await rm(stateDir, { recursive: true, force: true });
  });

  it("links the captured item without copying material and grants only source-scoped use", async () => {
    const service = await getVaultService();
    const material = Buffer.from("fold-secret-one", "utf8");
    // The item's project comes from the authorization context, never from this
    // input, so the context is what puts it in PROJECT_ID.
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Captured Fold key",
        tags: ["fold"],
        aliases: [],
      },
      material,
    });
    material.fill(0);
    const ref = { source: "vault" as const, provider: "player-one" as const, id: item.id };

    const linked = await linkFoldSourceCredential("manual-fold:one", ref, PROJECT_ID);

    expect(linked.ref).toEqual(ref);
    expect(linked.item.id).toBe(item.id);
    expect((await service.listItems(operatorContext())).map((candidate) => candidate.id)).toEqual([
      item.id,
    ]);
    // Assert the INTEGRATION grant specifically rather than the whole list.
    // createItem now records an owner grant for the creating operator, so a
    // whole-list match breaks on ownership modelling that has nothing to do
    // with what this test is about -- and it would have hidden a second
    // integration grant behind the same failure.
    const grantsAfterLink = await service.listItemGrants(operatorContext(), item.id);
    expect(grantsAfterLink.filter((grant) => grant.principalType === "integration")).toEqual([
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
    // The revoke must remove the integration's access; the owner's own grant is
    // not its to take.
    expect(
      (await service.listItemGrants(operatorContext(), item.id)).filter(
        (grant) => grant.principalType === "integration",
      ),
    ).toEqual([]);
    expect((await service.getManagedItem(operatorContext(), item.id)).status).toBe("active");
  });

  it("rejects a captured item owned by another project without granting access", async () => {
    const service = await getVaultService();
    const material = Buffer.from("other-project-secret", "utf8");
    const item = await service.createItem(operatorContext("project-b"), {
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
      { source: "vault", provider: "player-one", id: item.id },
      PROJECT_ID,
    )).rejects.toMatchObject({ code: "credential_project_access_denied" });
    // The rejection above is the security property; this is the belt on it. The
    // cross-project caller must gain NOTHING, so assert no grant exists for the
    // fold-source integration. The item's own creator holds an owner grant from
    // createItem, which is not what this test is guarding.
    expect(
      (await service.listItemGrants(operatorContext("project-b"), item.id)).filter(
        (grant) => grant.principalType === "integration",
      ),
    ).toEqual([]);
  });

  it("rejects temporary capture items", async () => {
    const service = await getVaultService();
    const material = Buffer.from("temporary-secret", "utf8");
    const item = await service.createItem(operatorContext(), {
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
      { source: "vault", provider: "player-one", id: item.id },
      PROJECT_ID,
    )).rejects.toMatchObject({ code: "credential_ref_temporary" });
    // Same shape as the cross-project case: a refused link must leave the
    // integration with nothing. The creator's owner grant is not in scope.
    expect(
      (await service.listItemGrants(operatorContext(), item.id)).filter(
        (grant) => grant.principalType === "integration",
      ),
    ).toEqual([]);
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
    // Removal of the PLAINTEXT file is gated on the installation profile
    // (fold-source-credentials.ts): a legacy-compatible install keeps it, because
    // the legacy path still has to be able to read it. The fleet runs
    // legacy-compatible, so this is the branch most instances are on -- and it
    // means an imported plaintext credential stays on disk there by design.
    // Asserted explicitly rather than inferred from whatever the host resolves
    // to, which is why this case started failing without any behaviour change.
    if (process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE === "legacy-compatible") {
      // The legacy reader still has to be able to open it, so the plaintext
      // file stays. Worth knowing: the fleet runs legacy-compatible, so this is
      // the branch nearly every instance is on.
      expect(await readFile(legacyPath, "utf8")).toContain("manual-fold:legacy");
    } else {
      await expect(readFile(legacyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    }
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
