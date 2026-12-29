// The vault half of a full backup (instance-vault.ts, VaultStore.importItem):
// items leave one vault and land in another under their source ids,
// re-encrypted under the target's own key, with their grants, so a restored
// `vault:{id}` reference resolves; platform-managed credentials neither leave
// nor land.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  foldEndpointCredentialId,
  initialiseFoldEndpointCredentials,
  resetFoldEndpointCredentialsForTests,
  resolveDefaultFoldEndpointCredential,
} from "../knowledge/fold-endpoint-credentials.js";
import {
  readFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
} from "../knowledge/fold-source-credentials.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { MANAGED_INFRASTRUCTURE_SOURCE_TYPE } from "../vault/managed-items.js";
import {
  closeVaultRuntimeForTests,
  createVaultSecretRefResolver,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../vault/runtime.js";
import { VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import type { VaultAuthorizationContext, VaultItemMetadata } from "../vault/types.js";
import { buildFinishChecklist } from "./import-background.js";
import {
  exportVaultItems,
  importVaultItems,
  listOmittedVaultItems,
  packVaultForBackup,
  readVaultItemsJsonl,
} from "./instance-vault.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "seed",
};

const inProject: VaultAuthorizationContext = { ...operator, projectId: "project-a" };

const keyProvider = (keyId: string, fill: number) =>
  new StaticVaultKeyProvider({ activeKeyId: keyId, keys: { [keyId]: Buffer.alloc(32, fill) }, protection: "memory" });

const metadata = (title: string, extra: Partial<VaultItemMetadata> = {}): VaultItemMetadata => ({
  kind: "api-key",
  title,
  tags: [],
  aliases: [],
  ...extra,
});

const managedMetadata = (title: string): VaultItemMetadata =>
  metadata(title, {
    tags: ["managed", "infrastructure"],
    provenance: { sourceType: MANAGED_INFRASTRUCTURE_SOURCE_TYPE, sourceId: "managed-infrastructure-env:GROQ_API_KEY" },
  });

const integration = (principalId: string): VaultAuthorizationContext => ({
  principalType: "integration",
  principalId,
  consumer: principalId,
  purpose: "model request",
});

describe("vault items through a full backup", () => {
  let root: string;
  let sourceStore: VaultStore;
  let source: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "backup-vault-"));
    sourceStore = new VaultStore({ dbPath: path.join(root, "source.db"), keyProvider: keyProvider("source-key", 7) });
    source = new VaultService({ store: sourceStore });
    await source.initialize();
    // The target is the process's vault runtime, so the native resolver reads it.
    setVaultRuntimeOptionsForTests({ dbPath: path.join(root, "target.db"), keyProvider: keyProvider("target-key", 9) });
  });

  afterEach(() => {
    sourceStore.close();
    closeVaultRuntimeForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function seedSource() {
    const openai = await source.createItem(inProject, {
      metadata: metadata("OpenAI key"),
      material: Buffer.from("openai-material-canary-1"), // secret-scan-ok: test canary
    });
    await source.grantItem(inProject, {
      itemId: openai.id,
      principalType: "integration",
      principalId: "provider:openai",
      actions: ["use"],
    });
    const disabled = await source.createItem(operator, {
      metadata: metadata("Retired key"),
      material: Buffer.from("retired-canary-2"), // secret-scan-ok: test canary
      accessMode: "operator-managed",
    });
    await source.setItemEnabled(operator, disabled.id, false);
    const agentOwned = await source.createItem(inProject, {
      metadata: metadata("Agent's deploy token", { kind: "secret-text" }),
      material: Buffer.from("agent-canary-3"), // secret-scan-ok: test canary
      creator: { principalType: "agent", principalId: "builder", projectId: "project-a" },
    });
    const managed = await source.createItem(operator, {
      metadata: managedMetadata("Player One Provider voice key"),
      material: Buffer.from("source-platform-key"), // secret-scan-ok: test canary
      accessMode: "operator-managed",
      initialAccess: "none",
    });
    return { openai, disabled, agentOwned, managed };
  }

  it("keeps ids, re-encrypts under the target's key, carries grants, status and creator, and resolves a restored reference", async () => {
    const seeded = await seedSource();
    const exported = await exportVaultItems({ includeSecrets: true, encrypted: true, service: source });
    expect(exported.archivePath).toBe("instance/vault/items.jsonl");
    expect(exported.itemCount).toBe(3);
    const items = readVaultItemsJsonl(exported.data);
    expect(items.map((item) => item.id).toSorted()).toEqual(
      [seeded.openai.id, seeded.disabled.id, seeded.agentOwned.id].toSorted(),
    );

    const target = await getVaultService();
    const summary = await importVaultItems(items, { service: target });
    expect(summary).toMatchObject({ imported: 3, skipped: 0 });

    // A restored `vault:{id}` reference resolves, through the carried grant.
    const resolve = createVaultSecretRefResolver(integration("provider:openai"));
    await expect(resolve({ source: "vault", provider: "player-one", id: seeded.openai.id })).resolves.toBe(
      "openai-material-canary-1",
    );
    // And only through a carried grant.
    await expect(
      createVaultSecretRefResolver(integration("provider:other"))({
        source: "vault",
        provider: "player-one",
        id: seeded.openai.id,
      }),
    ).rejects.toThrow();

    const restored = new Map((await target.listItems(operator)).map((item) => [item.id, item]));
    expect(restored.get(seeded.disabled.id)?.status).toBe("disabled");
    expect(restored.get(seeded.disabled.id)?.accessMode).toBe("operator-managed");
    expect(restored.get(seeded.openai.id)?.projectId).toBe("project-a");
    expect(restored.get(seeded.agentOwned.id)?.creator).toEqual({
      principalType: "agent",
      principalId: "builder",
      projectId: "project-a",
    });
    const agentGrants = await target.listItemGrants(operator, seeded.agentOwned.id);
    expect(agentGrants.some((grant) => grant.principalType === "agent" && grant.principalId === "builder")).toBe(true);

    // Encrypted under the target's own key: every restored row names it, and
    // no ciphertext was copied across.
    const sqlite = requireNodeSqlite();
    const read = (file: string) => {
      const db = new sqlite.DatabaseSync(path.join(root, file), { readOnly: true });
      try {
        return db.prepare("SELECT item_id, key_id, ciphertext FROM vault_versions").all() as Array<{
          item_id: string;
          key_id: string;
          ciphertext: Uint8Array;
        }>;
      } finally {
        db.close();
      }
    };
    const targetRows = read("target.db").filter((row) => restored.has(row.item_id));
    const sourceRows = new Map(read("source.db").map((row) => [row.item_id, row]));
    expect(targetRows).toHaveLength(3);
    for (const row of targetRows) {
      expect(row.key_id).toBe("target-key");
      expect(Buffer.from(row.ciphertext).equals(Buffer.from(sourceRows.get(row.item_id)!.ciphertext))).toBe(false);
    }
  });

  it("leaves platform-managed credentials alone on both sides", async () => {
    const seeded = await seedSource();
    const target = await getVaultService();
    const targetManaged = await target.createItem(operator, {
      metadata: managedMetadata("Player One Provider voice key"),
      material: Buffer.from("target-platform-key"), // secret-scan-ok: test canary
      accessMode: "operator-managed",
      initialAccess: "none",
    });

    const exported = await exportVaultItems({ includeSecrets: true, encrypted: true, service: source });
    const items = readVaultItemsJsonl(exported.data);
    expect(items.some((item) => item.id === seeded.managed.id)).toBe(false);
    expect(exported.data.includes(Buffer.from("source-platform-key"))).toBe(false);

    // Even a crafted line naming a managed credential is refused by the owner.
    const crafted = { ...items[0], id: targetManaged.id, metadata: managedMetadata("Player One Provider voice key") };
    const summary = await importVaultItems([...items, crafted], { service: target });
    expect(summary.imported).toBe(3);
    expect(summary.skippedItems).toEqual([
      { id: targetManaged.id, title: "Player One Provider voice key", reason: "managed" },
    ]);

    const after = (await target.listItems(operator)).find((item) => item.id === targetManaged.id);
    expect(after?.materialFingerprint).toBe(targetManaged.materialFingerprint);
    expect(after?.currentVersion).toBe(1);
    expect((await target.listItems(operator)).some((item) => item.id === seeded.managed.id)).toBe(false);
  });

  it("never overwrites an id the target already holds, so a second restore changes nothing", async () => {
    await seedSource();
    const items = readVaultItemsJsonl(
      (await exportVaultItems({ includeSecrets: true, encrypted: true, service: source })).data,
    );
    const target = await getVaultService();
    expect((await importVaultItems(items, { service: target })).imported).toBe(3);
    const before = await target.listItems(operator);

    const again = await importVaultItems(
      items.map((item) => ({ ...item, materialBase64: Buffer.from("changed").toString("base64") })),
      { service: target },
    );
    expect(again).toMatchObject({ imported: 0, skipped: 3 });
    expect(again.skippedItems.every((skipped) => skipped.reason === "exists")).toBe(true);
    const after = await target.listItems(operator);
    expect(after.map((item) => [item.id, item.materialFingerprint, item.currentVersion])).toEqual(
      before.map((item) => [item.id, item.materialFingerprint, item.currentVersion]),
    );
  });

  it("refuses to export material into an archive that is not encrypted", async () => {
    await seedSource();
    await expect(exportVaultItems({ includeSecrets: true, encrypted: false, service: source })).rejects.toThrow(
      "vault_export_requires_encryption",
    );
    await expect(exportVaultItems({ includeSecrets: false, encrypted: true, service: source })).rejects.toThrow(
      "vault_export_requires_encryption",
    );
  });

  it("lists what an unticked backup leaves out by title and kind, without material", async () => {
    const seeded = await seedSource();
    const omitted = await listOmittedVaultItems({ service: source });
    expect(omitted.toSorted((a, b) => a.title.localeCompare(b.title))).toEqual([
      { id: seeded.agentOwned.id, title: "Agent's deploy token", kind: "secret-text" },
      { id: seeded.openai.id, title: "OpenAI key", kind: "api-key" },
      { id: seeded.disabled.id, title: "Retired key", kind: "api-key" },
    ]);
    expect(JSON.stringify(omitted)).not.toMatch(/canary/);
  });

  it("audits every item that leaves and lands in the vault's own log", async () => {
    await seedSource();
    const items = readVaultItemsJsonl(
      (await exportVaultItems({ includeSecrets: true, encrypted: true, service: source })).data,
    );
    const exportAudit = (await source.listAudit(operator, 500)).filter((entry) => entry.action === "backup_export");
    expect(exportAudit.map((entry) => entry.itemId ?? "").toSorted()).toEqual(items.map((item) => item.id).toSorted());
    const target = await getVaultService();
    await importVaultItems(items, { service: target });
    const importAudit = (await target.listAudit(operator, 500)).filter((entry) => entry.action === "backup_import");
    expect(importAudit).toHaveLength(3);
    expect(importAudit.every((entry) => entry.outcome === "allowed")).toBe(true);
  });

  it("packs for the instance bundle: ticked into the part and zeroed, unticked as a checklist", async () => {
    const seeded = await seedSource();
    const appended: Array<{ path: string; copy: Buffer; original: Buffer }> = [];
    const ticked = await packVaultForBackup({
      includeSecrets: true,
      encrypted: true,
      service: source,
      append: async (archivePath, data) => {
        appended.push({ path: archivePath, copy: Buffer.from(data), original: data });
      },
    });
    expect(ticked.omittedVaultItems).toEqual([]);
    expect(ticked.vault).toMatchObject({ archivePath: "instance/vault/items.jsonl", itemCount: 3 });
    expect(appended).toHaveLength(1);
    expect(readVaultItemsJsonl(appended[0].copy).map((item) => item.id)).toContain(seeded.openai.id);
    // The buffer handed to the writer is zeroed once the entry is consumed.
    expect(appended[0].original.every((byte) => byte === 0)).toBe(true);

    const append = vi.fn(async () => undefined);
    const unticked = await packVaultForBackup({ includeSecrets: false, encrypted: false, service: source, append });
    expect(unticked.vault).toBeNull();
    expect(unticked.omittedVaultItems).toHaveLength(3);
    expect(append).not.toHaveBeenCalled();

    await expect(
      packVaultForBackup({ includeSecrets: true, encrypted: false, service: source, append }),
    ).rejects.toThrow("vault_export_requires_encryption");
  });

  it("reads items.jsonl strictly and never echoes a line", () => {
    const secretLine = '{"id":"x","materialBase64":"c2VjcmV0"}'; // secret-scan-ok: test data
    expect(() => readVaultItemsJsonl(Buffer.from(`${secretLine}\n`))).toThrow(
      "invalid_vault_export: line 1 is not a vault item",
    );
    expect(() => readVaultItemsJsonl(Buffer.from("not json\n"))).toThrow("line 1 is not JSON");
    expect(readVaultItemsJsonl(Buffer.from("\n"))).toEqual([]);
  });
});

describe("target's own Fold environment key during full restore", () => {
  const ENV_KEYS = [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_VAULT_INSTALLATION_PROFILE",
    "FOLD_URL",
    "FOLD_TOKEN",
    "FOLD_ENDPOINTS",
  ] as const;

  let root: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "backup-vault-fold-"));
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
  });

  afterEach(() => {
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function activateInstall(name: string, foldUrl: string, foldToken: string, keyFill: number) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const configPath = path.join(dir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf8");
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    process.env.FOLD_URL = foldUrl;
    process.env.FOLD_TOKEN = foldToken;
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(dir, "vault.db"),
      keyProvider: keyProvider(`${name}-key`, keyFill),
    });
  }

  it("keeps the target's own Fold key on same-address Docker restore without duplicating the source's", async () => {
    const dockerUrl = "http://fold:3030";
    const processId = foldEndpointCredentialId({ url: dockerUrl, source: "process-env", sourceName: "FOLD_TOKEN" });

    // Source Docker install boots and migrates its own Fold key plus an operator secret.
    activateInstall("source-docker", dockerUrl, "fold_11111111_source_docker_key", 11); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const sourceService = await getVaultService();
    const operatorKey = await sourceService.createItem(operator, {
      metadata: metadata("Operator API key"),
      material: Buffer.from("operator-secret-canary"), // secret-scan-ok: test canary
    });
    const exported = await exportVaultItems({ includeSecrets: true, encrypted: true, service: sourceService });
    const archivedItems = readVaultItemsJsonl(exported.data);
    // Export still carries Fold keys; only restore protects this install's own Fold key.
    expect(archivedItems).toHaveLength(2);
    const sourceFoldItem = archivedItems.find((item) => item.id !== operatorKey.id)!;
    expect(sourceFoldItem).toBeDefined();

    // Target Docker install boots and migrates its own Fold key for the same URL.
    activateInstall("target-docker", dockerUrl, "fold_22222222_target_docker_key", 12); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const targetService = await getVaultService();
    const targetBefore = await targetService.listItems(operator);
    expect(targetBefore).toHaveLength(1);
    const targetFoldId = targetBefore[0].id;
    expect(targetFoldId).not.toBe(sourceFoldItem.id);

    const summary = await importVaultItems(archivedItems, { service: targetService });
    expect(summary).toEqual({
      imported: 1,
      skipped: 1,
      skippedItems: [{ id: sourceFoldItem.id, title: sourceFoldItem.metadata.title, reason: "managed" }],
    });

    const targetAfter = await targetService.listItems(operator);
    expect(targetAfter.map((item) => item.id).toSorted()).toEqual([operatorKey.id, targetFoldId].toSorted());
    expect(targetAfter.some((item) => item.id === sourceFoldItem.id)).toBe(false);

    // Simulate restart: boot migration is already complete, then first Fold use resolves the target's own key.
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    expect(await initialiseFoldEndpointCredentials()).toMatchObject({ imported: 0, rotated: 0 });
    await expect(readFoldSourceCredential(processId)).resolves.toBe("fold_22222222_target_docker_key");
    await expect(resolveDefaultFoldEndpointCredential()).resolves.toMatchObject({
      url: dockerUrl,
      credentialId: processId,
      token: "fold_22222222_target_docker_key", // secret-scan-ok: test canary
    });
  });

  it("stops a disabled source Fold key from breaking a hosted target before first use", async () => {
    const hostedUrl = "http://localhost:3030";
    const processId = foldEndpointCredentialId({ url: hostedUrl, source: "process-env", sourceName: "FOLD_TOKEN" });

    // Source hosted install has a disabled Fold item under the same loopback URL.
    activateInstall("source-hosted", hostedUrl, "fold_33333333_source_hosted_key", 21); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const sourceService = await getVaultService();
    const [sourceFold] = await sourceService.listItems(operator);
    await sourceService.setItemEnabled(operator, sourceFold.id, false);
    const exported = await exportVaultItems({ includeSecrets: true, encrypted: true, service: sourceService });
    const archivedItems = readVaultItemsJsonl(exported.data);

    // Target hosted install restores before its own boot migration has written an item yet.
    activateInstall("target-hosted", hostedUrl, "fold_44444444_target_hosted_key", 22); // secret-scan-ok: test canary
    const targetService = await getVaultService();
    const summary = await importVaultItems(archivedItems, { service: targetService });
    expect(summary).toEqual({
      imported: 0,
      skipped: 1,
      skippedItems: [{ id: sourceFold.id, title: sourceFold.metadata.title, reason: "managed" }],
    });
    expect(await targetService.listItems(operator)).toEqual([]);

    // After restart, first Fold use creates and resolves the target's own key without failing verification.
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    await expect(resolveDefaultFoldEndpointCredential()).resolves.toMatchObject({
      url: hostedUrl,
      credentialId: processId,
      token: "fold_44444444_target_hosted_key", // secret-scan-ok: test canary
    });
  });

  it("keeps the target's own Fold key when source and target use different Fold addresses", async () => {
    const sourceUrl = "http://fold:3030";
    const targetUrl = "http://localhost:3030";
    const targetProcessId = foldEndpointCredentialId({
      url: targetUrl,
      source: "process-env",
      sourceName: "FOLD_TOKEN",
    });

    activateInstall("source-other", sourceUrl, "fold_55555555_source_other_key", 31); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const sourceService = await getVaultService();
    const exported = await exportVaultItems({ includeSecrets: true, encrypted: true, service: sourceService });
    const archivedItems = readVaultItemsJsonl(exported.data);

    activateInstall("target-other", targetUrl, "fold_66666666_target_other_key", 32); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const targetService = await getVaultService();
    const summary = await importVaultItems(archivedItems, { service: targetService });
    // Different Fold URL does not collide with target's own key, so other Fold keys are preserved.
    expect(summary).toMatchObject({ imported: 1, skipped: 0 });

    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    await expect(resolveDefaultFoldEndpointCredential()).resolves.toMatchObject({
      url: targetUrl,
      credentialId: targetProcessId,
      token: "fold_66666666_target_other_key", // secret-scan-ok: test canary
    });
  });

  it("imports a Fold item carrying a second provenance source instead of skipping it as managed", async () => {
    const dockerUrl = "http://fold:3030";
    const processId = foldEndpointCredentialId({ url: dockerUrl, source: "process-env", sourceName: "FOLD_TOKEN" });
    const ownSourceId = `fold-source:${processId}`;

    activateInstall("source-dual", dockerUrl, "fold_77777777_source_dual_key", 41); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const sourceService = await getVaultService();
    const exported = await exportVaultItems({ includeSecrets: true, encrypted: true, service: sourceService });
    const [baseFoldItem] = readVaultItemsJsonl(exported.data);
    expect(baseFoldItem).toBeDefined();

    // Item has both this install's fold-source provenance AND a config source (e.g. fold.token set in config too).
    const dualSourceFoldFirst = {
      ...baseFoldItem,
      id: "vault-dual-fold-first",
      metadata: {
        ...baseFoldItem.metadata,
        provenance: {
          ...baseFoldItem.metadata.provenance!,
          sources: [
            { sourceType: "fold-source", sourceId: ownSourceId, sourceName: processId },
            { sourceType: "config", sourceId: "config:fold.token", sourceName: "fold.token" },
          ],
        },
      },
    };
    const dualSourceConfigFirst = {
      ...baseFoldItem,
      id: "vault-dual-config-first",
      metadata: {
        ...baseFoldItem.metadata,
        provenance: {
          sourceType: "config",
          sourceId: "config:fold.token",
          sourceName: "fold.token",
          provider: "fold",
          sources: [
            { sourceType: "config", sourceId: "config:fold.token", sourceName: "fold.token" },
            { sourceType: "fold-source", sourceId: ownSourceId, sourceName: processId },
          ],
        },
      },
    };

    activateInstall("target-dual", dockerUrl, "fold_88888888_target_dual_key", 42); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);
    const targetService = await getVaultService();
    const [targetFold] = await targetService.listItems(operator);

    const summary = await importVaultItems([dualSourceFoldFirst, dualSourceConfigFirst], { service: targetService });
    expect(summary).toEqual({ imported: 2, skipped: 0, skippedItems: [] });

    const targetAfter = await targetService.listItems(operator);
    expect(targetAfter.map((item) => item.id).toSorted()).toEqual(
      [targetFold.id, "vault-dual-config-first", "vault-dual-fold-first"].toSorted(),
    );
  });
});

describe("own Fold endpoint key on backups without secrets", () => {
  const ENV_KEYS = [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_VAULT_INSTALLATION_PROFILE",
    "FOLD_URL",
    "FOLD_TOKEN",
    "FOLD_ENDPOINTS",
  ] as const;

  let root: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "backup-vault-own-fold-"));
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
  });

  afterEach(() => {
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function activateInstall(name: string, foldUrl: string, foldToken: string, keyFill: number) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const configPath = path.join(dir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf8");
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    process.env.FOLD_URL = foldUrl;
    process.env.FOLD_TOKEN = foldToken;
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(dir, "vault.db"),
      keyProvider: keyProvider(`${name}-key`, keyFill),
    });
  }

  it("omits this install's own Fold env key from unticked backups and the finish checklist", async () => {
    const dockerUrl = "http://fold:3030/";
    activateInstall("source-docker", dockerUrl, "fold_11111111_source_docker_key", 11); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);

    const service = await getVaultService();
    const openai = await service.createItem(operator, {
      metadata: metadata("OpenAI key"),
      material: Buffer.from("openai-secret-canary"), // secret-scan-ok: test canary
    });

    const append = vi.fn(async () => undefined);
    const unticked = await packVaultForBackup({
      includeSecrets: false,
      encrypted: false,
      service,
      append,
    });
    expect(unticked.vault).toBeNull();
    expect(unticked.omittedVaultItems).toEqual([{ id: openai.id, title: "OpenAI key", kind: "api-key" }]);

    const checklist = buildFinishChecklist({
      importId: "import-no-secrets",
      held: [],
      includesSecrets: false,
      omitted: { vaultItems: unticked.omittedVaultItems, secretStores: [] },
    });
    expect(checklist.filter((item) => item.kind === "reenterVaultItem").map((item) => item.label)).toEqual([
      'Re-enter "OpenAI key" in the vault',
    ]);
  });

  it("keeps other Fold credentials, dual-source items, spoofed titles, and fails closed when env is unset", async () => {
    const dockerUrl = "http://fold:3030";
    const ownId = foldEndpointCredentialId({ url: dockerUrl, source: "process-env", sourceName: "FOLD_TOKEN" });
    const otherId = foldEndpointCredentialId({
      url: "http://other-fold:3030",
      source: "process-env",
      sourceName: "OTHER_FOLD_TOKEN",
    });
    const configId = foldEndpointCredentialId({ url: dockerUrl, source: "config", sourceName: "fold.token" });

    activateInstall("source-extra", dockerUrl, "fold_22222222_source_key", 12); // secret-scan-ok: test canary
    expect((await initialiseFoldEndpointCredentials()).imported).toBe(1);

    const service = await getVaultService();
    const otherFold = await service.createItem(operator, {
      metadata: metadata(`Fold source ${otherId}`, {
        provenance: {
          sourceType: "fold-source",
          sourceId: `fold-source:${otherId}`,
          sourceName: otherId,
          provider: "fold",
        },
      }),
      material: Buffer.from("other-fold-secret"), // secret-scan-ok: test canary
    });
    const configFold = await service.createItem(operator, {
      metadata: metadata(`Fold source ${configId}`, {
        provenance: {
          sourceType: "fold-source",
          sourceId: `fold-source:${configId}`,
          sourceName: configId,
          provider: "fold",
        },
      }),
      material: Buffer.from("config-fold-secret"), // secret-scan-ok: test canary
    });
    const dualSource = await service.createItem(operator, {
      metadata: metadata(`Fold source ${ownId} (dual)`, {
        provenance: {
          sourceType: "fold-source",
          sourceId: `fold-source:${ownId}`,
          sourceName: ownId,
          provider: "fold",
          sources: [
            { sourceType: "fold-source", sourceId: `fold-source:${ownId}`, sourceName: ownId },
            { sourceType: "config", sourceId: "config:fold.token", sourceName: "fold.token" },
          ],
        },
      }),
      material: Buffer.from("dual-fold-secret"), // secret-scan-ok: test canary
    });
    const spoofedTitle = await service.createItem(operator, {
      metadata: metadata(`Fold source ${ownId}`),
      material: Buffer.from("manual-secret"), // secret-scan-ok: test canary
    });

    const omittedWithEnv = await listOmittedVaultItems({ service });
    expect(omittedWithEnv.map((item) => item.id).toSorted()).toEqual(
      [otherFold.id, configFold.id, dualSource.id, spoofedTitle.id].toSorted(),
    );

    // Fail closed when FOLD_TOKEN is unset: nothing is omitted as this install's own key.
    delete process.env.FOLD_TOKEN;
    const omittedWithoutEnv = await listOmittedVaultItems({ service });
    expect(omittedWithoutEnv).toHaveLength(5);
  });
});
