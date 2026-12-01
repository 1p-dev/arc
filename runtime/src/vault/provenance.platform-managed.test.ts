/**
 * Trust review of arc #774 (A-1201-11), P3-3: whether the platform owns a Vault item (a Player One AI plan's key, an
 * infrastructure key) is the operator's to change, never an agent's. Saying it would hide an item from backups and the
 * fresh check; ceasing to say it would put the platform's key in a backup and open it to account links. Real store on
 * a temp directory; the agent made the item, so it holds manage (as in `service.provenance-provider.test.ts`).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { operatorOnlyMetadataChange } from "./provenance.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemMetadata } from "./types.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
};

const agent: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "oc_vault",
  purpose: "test",
  sandboxed: false,
  passthrough: false,
};

const note = (provenance?: VaultItemMetadata["provenance"], tags: string[] = []): VaultItemMetadata => ({
  kind: "api-key",
  exposure: "secure-only",
  title: "A key",
  tags,
  aliases: [],
  ...(provenance ? { provenance } : {}),
});

const manual = () => note({ sourceType: "manual", sourceId: "manual:1" });
const asPlan = () => note({ sourceType: "player-one-plan", sourceId: "player-one-plan:trial" });
const asInfrastructure = () =>
  note({ sourceType: "managed-infrastructure-env", sourceId: "managed-infrastructure-env:GROQ_API_KEY" });
const legacyGroq = (tags: string[] = []) =>
  note({ sourceType: "process-env", sourceId: "process-env:GROQ_API_KEY", sourceName: "GROQ_API_KEY" }, tags);

let root: string;
let store: VaultStore;
let service: VaultService;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-provenance-platform-"));
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 11) },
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

async function denial(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultAccessDeniedError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
}

describe("whether the platform owns a Vault item", () => {
  it("is the operator's to say, by source or by the legacy tags", () => {
    expect(operatorOnlyMetadataChange(manual(), asPlan())).toBe("source");
    expect(operatorOnlyMetadataChange(manual(), asInfrastructure())).toBe("source");
    expect(operatorOnlyMetadataChange(legacyGroq(), legacyGroq(["managed", "infrastructure"]))).toBe("source");
  });

  it("is the operator's to stop saying", () => {
    expect(operatorOnlyMetadataChange(asPlan(), manual())).toBe("source");
    expect(operatorOnlyMetadataChange(asInfrastructure(), manual())).toBe("source");
    expect(operatorOnlyMetadataChange(asPlan(), note())).toBe("source");
    expect(operatorOnlyMetadataChange(legacyGroq(["managed", "infrastructure"]), legacyGroq(["managed"]))).toBe(
      "source",
    );
  });

  it("leaves an edit that keeps it as it was open", () => {
    expect(operatorOnlyMetadataChange(asPlan(), { ...asPlan(), title: "Renamed" })).toBeUndefined();
    expect(operatorOnlyMetadataChange(manual(), { ...manual(), title: "Renamed" })).toBeUndefined();
  });

  it("is never forged by an agent's metadata update or replace", async () => {
    const item = await service.createItem(agent, { metadata: manual(), material: Buffer.from("v1") });
    expect(await denial(service.updateItemMetadata(agent, item.id, asPlan()))).toBe("provenance_source_fixed");
    expect(await denial(service.updateItemMetadata(agent, item.id, asInfrastructure()))).toBe(
      "provenance_source_fixed",
    );
    expect(await denial(service.replaceItem(agent, item.id, { metadata: asPlan(), material: Buffer.from("v2") }))).toBe(
      "provenance_source_fixed",
    );
    expect((await service.getManagedItem(operator, item.id)).metadata.provenance?.sourceType).toBe("manual");

    const legacy = await service.createItem(agent, { metadata: legacyGroq(), material: Buffer.from("v1") });
    expect(await denial(service.updateItemMetadata(agent, legacy.id, legacyGroq(["managed", "infrastructure"])))).toBe(
      "provenance_source_fixed",
    );
  });
});
