/**
 * What the vault gives the tool-result mask (`agents/tool-result-mask/`): each
 * item's maskable values under its title, and a generation that moves on every
 * add, rotation and removal so the mask's cache knows when to rebuild. Runs on
 * a real store in a temp directory; fixture values are placeholders.
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-capture",
  purpose: "store user-supplied secret material",
  operator: true,
};

const stored = (label: string) => `sample-${label}-${"q7Lm".repeat(4)}`;

let root: string;
let store: VaultStore;
let service: VaultService;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "vault-maskable-"));
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-v1",
      keys: { "test-v1": Buffer.alloc(32, 11) },
      protection: "memory",
    }),
  });
  service = new VaultService({ store });
  await service.initialize();
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

describe("VaultService for the tool-result mask", () => {
  it("lists each item's maskable values under its title, and nothing for a certificate", async () => {
    await service.createItem(operator, {
      metadata: { kind: "api-key", title: "Stripe key", tags: [], aliases: [] },
      material: Buffer.from(stored("stripe")),
    });
    await service.createItem(operator, {
      metadata: { kind: "certificate", title: "Public cert", tags: [], aliases: [] },
      material: Buffer.from(stored("cert")),
    });
    expect(await service.listMaskableSecrets()).toEqual([{ name: "Stripe key", values: [stored("stripe")] }]);
  });

  it("moves its generation on add, rotation and removal, and not on a read", async () => {
    const start = service.generation;
    const item = await service.createItem(operator, {
      metadata: { kind: "api-key", title: "Stripe key", tags: [], aliases: [] },
      material: Buffer.from(stored("stripe")),
    });
    const afterCreate = service.generation;
    expect(afterCreate).toBeGreaterThan(start);

    await service.listMaskableSecrets();
    expect(service.generation).toBe(afterCreate);

    await service.replaceItem(operator, item.id, {
      metadata: { kind: "api-key", title: "Stripe key", tags: [], aliases: [] },
      material: Buffer.from(stored("rotated")),
    });
    const afterRotate = service.generation;
    expect(afterRotate).toBeGreaterThan(afterCreate);
    expect(await service.listMaskableSecrets()).toEqual([{ name: "Stripe key", values: [stored("rotated")] }]);

    await service.deleteItem(operator, item.id);
    expect(service.generation).toBeGreaterThan(afterRotate);
    expect(await service.listMaskableSecrets()).toEqual([]);
  });
});
