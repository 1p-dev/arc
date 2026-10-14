import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import { VaultService } from "../../runtime/src/vault/service.js";
import { VaultStore } from "../../runtime/src/vault/store.js";
import type { VaultAuthorizationContext } from "../../runtime/src/vault/types.js";
import {
  AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID,
  importLegacyUserPromptCredentials,
  scanLegacyUserPromptCredentials,
} from "../../runtime/src/vault/user-prompt-credential-migration.js";
import {
  agentImportedVaultSourceId,
  saveAgentImportedVaultCredential,
  saveUserPromptVaultCredential,
  userPromptVaultSourceId,
} from "../../runtime/src/vault/user-prompt-vault.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  consumer: "migration-test",
  purpose: "test legacy migration",
  operator: true,
};

describe("legacy user_prompt credential migration", () => {
  let root: string;
  let legacyRoot: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-vault-migration-"));
    legacyRoot = path.join(root, "legacy");
    await mkdir(legacyRoot, { recursive: true });
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-v1",
        keys: { "test-v1": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("imports idempotently, preserves trusted-agent access, and retains the source", async () => {
    const secret = "example-secret-value";
    const sourcePath = path.join(legacyRoot, "service-api-key");
    await writeFile(sourcePath, secret, { mode: 0o600 });

    const first = await importLegacyUserPromptCredentials({
      service,
      context: operator,
      root: legacyRoot,
    });
    expect(first.records).toEqual([
      expect.objectContaining({ name: "service-api-key", status: "imported" }),
    ]);
    expect(JSON.stringify(first)).not.toContain(secret);

    const item = await service.findImportedItem(operator, "user-prompt:service-api-key");
    expect(item).toBeDefined();
    expect(item?.metadata).toMatchObject({
      exposure: "legacy-exposed",
      aliases: expect.arrayContaining(["service-api-key"]),
    });
    const grants = await service.listItemGrants(operator, item!.id);
    expect(grants).toEqual([
      expect.objectContaining({
        principalType: "trusted-agents",
        actions: ["discover"],
      }),
    ]);

    const second = await importLegacyUserPromptCredentials({
      service,
      context: operator,
      root: legacyRoot,
    });
    expect(second.records).toEqual([
      expect.objectContaining({ name: "service-api-key", status: "already-imported" }),
    ]);
    expect(item!.currentVersion).toBe(1);

    await expect(readFile(sourcePath, "utf8")).resolves.toBe(secret);

    const matchingItems = await service.findItemsWithMaterial(operator, Buffer.from(secret));
    expect(matchingItems).toEqual([expect.objectContaining({ id: item!.id })]);
  });

  it("keeps newly saved names separate across projects and gives each creator ownership", async () => {
    const first = await saveUserPromptVaultCredential(
      {
        name: "shared-api-key",
        value: "project-a-value",
        agentId: "agent-a",
        projectId: "project-a",
      },
      { service, context: { ...operator, projectId: "project-a" } },
    );
    const second = await saveUserPromptVaultCredential(
      {
        name: "shared-api-key",
        value: "project-b-value",
        agentId: "agent-b",
        projectId: "project-b",
      },
      { service, context: { ...operator, projectId: "project-b" } },
    );

    expect(first.ref.id).not.toBe(second.ref.id);
    expect(userPromptVaultSourceId("shared-api-key", "project-a")).not.toBe(
      userPromptVaultSourceId("shared-api-key", "project-b"),
    );
    await expect(
      service.findImportedItem(operator, userPromptVaultSourceId("shared-api-key", "project-a")),
    ).resolves.toMatchObject({ id: first.ref.id, projectId: "project-a" });
    await expect(service.listItemGrants(operator, first.ref.id)).resolves.toEqual([
      expect.objectContaining({
        principalType: "agent",
        principalId: "agent-a",
        projectId: "project-a",
        actions: expect.arrayContaining(["discover", "use", "manage", "share", "delete"]),
      }),
    ]);
  });

  it("stores command-generated material under a stable agent-and-project reference", async () => {
    const first = await saveAgentImportedVaultCredential(
      {
        name: "hue-app-key",
        value: "synthetic-generated-value-1", // secret-scan-ok: synthetic test value
        agentId: "agent-a",
        projectId: "project-a",
        kind: "api-key",
        aliases: ["HUE_APPLICATION_KEY"],
      },
      { service },
    );
    const second = await saveAgentImportedVaultCredential(
      {
        name: "hue-app-key",
        value: "synthetic-generated-value-2", // secret-scan-ok: synthetic test value
        agentId: "agent-a",
        projectId: "project-a",
        kind: "api-key",
      },
      { service },
    );

    expect(second.ref.id).toBe(first.ref.id);
    expect(second.item.currentVersion).toBe(2);
    await expect(
      service.findImportedItem(
        operator,
        agentImportedVaultSourceId("hue-app-key", "agent-a", "project-a"),
      ),
    ).resolves.toMatchObject({
      id: first.ref.id,
      projectId: "project-a",
      metadata: {
        kind: "api-key",
        tags: expect.arrayContaining(["agent-import"]),
        aliases: expect.arrayContaining(["hue-app-key", "HUE_APPLICATION_KEY"]),
        provenance: expect.objectContaining({ sourceType: "agent-import" }),
      },
    });
    await expect(service.listItemGrants(operator, first.ref.id)).resolves.toEqual([
      expect.objectContaining({
        principalType: "agent",
        principalId: "agent-a",
        projectId: "project-a",
        actions: expect.arrayContaining(["discover", "use", "manage", "share", "delete"]),
      }),
    ]);
    await expect(
      service.findItemsWithMaterial(operator, Buffer.from("synthetic-generated-value-2")),
    ).resolves.toEqual([expect.objectContaining({ id: first.ref.id })]);
  });

  it("does not replace an item whose imported source is owned by another agent", async () => {
    const sourceId = agentImportedVaultSourceId("generated-key", "agent-a", "project-a");
    await service.createItem(
      { ...operator, projectId: "project-a" },
      {
        metadata: {
          kind: "api-key",
          exposure: "secure-only",
          title: "Conflicting item",
          tags: ["agent-import"],
          aliases: ["generated-key"],
          provenance: { sourceType: "agent-import", sourceId },
        },
        material: Buffer.from("synthetic-conflicting-value"), // secret-scan-ok: synthetic test value
        creator: { principalType: "agent", principalId: "agent-b", projectId: "project-a" },
        initialAccess: "creator",
      },
    );

    await expect(
      saveAgentImportedVaultCredential(
        {
          name: "generated-key",
          value: "synthetic-replacement-value", // secret-scan-ok: synthetic test value
          agentId: "agent-a",
          projectId: "project-a",
        },
        { service },
      ),
    ).rejects.toThrow(/is owned by agent .+ in project project-a/u);
  });

  it("recovers a lone atomic-write temp file but requires review for case collisions", async () => {
    await writeFile(path.join(legacyRoot, "recover-me.tmp"), "recoverable", { mode: 0o600 });
    await writeFile(path.join(legacyRoot, "Collision"), "first", { mode: 0o600 });
    await writeFile(path.join(legacyRoot, "collision.tmp"), "second", { mode: 0o600 });

    const scan = await scanLegacyUserPromptCredentials({ root: legacyRoot });
    expect(scan.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "recover-me", artifact: "temporary", status: "ready" }),
        expect.objectContaining({
          name: "Collision",
          status: "review-required",
          reason: "name-collision",
        }),
        expect.objectContaining({
          name: "collision",
          artifact: "temporary",
          status: "review-required",
          reason: "name-collision",
        }),
      ]),
    );

    const imported = await importLegacyUserPromptCredentials({
      service,
      context: operator,
      root: legacyRoot,
    });
    expect(imported.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "recover-me", artifact: "temporary", status: "imported" }),
        expect.objectContaining({ name: "Collision", status: "review-required" }),
        expect.objectContaining({
          name: "collision",
          artifact: "temporary",
          status: "review-required",
        }),
      ]),
    );
  });

  it("keeps the durable migration claim id that oc_vault_manage reads", () => {
    // chunk 18 pin: `oc_vault_manage` asks `isVaultMigrationComplete` for this
    // exact string, and the claim is durable, so renaming it would re-run a
    // completed migration on every install.
    expect(AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID).toBe("legacy-user-prompt-bridge-v2");
  });
});
