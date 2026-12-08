import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateRouterManagementKeyVaultItem } from "../gateway/router-panel/vault-key.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { deleteOperatorSecret, generateOperatorSecret, isOperatorSecretOwnedBy } from "./operator-secrets.js";
import { listRegisteredVaultItemReferences, registerVaultItemReferenceSource } from "./references.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

// Operator-held secrets an operator extension makes and removes (T-992c9b4b8aec), against a real Vault: owned by the
// operator with no agent, project or integration grant; the value handed back once and nowhere else; removed only by
// the extension that made it, and never while still in use.

const KNOWN_VALUE = "0123456789abcdef".repeat(3); // secret-scan-ok: test fake, 48 hex
const reviewer: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test",
  operator: true,
  consumer: "operator-secrets-test",
  purpose: "inspect the test vault",
};

describe("operator extension secrets", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let unregister: (() => void) | undefined;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-operator-secrets-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "op-key",
        keys: { "op-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    // As the gateway's Vault does (`vault/runtime.ts`): registered reference sources decide what is in use.
    service = new VaultService({ store, referenceResolver: listRegisteredVaultItemReferences });
    await service.initialize();
  });

  afterEach(() => {
    unregister?.();
    unregister = undefined;
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("makes an operator-held item with no grant, gives its value once, and keeps only the ref", async () => {
    const written: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    }
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(" "));
      });
    }

    const made = await generateOperatorSecret(
      "player-one-cloud",
      { name: "cliproxy-management-key", sourceId: "cliproxy-management-key" },
      { service, generate: () => KNOWN_VALUE },
    );
    expect(made).toMatchObject({ ok: true, created: true, value: KNOWN_VALUE });
    if (!made.ok || !made.created) {
      throw new Error("not created");
    }
    expect(made.ref).toEqual({ source: "vault", provider: "player-one", id: expect.any(String) });

    const item = (await service.listItems(reviewer)).find((candidate) => candidate.id === made.ref.id);
    expect(item?.metadata).toMatchObject({
      kind: "secret-text",
      title: "cliproxy-management-key",
      provenance: {
        sourceType: "operator-extension",
        sourceId: "operator-extension:player-one-cloud:cliproxy-management-key",
      },
    });
    expect(item?.projectId).toBeUndefined();
    // No agent, project or integration holds it.
    expect(await service.listItemGrants(reviewer, made.ref.id)).toEqual([]);

    // A second call gives the ref alone: the value is never given again.
    const again = await generateOperatorSecret(
      "player-one-cloud",
      { name: "cliproxy-management-key", sourceId: "cliproxy-management-key" },
      { service, generate: () => "should-not-be-used" },
    );
    expect(again).toEqual({ ok: true, created: false, ref: made.ref });

    // The value is in the one result only: not in any log line, the item's metadata, the audit, or the second answer.
    const audit = await service.listAudit(reviewer, 500);
    for (const text of [written.join("\n"), JSON.stringify(item), JSON.stringify(audit), JSON.stringify(again)]) {
      expect(text).not.toContain(KNOWN_VALUE);
    }
  });

  it("is accepted as a router management key by the operator's own link check", async () => {
    const made = await generateOperatorSecret(
      "player-one-cloud",
      { name: "cliproxy-management-key", sourceId: "cliproxy-management-key" },
      { service, generate: () => KNOWN_VALUE },
    );
    if (!made.ok) {
      throw new Error("not made");
    }
    const checked = await validateRouterManagementKeyVaultItem(
      made.ref.id,
      { getService: async () => service },
      {
        mode: "operator-link",
      },
    );
    expect(checked).toMatchObject({ ok: true, item: { id: made.ref.id } });
    expect(JSON.stringify(checked)).not.toContain(KNOWN_VALUE);
  });

  it("deletes only its own item, refuses while in use, and is idempotent", async () => {
    const made = await generateOperatorSecret(
      "player-one-cloud",
      { name: "cliproxy-client-key", sourceId: "cliproxy-client-key" },
      { service, generate: () => KNOWN_VALUE },
    );
    if (!made.ok) {
      throw new Error("not made");
    }
    // Another extension's item, and an item the operator typed, are not this extension's to delete.
    const other = await generateOperatorSecret(
      "another-extension",
      { name: "its-key", sourceId: "cliproxy-client-key" },
      { service, generate: () => "f".repeat(48) },
    );
    if (!other.ok) {
      throw new Error("not made");
    }
    expect(other.ref.id).not.toBe(made.ref.id);
    expect(await deleteOperatorSecret("player-one-cloud", other.ref, { service })).toMatchObject({
      ok: false,
      code: "not_owner",
    });

    // Linked somewhere (as a router's management key would be): refused, kept.
    unregister = registerVaultItemReferenceSource({
      id: "operator-secrets-test",
      listReferences: (item) =>
        item.id === made.ref.id
          ? [{ referenceId: "r1", kind: "integration-link", source: "providers", location: "cliproxy" }]
          : [],
    });
    expect(await deleteOperatorSecret("player-one-cloud", made.ref, { service })).toMatchObject({
      ok: false,
      code: "in_use",
    });
    unregister();
    unregister = undefined;

    expect(await deleteOperatorSecret("player-one-cloud", made.ref, { service })).toEqual({ ok: true, removed: true });
    expect(await deleteOperatorSecret("player-one-cloud", made.ref.id, { service })).toEqual({
      ok: true,
      removed: false,
    });
    expect((await service.listItems(reviewer)).map((item) => item.id)).toEqual([other.ref.id]);
  });

  it("tells whether an item is one this extension made (the router disconnect's ownership rule)", async () => {
    const made = await generateOperatorSecret(
      "player-one-cloud",
      { name: "cliproxy-management-key", sourceId: "cliproxy-management-key" },
      { service, generate: () => KNOWN_VALUE },
    );
    if (!made.ok) {
      throw new Error("not made");
    }
    const typed = await service.createItem(reviewer, {
      metadata: {
        kind: "secret-text",
        title: "my own router key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "operator-ui", sourceId: "operator-ui:1" },
      },
      material: Buffer.from("f".repeat(48), "utf8"),
      initialAccess: "none",
    });
    expect(await isOperatorSecretOwnedBy("player-one-cloud", made.ref.id, { service })).toBe(true);
    expect(await isOperatorSecretOwnedBy("another-extension", made.ref.id, { service })).toBe(false);
    expect(await isOperatorSecretOwnedBy("player-one-cloud", typed.id, { service })).toBe(false);
    expect(await isOperatorSecretOwnedBy("player-one-cloud", "no-such-item", { service })).toBe(false);
    expect(await isOperatorSecretOwnedBy("player-one-cloud", "", { service })).toBe(false);
  });

  it("refuses bad input before the Vault is touched", async () => {
    const generate = vi.fn(() => KNOWN_VALUE);
    for (const params of [
      { name: "", sourceId: "x" },
      { name: "k", sourceId: "Has Spaces" },
      { name: "k", sourceId: "k", length: 8 },
      { name: "k", sourceId: "k", format: "printable" as never },
    ]) {
      expect(await generateOperatorSecret("player-one-cloud", params, { service, generate })).toMatchObject({
        ok: false,
        code: "invalid_params",
      });
    }
    expect(generate).not.toHaveBeenCalled();
    expect(await deleteOperatorSecret("player-one-cloud", "", { service })).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
  });
});
