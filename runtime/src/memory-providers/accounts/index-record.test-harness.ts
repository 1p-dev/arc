/**
 * The real stores and a real vault for the tests of a connected memory's
 * index record (`index-record-write.ts`): 1p.db, orchestration.db and vault.db
 * in a scratch folder, so the project a key belongs to, who its grants let use
 * it and what a source's own grant opens are the vault's own answers, never a
 * stand-in's. Each test file stands in for the network itself.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { ensureContextSourceStoreReady } from "../../context-sources/service.js";
import {
  foldSourceIntegrationId,
  resetFoldSourceCredentialStoreForTests,
  withFoldSourceCredential,
} from "../../knowledge/fold-source-credentials.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { accountCredentialPrincipal } from "./open.js";

const OPERATOR: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "index-record-test",
  operator: true,
  consumer: "index-record-test",
  purpose: "test a connected memory's index record",
};

/** Opens fresh stores and a fresh vault before each test, and closes them after. */
export function useRealStoresAndVault(prefix: string): void {
  let scratch = "";
  let stateDir: string | undefined;
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    stateDir = process.env.PLAYER_ONE_STATE_DIR;
    // Where the Fold source credentials look for an older plaintext store: nothing there.
    process.env.PLAYER_ONE_STATE_DIR = scratch;
    resetFoldSourceCredentialStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(scratch, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "index-record-test",
        keys: { "index-record-test": Buffer.alloc(32, 23) },
        protection: "memory",
      }),
    });
    setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
    setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
    ensureContextSourceStoreReady();
  });
  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    if (stateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });
}

/** A Fold key the operator typed, as the vault keeps it: in the project whose chat captured it, or in none. */
export async function capturedKey(material: string, projectId?: string): Promise<VaultRef> {
  const vault = await getVaultService();
  const bytes = Buffer.from(material, "utf8");
  try {
    const item = await vault.createItem(
      { ...OPERATOR, ...(projectId ? { projectId } : {}) },
      { metadata: { kind: "api-key", title: "Fold key", tags: [], aliases: [] }, material: bytes },
    );
    return { source: "vault", provider: "player-one", id: item.id };
  } finally {
    bytes.fill(0);
  }
}

/** The Fold sources and memory accounts the key's grants let use it, as the vault answers. */
export async function usersOfKey(key: VaultRef): Promise<string[]> {
  const vault = await getVaultService();
  return (await vault.listItemGrants(OPERATOR, key.id))
    .flatMap((grant) => (grant.principalType === "integration" && grant.principalId ? [grant.principalId] : []))
    .toSorted();
}

/** The vault principal a Fold source uses its key as. */
export function sourceUser(sourceId: string): string {
  return foldSourceIntegrationId(sourceId);
}

/** The vault principal a memory account uses its key as. */
export function accountUser(accountId: string): string {
  return foldSourceIntegrationId(accountCredentialPrincipal(accountId));
}

/** What the source's own grant opens the key as, the way search opens it; refused when its grant does not. */
export function opensWith(sourceId: string, key: unknown): Promise<string> {
  return withFoldSourceCredential(sourceId, key, undefined, (credential) => credential);
}
