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
